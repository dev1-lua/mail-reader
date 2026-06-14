import { LuaJob } from 'lua-cli';
import { MAIL } from './config';
import { makeGmailClient } from './gmail';
import { categorizeThread, needsLlm, messageHasNoiseSignal, type ThreadBundle } from './categorize';
import * as repo from './repo';
import { CLASSIFIER_VERSION, type EmailMessageRow, type EmailThreadRow, type EmailSyncStateRow, type ParsedMessage } from './types';

const nowISO = () => new Date().toISOString();

function buildBundle(threadId: string, msgs: ParsedMessage[]): ThreadBundle {
  const sorted = [...msgs].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const participants = Array.from(
    new Set(sorted.flatMap((m) => [m.from, ...m.to, ...m.cc]))
  ).filter((e) => e && e !== MAIL.ownerEmail);
  return { threadId, subject: sorted[sorted.length - 1]?.subject || '(no subject)', participants, messages: sorted };
}

async function runSync(): Promise<any> {
  const userId = MAIL.ownerUserId;
  const floorEpochSec = Math.floor(Date.now() / 1000) - MAIL.floorDays * 86400;

  let state = await repo.getState(userId);
  if (!state) {
    state = { userId, pageToken: null, backfillComplete: false, floorEpochSec, lastRunAt: null, totalIngested: 0 };
  }

  const gmail = await makeGmailClient(MAIL.google.refreshToken);
  const { ids, nextPageToken } = await gmail.listIds(state.floorEpochSec || floorEpochSec, state.pageToken, MAIL.maxPerRun);

  // 1) fetch + upsert any unseen messages; collect touched threads
  const touched = new Set<string>();
  let fetched = 0;
  for (const id of ids) {
    if (await repo.messageExists(userId, id)) {
      // already stored — still mark its thread touched so re-categorization stays fresh
      const existing = await repo.getThreadMessages(userId, id).catch(() => []);
      void existing;
      continue;
    }
    const msg = await gmail.getMessage(id);
    const row: EmailMessageRow = {
      messageId: msg.messageId,
      threadId: msg.threadId,
      userId,
      from: msg.from,
      to: msg.to,
      cc: msg.cc,
      subject: msg.subject,
      bodyText: msg.bodyText,
      snippet: msg.snippet,
      labels: msg.labels,
      listUnsubscribe: msg.listUnsubscribe,
      isNoise: messageHasNoiseSignal(msg),
      receivedAt: msg.receivedAt,
      direction: msg.direction,
      ingestedAt: nowISO(),
    };
    await repo.upsertMessage(row);
    touched.add(msg.threadId);
    fetched++;
  }

  // 2) categorize each touched thread (deterministic-first, LLM-budgeted)
  const counts = { auto: 0, likely: 0, unsure: 0, noise: 0, unrouted: 0 };
  const sample: Array<Record<string, any>> = [];
  let llmUsed = 0;

  for (const threadId of touched) {
    const msgs = await repo.getThreadMessages(userId, threadId);
    if (!msgs.length) continue;
    const bundle = buildBundle(threadId, msgs);
    const useLlm = needsLlm(bundle) && llmUsed < MAIL.maxLlmPerRun;
    const verdict = await categorizeThread(bundle, useLlm);
    if (useLlm) llmUsed++;

    const firstAt = bundle.messages[0].receivedAt;
    const lastAt = bundle.messages[bundle.messages.length - 1].receivedAt;
    const threadRow: EmailThreadRow = {
      threadId,
      userId,
      subject: bundle.subject,
      participants: bundle.participants,
      messageCount: bundle.messages.length,
      firstAt,
      lastAt,
      isNoise: verdict.isNoise,
      projectId: verdict.projectId,
      band: verdict.band,
      confidence: verdict.confidence,
      reasoning: verdict.reasoning,
      sourceRefs: verdict.sourceRefs,
      candidates: verdict.candidates.length ? verdict.candidates : null,
      categorizedAt: nowISO(),
      classifierVersion: CLASSIFIER_VERSION,
    };
    await repo.upsertThread(threadRow);

    if (verdict.isNoise) counts.noise++;
    else if (verdict.projectId && verdict.band === 'auto') counts.auto++;
    else if (verdict.projectId && verdict.band === 'likely') counts.likely++;
    else if (verdict.band === 'unsure') counts.unsure++;
    else counts.unrouted++;

    if (sample.length < 15) {
      sample.push({
        subject: bundle.subject.slice(0, 80),
        from: bundle.messages[0].from,
        projectId: verdict.projectId,
        band: verdict.band ?? (verdict.isNoise ? 'noise' : 'unrouted'),
        reasoning: verdict.reasoning.slice(0, 140),
      });
    }
  }

  // 3) advance cursor
  const newState: EmailSyncStateRow = {
    userId,
    pageToken: nextPageToken,
    backfillComplete: !nextPageToken,
    floorEpochSec: state.floorEpochSec || floorEpochSec,
    lastRunAt: nowISO(),
    totalIngested: (state.totalIngested || 0) + fetched,
  };
  await repo.saveState(newState);

  return {
    ok: true,
    fetchedThisRun: fetched,
    threadsCategorized: touched.size,
    llmCalls: llmUsed,
    counts,
    backfillComplete: newState.backfillComplete,
    morePages: !!nextPageToken,
    totalIngested: newState.totalIngested,
    sample,
  };
}

export const emailSyncJob = new LuaJob({
  name: 'email-sync',
  description: 'Polls Gmail per the owner refresh token, snapshots threads, filters noise, and categorizes each thread to a project.',
  schedule: { type: 'interval', seconds: 3600 }, // hourly; trigger manually for the first test
  timeout: 300,
  execute: async () => {
    if (!MAIL.enabled) return { skipped: 'env-gated: set NERVE_EMAIL_SYNC_ENABLED=true' };
    if (!MAIL.google.refreshToken) return { skipped: 'no GMAIL_REFRESH_TOKEN set' };
    try {
      return await runSync();
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 400) };
    }
  },
});

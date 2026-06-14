import { LuaJob } from 'lua-cli';
import { CAL } from './config';
import { makeCalendarClient } from './gcal';
import { categorizeSeries, needsLlm, eventHasNoiseSignal, type SeriesBundle } from './categorize';
import * as repo from './repo';
import { CALENDAR_CLASSIFIER_VERSION, type CalendarEventRow, type MeetingSeriesRow, type CalendarSyncStateRow, type ParsedEvent } from './types';

const nowISO = () => new Date().toISOString();

// Strip occurrence-specific noise from a title to get a stable series label:
// trailing "#3", "(rescheduled)", and standalone date fragments.
function normalizeTitle(title: string): string {
  return title
    .replace(/\s*#\d+\b/g, '')
    .replace(/\s*\((rescheduled|moved|updated|cancelled)\)/gi, '')
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function deriveCadence(occ: ParsedEvent[]): MeetingSeriesRow['cadence'] {
  if (occ.length <= 1) return 'one-off';
  const days = occ
    .map((e) => Date.parse(e.startAt))
    .filter((n) => !isNaN(n))
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < days.length; i++) gaps.push((days[i] - days[i - 1]) / 86400000);
  if (!gaps.length) return 'one-off';
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  if (median >= 5 && median <= 9) return 'weekly';
  if (median >= 12 && median <= 16) return 'biweekly';
  return 'irregular';
}

function buildBundle(seriesId: string, events: ParsedEvent[]): SeriesBundle {
  const sorted = [...events].sort((a, b) => a.startAt.localeCompare(b.startAt));
  const participants = Array.from(
    new Set(sorted.flatMap((e) => e.attendees))
  ).filter((a) => a && a !== CAL.ownerEmail);
  const title = normalizeTitle(sorted[sorted.length - 1]?.title || '(no title)') || '(no title)';
  return { seriesId, title, participants, cadence: deriveCadence(sorted), occurrences: sorted };
}

function buildAggregatedContext(occ: ParsedEvent[]): MeetingSeriesRow['aggregatedContext'] {
  const newestFirst = [...occ].sort((a, b) => b.startAt.localeCompare(a.startAt));
  const recentSummaries = newestFirst.slice(0, 5).map((e) => {
    const date = e.startAt ? e.startAt.slice(0, 10) : '?';
    const desc = e.description ? ` — ${e.description.slice(0, 160)}` : '';
    return `${e.title} (${date})${desc}`;
  });
  return { recentSummaries, relatedThreadRefs: [] };
}

async function runSync(): Promise<any> {
  const userId = CAL.ownerUserId;
  const ownerEmail = CAL.ownerEmail;
  const now = Date.now();
  const timeMinISO = new Date(now - CAL.floorDays * 86400000).toISOString();
  const timeMaxISO = new Date(now + CAL.futureDays * 86400000).toISOString();

  let state = await repo.getState(userId);
  if (!state) {
    state = { userId, pageToken: null, syncToken: null, lastRunAt: null, totalIngested: 0 };
  }

  const cal = await makeCalendarClient(CAL.google.refreshToken);
  const { events, nextPageToken } = await cal.listEvents(timeMinISO, timeMaxISO, state.pageToken, CAL.maxPerRun);

  // 1) upsert any unseen occurrences; collect touched series
  const touched = new Set<string>();
  let fetched = 0;
  for (const ev of events) {
    if (!ev.startAt) continue; // skip undated/garbage
    if (await repo.eventExists(userId, ev.eventId)) continue;
    const row: CalendarEventRow = {
      eventId: ev.eventId,
      seriesId: ev.seriesId,
      userId,
      title: ev.title,
      description: ev.description,
      location: ev.location,
      organizer: ev.organizer,
      attendees: ev.attendees,
      startAt: ev.startAt,
      endAt: ev.endAt,
      isAllDay: ev.isAllDay,
      isRecurring: ev.isRecurring,
      status: ev.status,
      responseStatus: ev.responseStatus,
      isNoise: eventHasNoiseSignal(ev, ownerEmail),
      ingestedAt: nowISO(),
    };
    await repo.upsertEvent(row);
    touched.add(ev.seriesId);
    fetched++;
  }

  // 2) categorize each touched series (deterministic-first, LLM-budgeted)
  const counts = { auto: 0, likely: 0, unsure: 0, noise: 0, unrouted: 0 };
  const sample: Array<Record<string, any>> = [];
  let llmUsed = 0;

  for (const seriesId of touched) {
    const occ = await repo.getSeriesEvents(userId, seriesId);
    if (!occ.length) continue;
    const bundle = buildBundle(seriesId, occ);
    const useLlm = needsLlm(bundle, ownerEmail) && llmUsed < CAL.maxLlmPerRun;
    const verdict = await categorizeSeries(bundle, ownerEmail, useLlm);
    if (useLlm) llmUsed++;

    const starts = bundle.occurrences.map((e) => e.startAt).filter(Boolean).sort();
    const future = starts.filter((s) => Date.parse(s) >= now);
    const seriesRow: MeetingSeriesRow = {
      seriesId,
      userId,
      title: bundle.title,
      participants: bundle.participants,
      cadence: bundle.cadence,
      occurrenceCount: bundle.occurrences.length,
      firstAt: starts[0] || '',
      lastAt: starts[starts.length - 1] || '',
      nextAt: future[0] || null,
      isNoise: verdict.isNoise,
      projectId: verdict.projectId,
      band: verdict.band,
      confidence: verdict.confidence,
      reasoning: verdict.reasoning,
      sourceRefs: verdict.sourceRefs,
      candidates: verdict.candidates.length ? verdict.candidates : null,
      aggregatedContext: buildAggregatedContext(bundle.occurrences),
      categorizedAt: nowISO(),
      classifierVersion: CALENDAR_CLASSIFIER_VERSION,
    };
    await repo.upsertSeries(seriesRow);

    if (verdict.isNoise) counts.noise++;
    else if (verdict.projectId && verdict.band === 'auto') counts.auto++;
    else if (verdict.projectId && verdict.band === 'likely') counts.likely++;
    else if (verdict.band === 'unsure') counts.unsure++;
    else counts.unrouted++;

    if (sample.length < 15) {
      sample.push({
        title: bundle.title.slice(0, 80),
        cadence: bundle.cadence,
        occurrences: bundle.occurrences.length,
        projectId: verdict.projectId,
        band: verdict.band ?? (verdict.isNoise ? 'noise' : 'unrouted'),
        reasoning: verdict.reasoning.slice(0, 140),
      });
    }
  }

  // 3) advance cursor (re-scan from the start once a window is fully walked)
  const newState: CalendarSyncStateRow = {
    userId,
    pageToken: nextPageToken,
    syncToken: state.syncToken,
    lastRunAt: nowISO(),
    totalIngested: (state.totalIngested || 0) + fetched,
  };
  await repo.saveState(newState);

  return {
    ok: true,
    fetchedThisRun: fetched,
    seriesCategorized: touched.size,
    llmCalls: llmUsed,
    counts,
    morePages: !!nextPageToken,
    totalIngested: newState.totalIngested,
    sample,
  };
}

export const calendarSyncJob = new LuaJob({
  name: 'calendar-sync',
  description: 'Polls Google Calendar per the owner refresh token, snapshots events, groups recurring meetings into series, filters noise, and categorizes each series to a project.',
  schedule: { type: 'interval', seconds: 3600 }, // hourly; trigger manually for the first test
  timeout: 300,
  execute: async () => {
    if (!CAL.enabled) return { skipped: 'env-gated: set NERVE_CALENDAR_SYNC_ENABLED=true' };
    if (!CAL.google.refreshToken) return { skipped: 'no GMAIL_REFRESH_TOKEN set (shared Google token)' };
    try {
      return await runSync();
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 400) };
    }
  },
});

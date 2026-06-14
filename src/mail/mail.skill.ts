import { LuaSkill, LuaTool, User, AI } from 'lua-cli';
import { z } from 'zod';
import { MAIL } from './config';
import { buildConsentUrl } from './oauth';
import { getConnection } from './connections';
import { makeGmailClient } from './gmail';
import { messageHasNoiseSignal, isThreadNoiseFor } from './categorize';
import * as repo from './repo';
import * as calRepo from '../calendar/repo';
import { eventHasNoiseSignal } from '../calendar/categorize';
import type { ParsedMessage, EmailMessageRow } from './types';
import type { ParsedEvent } from '../calendar/types';

async function currentUserId(): Promise<string> {
  const u: any = await User.get();
  return String(u?.userId || u?.id || u?.data?.userId || 'anon');
}

// Light, on-the-fly grouping of calendar occurrences into series for the briefing
// (the persistent projectId mapping lives in meeting_series, written by calendar-sync).
function groupBySeries(events: ParsedEvent[], ownerEmail: string) {
  const map = new Map<string, ParsedEvent[]>();
  for (const e of events) {
    const a = map.get(e.seriesId) || [];
    a.push(e);
    map.set(e.seriesId, a);
  }
  const now = Date.now();
  return [...map.values()]
    .map((arr) => {
      const sorted = arr.sort((a, b) => a.startAt.localeCompare(b.startAt));
      const allNoise = sorted.length > 0 && sorted.every((e) => eventHasNoiseSignal(e, ownerEmail));
      const future = sorted.filter((e) => Date.parse(e.startAt) >= now);
      const next = future[0] || sorted[sorted.length - 1];
      const attendees = Array.from(new Set(sorted.flatMap((e) => e.attendees))).filter((a) => a && a !== ownerEmail);
      return {
        title: next?.title || '(no title)',
        attendees,
        nextAt: next?.startAt || '',
        count: sorted.length,
        recurring: sorted.length > 1 || sorted.some((e) => e.isRecurring),
        isNoise: allNoise,
      };
    })
    .filter((s) => !s.isNoise);
}

function groupByThread(msgs: ParsedMessage[]) {
  const map = new Map<string, ParsedMessage[]>();
  for (const m of msgs) {
    const a = map.get(m.threadId) || [];
    a.push(m);
    map.set(m.threadId, a);
  }
  return [...map.values()].map((arr) => {
    const sorted = arr.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const last = sorted[sorted.length - 1];
    return { subject: last.subject || '(no subject)', from: sorted[0].from, snippet: last.snippet, messages: sorted, lastAt: last.receivedAt };
  });
}

export class ConnectEmailTool implements LuaTool {
  name = 'connect_email';
  description = 'Generate a link for the user to connect their Gmail (read-only) so the agent can read and organize it.';
  inputSchema = z.object({});

  async execute(_input: z.infer<typeof this.inputSchema>) {
    const userId = await currentUserId();
    const url = buildConsentUrl(userId);
    return {
      message: `Here's your Gmail connect link (read-only). Open it, approve, then say "sync my email":\n\n${url}`,
      url,
      instruction_to_agent: 'Output the url value above as a PLAIN raw https URL on its own line. Do NOT use markdown links or link cards — WhatsApp will not render those.',
    };
  }
}

export class SyncMyMailTool implements LuaTool {
  name = 'sync_my_mail';
  description = "Fetch the user's recent emails (after they've connected Gmail), filter out noise, and store them.";
  inputSchema = z.object({ days: z.number().int().min(1).max(90).optional() });

  async execute(input: z.infer<typeof this.inputSchema>) {
    const userId = await currentUserId();
    const conn = await getConnection(userId);
    if (!conn?.refreshToken) {
      return { message: "You haven't connected Gmail yet — use connect_email first." };
    }
    const gmail = await makeGmailClient(conn.refreshToken);
    const days = input.days ?? 7;
    const floorSec = Math.floor(Date.now() / 1000) - days * 86400;
    const { ids } = await gmail.listIds(floorSec, null, 30);
    let fetched = 0;
    for (const id of ids) {
      if (await repo.messageExists(userId, id)) continue;
      const msg = await gmail.getMessage(id);
      const row: EmailMessageRow = {
        ...msg,
        userId,
        isNoise: messageHasNoiseSignal(msg),
        ingestedAt: new Date().toISOString(),
      };
      await repo.upsertMessage(row);
      fetched++;
    }
    return {
      message: `Synced ${fetched} new email(s) from the last ${days} days. Ask "what's happening in my inbox?" for a summary.`,
      fetched,
    };
  }
}

export class GetMyUpdateTool implements LuaTool {
  name = 'get_my_update';
  description = "Summarize what's happening across the user's inbox, grouped into their projects, with noise filtered out.";
  inputSchema = z.object({});

  async execute(_input: z.infer<typeof this.inputSchema>) {
    const userId = await currentUserId();
    const conn = await getConnection(userId);
    const owner = (conn?.email || '').toLowerCase();
    const msgs = await repo.getUserMessages(userId, 300);
    const events = await calRepo.getUserEvents(userId, 300);
    if (!msgs.length && !events.length) {
      return { message: 'Nothing synced yet. Connect Google (connect_email), then run sync_my_mail and sync_my_calendar.' };
    }
    const allThreads = groupByThread(msgs);
    const threads = allThreads.filter((t) => !isThreadNoiseFor(t.messages, owner));
    const noiseFiltered = allThreads.length - threads.length;
    threads.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    const mailLines = threads.slice(0, 40).map((t) => `- [${t.subject}] from ${t.from} — ${t.snippet}`).join('\n') || '(none)';

    const series = groupBySeries(events, owner);
    series.sort((a, b) => (a.nextAt && b.nextAt ? a.nextAt.localeCompare(b.nextAt) : 0));
    const meetingLines = series.slice(0, 40).map((s) => {
      const when = s.nextAt ? s.nextAt.slice(0, 16).replace('T', ' ') : 'no date';
      const rec = s.recurring ? ` (recurring ×${s.count})` : '';
      const who = s.attendees.length ? ` with ${s.attendees.slice(0, 4).join(', ')}` : '';
      return `- [${s.title}]${rec} — ${when}${who}`;
    }).join('\n') || '(none)';

    const res = await AI.generate({
      model: MAIL.model,
      system:
        'You turn a user\'s emails AND calendar meetings into a clean, scannable WhatsApp briefing grouped by project. Use WhatsApp formatting ONLY: *bold* for project names, short lines starting with "• " (mail) or "🗓️ " (meetings), emoji section markers, and blank lines between groups. No markdown headers, no tables. Never invent email or meeting content.',
      prompt:
        `Recent non-noise email threads (newest first):\n${mailLines}\n\n` +
        `Recent + upcoming meetings (soonest first; "recurring ×N" = a series, count it ONCE):\n${meetingLines}\n\n` +
        `(${noiseFiltered} other threads were already filtered as noise.)\n\n` +
        `Group BOTH mail and meetings by the project you infer (from the people + topics involved). Write EXACTLY this shape, omitting any section that would be empty:\n\n` +
        `🗂️ *Your projects*\n\n` +
        `📌 *<project name>* (<n> threads · <m> meeting(s))\n` +
        `   • <one tight line on what's happening in mail> — append " ⚠️ needs reply" when it clearly awaits the user\n` +
        `   🗓️ <meeting title> — <when>, append " (recurring)" for a series\n\n` +
        `🤔 *Not sure* (<n>)\n` +
        `   • <subject or meeting> — from <sender / attendees>\n\n` +
        `🧹 *Filtered* ${noiseFiltered} newsletters/OTPs/receipts\n\n` +
        `💡 *New project?* — if a cluster (mail + meetings with the same people) looks like an emerging project, suggest it: "Looks like *<name>* — want me to track it?"\n\n` +
        `Keep it tight and skimmable for a phone screen.`,
    });
    return { summary: res.text, threadsConsidered: threads.length, meetingsConsidered: series.length, noiseFiltered };
  }
}

export const mailSkill = new LuaSkill({
  name: 'mail-assistant',
  description: "Connect a user's Gmail and tell them what's happening across their projects.",
  context: `Use these tools to help the user with their email.
- If the user hasn't connected Gmail (or a tool reports they haven't), call connect_email and share the link.
- After they confirm they've connected, call sync_my_mail (default last 7 days) to pull recent mail.
- When they ask what's new / what needs attention / about a project, call get_my_update.
Keep replies short and skimmable (WhatsApp-friendly). Never invent email content; only report tool results.
When a tool returns a url, output the FULL raw https URL as plain text on its own line — never markdown links and never link cards (":::​ links :::" / "![link](url)"), because WhatsApp renders those as nothing.`,
  tools: [new ConnectEmailTool(), new SyncMyMailTool(), new GetMyUpdateTool()],
});

import { AI } from 'lua-cli';
import { CAL, PROJECTS } from './config';
import type { ParsedEvent, MeetingSeriesRow } from './types';
import type { Verdict } from '../mail/types';

export interface SeriesBundle {
  seriesId: string;
  title: string;
  participants: string[]; // union of attendees across occurrences, owner excluded
  cadence: MeetingSeriesRow['cadence'];
  occurrences: ParsedEvent[]; // sorted oldest-first
}

// Housekeeping / non-project blocks that, when solo (no other human attendee), are noise.
const HOUSEKEEPING = /\b(focus time|focus|lunch|break|busy|out of office|ooo|do not book|hold|placeholder|commute|travel time|gym|workout|birthday|holiday|anniversary)\b/i;

// Per-occurrence noise signal: cancelled, owner-declined, or a solo housekeeping/holiday block.
export function eventHasNoiseSignal(e: ParsedEvent, ownerEmail: string): boolean {
  if (e.status === 'cancelled') return true;
  if (e.responseStatus === 'declined') return true;
  const others = e.attendees.filter((a) => a && a !== ownerEmail);
  if (others.length === 0 && HOUSEKEEPING.test(`${e.title} ${e.description}`)) return true;
  return false;
}

// A series is noise only if it has occurrences and EVERY occurrence has a noise signal.
// Override-to-keep: any occurrence the owner accepted, or with a real co-attendee, rescues it.
export function isSeriesNoise(b: SeriesBundle, ownerEmail: string): boolean {
  const occ = b.occurrences;
  if (!occ.length) return false;
  const accepted = occ.some((e) => e.responseStatus === 'accepted' && e.status !== 'cancelled');
  const hasCoAttendee = occ.some((e) => e.attendees.some((a) => a && a !== ownerEmail));
  if (accepted && hasCoAttendee) return false; // a real, accepted meeting with others is signal
  return occ.every((e) => eventHasNoiseSignal(e, ownerEmail));
}

function kwHit(text: string, kw: string): boolean {
  return new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text);
}

function seriesText(b: SeriesBundle): string {
  return b.occurrences
    .map((e) => `${e.title} ${e.description} ${e.location}`)
    .join(' ');
}

function deterministicMatch(b: SeriesBundle): Array<{ projectId: string; confidence: number }> {
  const text = seriesText(b);
  const nonOwner = b.participants.filter((p) => p && p !== CAL.ownerEmail);
  return PROJECTS.map((p) => {
    const members = p.members.map((m) => m.toLowerCase());
    const overlap = nonOwner.filter((x) => members.includes(x)).length;
    const pScore = nonOwner.length && members.length ? overlap / nonOwner.length : 0;
    const kScore = p.keywords.some((k) => kwHit(text, k)) ? 0.6 : 0;
    return { projectId: p.id, confidence: +(0.6 * pScore + 0.4 * kScore).toFixed(2) };
  }).sort((a, b) => b.confidence - a.confidence);
}

function parseJson(text: string): any | null {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let body = fence ? fence[1] : text;
  const s = body.indexOf('{');
  const e = body.lastIndexOf('}');
  if (s >= 0 && e > s) body = body.slice(s, e + 1);
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function unsure(b: SeriesBundle, reason: string): Verdict {
  return {
    isNoise: false,
    projectId: null,
    band: 'unsure',
    confidence: null,
    reasoning: reason,
    sourceRefs: b.occurrences.map((e) => e.eventId),
    candidates: [],
  };
}

async function llmCategorize(b: SeriesBundle): Promise<Verdict> {
  const projectList = PROJECTS.map(
    (p) => `- ${p.id} (${p.name})${p.members.length ? ' members: ' + p.members.join(', ') : ''}`
  ).join('\n');
  const sample = b.occurrences
    .slice(-4) // most recent occurrences
    .map((e) => `Title: ${e.title}\nWhen: ${e.startAt}\nAttendees: ${e.attendees.join(', ')}\nLocation: ${e.location}\n${e.description.slice(0, 800)}`)
    .join('\n---\n');
  const system =
    'You are a conservative meeting-to-project categorizer. Pick the single best project, or null if it does not clearly belong to any. Reply with JSON only.';
  const prompt = `Projects:\n${projectList}\n\nMeeting series "${b.title}" (cadence: ${b.cadence}, ${b.occurrences.length} occurrence(s)). Recent occurrences:\n${sample}\n\nReturn JSON: {"projectId": <project id or null>, "band": "auto"|"likely"|"unsure", "confidence": <0..1>, "reasoning": "<one sentence>"}. Use "auto" only when it clearly belongs to one project; use "unsure" (with projectId null) when ambiguous.`;

  let res: any;
  try {
    res = await AI.generate({ model: CAL.model, system, prompt, temperature: 0 });
  } catch (e) {
    return unsure(b, `LLM error: ${String(e).slice(0, 120)}`);
  }
  const parsed = (res && res.output) || parseJson(res?.text || '');
  if (!parsed) return unsure(b, 'LLM returned unparseable output');
  const pid = parsed.projectId && PROJECTS.some((p) => p.id === parsed.projectId) ? parsed.projectId : null;
  const band: Verdict['band'] = ['auto', 'likely', 'unsure'].includes(parsed.band)
    ? parsed.band
    : pid
      ? 'likely'
      : 'unsure';
  return {
    isNoise: false,
    projectId: band === 'unsure' ? null : pid,
    band,
    confidence: typeof parsed.confidence === 'number' ? parsed.confidence : null,
    reasoning: String(parsed.reasoning || 'llm'),
    sourceRefs: b.occurrences.map((e) => e.eventId),
    candidates: pid ? [{ projectId: pid, confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.6 }] : [],
  };
}

// True when a series is neither noise nor a strong deterministic auto-match — i.e. it
// would benefit from an LLM call. Lets the job budget LLM spend per run.
export function needsLlm(b: SeriesBundle, ownerEmail: string): boolean {
  if (isSeriesNoise(b, ownerEmail)) return false;
  const top = deterministicMatch(b)[0];
  return !(top && top.confidence >= 0.7);
}

export async function categorizeSeries(b: SeriesBundle, ownerEmail: string, canUseLlm: boolean): Promise<Verdict> {
  if (isSeriesNoise(b, ownerEmail)) {
    return {
      isNoise: true,
      projectId: null,
      band: null,
      confidence: null,
      reasoning: 'deterministic noise (cancelled/declined or solo housekeeping block)',
      sourceRefs: b.occurrences[0] ? [b.occurrences[0].eventId] : [],
      candidates: [],
    };
  }
  const ranked = deterministicMatch(b);
  const top = ranked[0];
  const refs = b.occurrences.map((e) => e.eventId);
  if (top && top.confidence >= 0.7) {
    return { isNoise: false, projectId: top.projectId, band: 'auto', confidence: top.confidence, reasoning: `strong attendee/keyword overlap with ${top.projectId}`, sourceRefs: refs, candidates: [top] };
  }
  if (canUseLlm) return llmCategorize(b);
  if (top && top.confidence >= 0.45) {
    return { isNoise: false, projectId: top.projectId, band: 'likely', confidence: top.confidence, reasoning: `partial overlap with ${top.projectId}`, sourceRefs: refs, candidates: [top] };
  }
  return unsure(b, 'no strong deterministic match; LLM budget exhausted this run');
}

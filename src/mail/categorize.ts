import { AI } from 'lua-cli';
import { MAIL, PROJECTS } from './config';
import type { ParsedMessage, Verdict } from './types';

export interface ThreadBundle {
  threadId: string;
  subject: string;
  participants: string[];
  messages: ParsedMessage[];
}

const NOISE_LABELS = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];

function knownContacts(): Set<string> {
  const s = new Set<string>();
  for (const p of PROJECTS) for (const m of p.members) s.add(m.toLowerCase());
  s.delete(MAIL.ownerEmail); // owner-exclusion: owner is always a recipient of own inbound mail
  return s;
}

export function messageHasNoiseSignal(m: ParsedMessage): boolean {
  if (m.labels.some((l) => NOISE_LABELS.includes(l))) return true;
  if (m.listUnsubscribe) return true;
  if (/no-?reply|do-?not-?reply/i.test(m.from)) return true;
  const text = `${m.subject} ${m.bodyText}`;
  if (/\b(verification|one[- ]?time|security)\s+code\b|\bcode is\s+\d{4,8}\b|\bOTP\b/i.test(text)) return true;
  if (/\b(receipt|invoice|order confirmation|payment (received|confirmation))\b/i.test(text)) return true;
  return false;
}

// Per-user noise check (multi-user path): a thread is noise only if EVERY message has a
// noise signal AND the connected user never replied. Owner email is passed in (no global
// PROJECTS dependency), and excluded so the user's own address can't rescue junk.
export function isThreadNoiseFor(messages: ParsedMessage[], ownerEmail: string): boolean {
  const owner = ownerEmail.toLowerCase();
  const userReplied = messages.some((m) => m.from === owner);
  if (userReplied) return false;
  return messages.length > 0 && messages.every(messageHasNoiseSignal);
}

export function isThreadNoise(t: ThreadBundle): boolean {
  const known = knownContacts();
  const userReplied = t.messages.some((m) => m.from === MAIL.ownerEmail);
  const humanInvolved = t.messages.some((m) => {
    if (m.from !== MAIL.ownerEmail && known.has(m.from)) return true;
    return [...m.to, ...m.cc].some((r) => r !== MAIL.ownerEmail && known.has(r));
  });
  if (userReplied || humanInvolved) return false; // override-to-keep
  return t.messages.length > 0 && t.messages.every(messageHasNoiseSignal);
}

function kwHit(text: string, kw: string): boolean {
  return new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text);
}

function deterministicMatch(t: ThreadBundle): Array<{ projectId: string; confidence: number }> {
  const text = t.messages.map((m) => `${m.subject} ${m.bodyText}`).join(' ');
  const nonOwner = t.participants.filter((p) => p !== MAIL.ownerEmail);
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

function unsure(t: ThreadBundle, reason: string): Verdict {
  return {
    isNoise: false,
    projectId: null,
    band: 'unsure',
    confidence: null,
    reasoning: reason,
    sourceRefs: t.messages.map((m) => m.messageId),
    candidates: [],
  };
}

async function llmCategorize(t: ThreadBundle): Promise<Verdict> {
  const projectList = PROJECTS.map(
    (p) => `- ${p.id} (${p.name})${p.members.length ? ' members: ' + p.members.join(', ') : ''}`
  ).join('\n');
  const content = t.messages
    .slice(0, 6)
    .map((m) => `From: ${m.from}\nTo: ${[...m.to, ...m.cc].join(', ')}\nSubject: ${m.subject}\n${m.bodyText.slice(0, 1500)}`)
    .join('\n---\n');
  const system =
    'You are a conservative email-to-project categorizer. Pick the single best project, or null if it does not clearly belong to any. Reply with JSON only.';
  const prompt = `Projects:\n${projectList}\n\nEmail thread:\n${content}\n\nReturn JSON: {"projectId": <project id or null>, "band": "auto"|"likely"|"unsure", "confidence": <0..1>, "reasoning": "<one sentence>"}. Use "auto" only when it clearly belongs to one project; use "unsure" (with projectId null) when ambiguous.`;

  let res: any;
  try {
    res = await AI.generate({ model: MAIL.model, system, prompt, temperature: 0 });
  } catch (e) {
    return unsure(t, `LLM error: ${String(e).slice(0, 120)}`);
  }
  const parsed = (res && res.output) || parseJson(res?.text || '');
  if (!parsed) return unsure(t, 'LLM returned unparseable output');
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
    sourceRefs: t.messages.map((m) => m.messageId),
    candidates: pid ? [{ projectId: pid, confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.6 }] : [],
  };
}

// True when a thread is neither noise nor a strong deterministic auto-match — i.e. it
// would benefit from an LLM call. Lets the job budget LLM spend per run.
export function needsLlm(t: ThreadBundle): boolean {
  if (isThreadNoise(t)) return false;
  const top = deterministicMatch(t)[0];
  return !(top && top.confidence >= 0.7);
}

export async function categorizeThread(t: ThreadBundle, canUseLlm: boolean): Promise<Verdict> {
  if (isThreadNoise(t)) {
    return {
      isNoise: true,
      projectId: null,
      band: null,
      confidence: null,
      reasoning: 'deterministic noise (no human contact / no user reply)',
      sourceRefs: t.messages[0] ? [t.messages[0].messageId] : [],
      candidates: [],
    };
  }
  const ranked = deterministicMatch(t);
  const top = ranked[0];
  const refs = t.messages.map((m) => m.messageId);
  if (top && top.confidence >= 0.7) {
    return { isNoise: false, projectId: top.projectId, band: 'auto', confidence: top.confidence, reasoning: `strong participant/keyword overlap with ${top.projectId}`, sourceRefs: refs, candidates: [top] };
  }
  if (canUseLlm) return llmCategorize(t);
  if (top && top.confidence >= 0.45) {
    return { isNoise: false, projectId: top.projectId, band: 'likely', confidence: top.confidence, reasoning: `partial overlap with ${top.projectId}`, sourceRefs: refs, candidates: [top] };
  }
  return unsure(t, 'no strong deterministic match; LLM budget exhausted this run');
}

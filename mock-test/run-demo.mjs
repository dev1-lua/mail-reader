// Offline harness: runs the lua-mail-agent categorization pipeline against a mock
// mailbox. Mirrors the skill's design — deterministic noise filter -> participant +
// keyword match -> confidence band. The LLM-escalation step (categorization.md stage 2d)
// is STUBBED deterministically here since there is no live model; everything else is
// the real logic. Run: node mock-test/run-demo.mjs
import { readFileSync } from "node:fs";

const data = JSON.parse(readFileSync(new URL("./mock-mail.json", import.meta.url)));
const OWNER = data.owner.toLowerCase();
const PROJECTS = data.projects;

// Humans the user works with = union of project members. NOTE: owner is intentionally
// NOT a member, so the owner is NOT in the known-contact set. (The eval-2 bug was
// including the owner here, which rescued every promo/OTP since the owner is always a
// recipient of their own inbound mail. We demonstrate both below.)
const KNOWN_FIXED = new Set(PROJECTS.flatMap((p) => p.members.map((m) => m.toLowerCase())));
const KNOWN_BUGGY = new Set([...KNOWN_FIXED, OWNER]); // the bug: owner included

const norm = (e) => (e || "").toLowerCase();
const recipients = (m) => [...(m.to || []), ...(m.cc || [])].map(norm);

// ---- Stage 1: deterministic noise filter ---------------------------------------
function noiseSignals(m) {
  const sig = [];
  const labels = (m.labels || []).join(" ");
  if (/CATEGORY_(PROMOTIONS|SOCIAL|UPDATES|FORUMS)/.test(labels)) sig.push("category-label");
  if (m.headers && m.headers["List-Unsubscribe"]) sig.push("list-unsubscribe");
  if (/no-?reply|do-?not-?reply/i.test(m.from)) sig.push("no-reply-sender");
  const text = `${m.subject || ""} ${m.body || ""}`;
  if (/\b(verification|one[- ]?time|security)\s+code\b|\bcode is\s+\d{4,8}\b|\bOTP\b/i.test(text)) sig.push("otp");
  if (/\b(receipt|invoice|order confirmation|payment (received|confirmation))\b/i.test(text)) sig.push("transactional");
  return sig;
}

function threadNoise(thread, knownSet) {
  const userReplied = thread.messages.some((m) => norm(m.from) === OWNER);
  const humanInvolved = thread.messages.some((m) => {
    if (knownSet.has(norm(m.from)) && norm(m.from) !== OWNER) return true;
    return recipients(m).some((r) => r !== OWNER && knownSet.has(r));
  });
  // also treat owner-in-set specially to expose the bug: if knownSet has OWNER and owner is a recipient
  const ownerRescue = knownSet.has(OWNER) && thread.messages.some((m) => recipients(m).includes(OWNER));
  const override = userReplied || humanInvolved || ownerRescue;
  const allNoise = thread.messages.every((m) => noiseSignals(m).length > 0);
  return { isNoise: allNoise && !override, allNoise, override, userReplied, humanInvolved, ownerRescue };
}

// ---- Stage 2: project match (participant overlap + keyword) ---------------------
function participantsOf(thread) {
  const s = new Set();
  for (const m of thread.messages) {
    s.add(norm(m.from));
    recipients(m).forEach((r) => s.add(r));
  }
  s.delete(OWNER);
  return [...s];
}

function kwHit(text, kw) {
  return new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
}

function scoreProjects(thread) {
  const parts = participantsOf(thread);
  const text = thread.messages.map((m) => `${m.subject} ${m.body}`).join(" ");
  return PROJECTS.map((p) => {
    const members = p.members.map(norm);
    const overlap = parts.filter((x) => members.includes(x)).length;
    const pScore = parts.length ? overlap / parts.length : 0;
    const anyKw = p.keywords.some((k) => kwHit(text, k));
    const kScore = anyKw ? 0.6 : 0;
    const confidence = +(0.6 * pScore + 0.4 * kScore).toFixed(2);
    return { projectId: p.id, confidence, pScore: +pScore.toFixed(2), anyKw };
  }).sort((a, b) => b.confidence - a.confidence);
}

// STUB for AI.generate escalation (the ambiguous middle). Real deployment calls an
// Opus-class model over full thread content; here we decide deterministically.
function stubLlm(top) {
  return top.anyKw ? { band: "likely", projectId: top.projectId } : { band: "unsure", projectId: null };
}

function categorize(thread, knownSet) {
  const n = threadNoise(thread, knownSet);
  if (n.isNoise) return { isNoise: true, band: null, projectId: null, candidates: [], reasoning: `noise: ${thread.messages.flatMap(noiseSignals).join(",")}`, sourceRefs: [thread.messages[0].messageId], discovery: false, _n: n };

  const ranked = scoreProjects(thread);
  const top = ranked[0];
  const second = ranked[1];
  const refs = thread.messages.map((m) => m.messageId);

  // multi-project: two comparably-strong candidates
  if (second && second.confidence >= 0.45 && top.confidence - second.confidence <= 0.15) {
    const cands = [top, second].map((c) => ({ projectId: c.projectId, confidence: c.confidence }));
    return { isNoise: false, band: "likely", projectId: top.projectId, candidates: cands, reasoning: `participants/keywords match both ${top.projectId} and ${second.projectId}`, sourceRefs: refs, discovery: false };
  }
  if (top.confidence >= 0.70) return { isNoise: false, band: "auto", projectId: top.projectId, candidates: [top], confidence: top.confidence, reasoning: `strong participant + keyword overlap with ${top.projectId}`, sourceRefs: refs, discovery: false };
  if (top.confidence >= 0.45) return { isNoise: false, band: "likely", projectId: top.projectId, candidates: [top], confidence: top.confidence, reasoning: `partial overlap with ${top.projectId}`, sourceRefs: refs, discovery: false };
  if (top.confidence >= 0.30) {
    const v = stubLlm(top); // escalate ambiguous middle to the (stubbed) LLM
    return { isNoise: false, band: v.band, projectId: v.projectId, candidates: v.projectId ? [top] : [], confidence: top.confidence, reasoning: `ambiguous (conf ${top.confidence}) -> LLM -> ${v.band}`, sourceRefs: refs, discovery: v.projectId === null };
  }
  // no plausible project -> unrouted, but emit discovery evidence (a future-project signal)
  return { isNoise: false, band: null, projectId: null, candidates: [], confidence: top.confidence, reasoning: "no project match", sourceRefs: refs, discovery: true };
}

// ---- classify actual outcome for comparison ------------------------------------
function classify(res) {
  if (res.isNoise) return { cls: "noise" };
  if (res.candidates && res.candidates.length > 1) return { cls: "multi", projects: res.candidates.map((c) => c.projectId).sort() };
  if (res.band === "unsure") return { cls: "unsure" };
  if (res.projectId) return { cls: "project", projectId: res.projectId };
  return { cls: "unrouted" };
}

function matches(actual, exp) {
  if (actual.cls !== exp.class) return false;
  if (exp.class === "project") return actual.projectId === exp.projectId;
  if (exp.class === "multi") return JSON.stringify(actual.projects) === JSON.stringify([...exp.projects].sort());
  return true;
}

// ---- run -----------------------------------------------------------------------
const pad = (s, n) => String(s).padEnd(n);
console.log("\n=== lua-mail-agent categorization on mock mailbox (owner-excluded / fixed) ===\n");
console.log(pad("thread", 7), pad("result", 26), pad("band", 7), pad("conf", 6), pad("expected", 22), "ok");
console.log("-".repeat(82));

let pass = 0;
const discovery = [];
for (const t of data.threads) {
  const res = categorize(t, KNOWN_FIXED);
  const act = classify(res);
  const ok = matches(act, t.expected);
  if (ok) pass++;
  if (res.discovery) discovery.push(t.threadId);
  const resultStr = act.cls === "project" ? `project:${act.projectId}` : act.cls === "multi" ? `multi:${act.projects.join("+")}` : act.cls;
  const expStr = t.expected.class === "project" ? `project:${t.expected.projectId}` : t.expected.class === "multi" ? `multi:${t.expected.projects.join("+")}` : t.expected.class;
  console.log(pad(t.threadId, 7), pad(resultStr, 26), pad(res.band || "-", 7), pad(res.confidence ?? "-", 6), pad(expStr, 22), ok ? "OK" : "XX");
}
console.log("-".repeat(82));
console.log(`\nResult: ${pass}/${data.threads.length} matched expected.`);
console.log(`Discovery-evidence signals (unrouted, kept for "looks like a new project later"): ${discovery.join(", ")}`);

// ---- owner-exclusion bug demonstration (t7 pure promo to the owner) -------------
const t7 = data.threads.find((t) => t.threadId === "t7");
const buggy = categorize(t7, KNOWN_BUGGY);
const fixed = categorize(t7, KNOWN_FIXED);
console.log("\n=== owner-exclusion noise-filter bug (t7: pure promo addressed to you) ===");
console.log(`  owner IN known-contacts  (buggy): isNoise=${buggy.isNoise}  <- promo wrongly kept as signal`);
console.log(`  owner NOT in contacts    (fixed): isNoise=${fixed.isNoise}  <- correctly filtered as noise`);
console.log("");

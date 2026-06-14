// Offline harness: runs the calendar slice's recurrence grouping + noise filter +
// project categorization against a mock calendar. Mirrors run-demo.mjs (mail). The
// LLM-escalation step is STUBBED deterministically (no live model); everything else
// faithfully reproduces src/calendar/{gcal,categorize,calendarSync.job}.ts logic.
// Run: node mock-test/run-calendar-demo.mjs
import { readFileSync } from "node:fs";

const data = JSON.parse(readFileSync(new URL("./mock-calendar.json", import.meta.url)));
const OWNER = data.owner.toLowerCase();
const PROJECTS = data.projects;
const NOW = Date.parse("2026-06-14T00:00:00Z"); // fixed "now" for the harness

const lc = (s) => String(s || "").trim().toLowerCase();

// ---- gcal.parseEvent ----------------------------------------------------------
function whenISO(slot) {
  if (slot?.dateTime) return { iso: new Date(slot.dateTime).toISOString(), allDay: false };
  if (slot?.date) return { iso: new Date(`${slot.date}T00:00:00Z`).toISOString(), allDay: true };
  return { iso: "", allDay: false };
}
function parseEvent(e) {
  const start = whenISO(e.start), end = whenISO(e.end);
  const attendeesRaw = e.attendees || [];
  const self = attendeesRaw.find((a) => a.self) || null;
  return {
    eventId: e.id,
    seriesId: e.recurringEventId || e.id,
    title: String(e.summary || "(no title)"),
    description: String(e.description || "").slice(0, 4000),
    location: String(e.location || ""),
    organizer: lc(e.organizer?.email),
    attendees: attendeesRaw.map((a) => lc(a.email)).filter(Boolean),
    startAt: start.iso,
    endAt: end.iso,
    isAllDay: start.allDay,
    isRecurring: !!e.recurringEventId,
    status: String(e.status || "confirmed"),
    responseStatus: String(self?.responseStatus || (e.organizer?.self ? "accepted" : "needsAction")),
  };
}

// ---- categorize: noise --------------------------------------------------------
const HOUSEKEEPING = /\b(focus time|focus|lunch|break|busy|out of office|ooo|do not book|hold|placeholder|commute|travel time|gym|workout|birthday|holiday|anniversary)\b/i;
function eventHasNoiseSignal(e) {
  if (e.status === "cancelled") return true;
  if (e.responseStatus === "declined") return true;
  const others = e.attendees.filter((a) => a && a !== OWNER);
  if (others.length === 0 && HOUSEKEEPING.test(`${e.title} ${e.description}`)) return true;
  return false;
}
function isSeriesNoise(occ) {
  if (!occ.length) return false;
  const accepted = occ.some((e) => e.responseStatus === "accepted" && e.status !== "cancelled");
  const hasCoAttendee = occ.some((e) => e.attendees.some((a) => a && a !== OWNER));
  if (accepted && hasCoAttendee) return false;
  return occ.every((e) => eventHasNoiseSignal(e));
}

// ---- calendarSync.job: grouping + cadence -------------------------------------
function deriveCadence(occ) {
  if (occ.length <= 1) return "one-off";
  const days = occ.map((e) => Date.parse(e.startAt)).filter((n) => !isNaN(n)).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < days.length; i++) gaps.push((days[i] - days[i - 1]) / 86400000);
  if (!gaps.length) return "one-off";
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  if (median >= 5 && median <= 9) return "weekly";
  if (median >= 12 && median <= 16) return "biweekly";
  return "irregular";
}
function normalizeTitle(title) {
  return title
    .replace(/\s*#\d+\b/g, "")
    .replace(/\s*\((rescheduled|moved|updated|cancelled)\)/gi, "")
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ---- categorize: deterministic match + band -----------------------------------
function kwHit(text, kw) {
  return new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
}
function deterministicMatch(participants, text) {
  const nonOwner = participants.filter((p) => p && p !== OWNER);
  return PROJECTS.map((p) => {
    const members = p.members.map(lc);
    const overlap = nonOwner.filter((x) => members.includes(x)).length;
    const pScore = nonOwner.length && members.length ? overlap / nonOwner.length : 0;
    const anyKw = p.keywords.some((k) => kwHit(text, k));
    const kScore = anyKw ? 0.6 : 0;
    return { projectId: p.id, confidence: +(0.6 * pScore + 0.4 * kScore).toFixed(2), anyKw };
  }).sort((a, b) => b.confidence - a.confidence);
}
// STUB for AI.generate (the ambiguous middle). The real Opus model reads the meeting
// title/description; here we approximate it the way run-demo.mjs (mail) does — route to
// the top candidate when its keyword appears, else unsure.
function stubLlm(top) {
  return top && top.anyKw ? { band: "likely", projectId: top.projectId } : { band: "unsure", projectId: null };
}
function categorizeSeries(bundle) {
  if (isSeriesNoise(bundle.occurrences)) return { cls: "noise", band: null, projectId: null };
  const ranked = deterministicMatch(bundle.participants, bundle.text);
  const top = ranked[0];
  if (top && top.confidence >= 0.7) return { cls: "project", band: "auto", projectId: top.projectId, confidence: top.confidence };
  // canUseLlm path: stub the LLM (escalation for the ambiguous middle)
  const v = stubLlm(top);
  if (v.projectId) return { cls: "project", band: v.band, projectId: v.projectId };
  if (top && top.confidence >= 0.45) return { cls: "project", band: "likely", projectId: top.projectId, confidence: top.confidence };
  return { cls: "unrouted-or-unsure", band: "unsure", projectId: null };
}

// ---- build series bundles (calendarSync.buildBundle) --------------------------
function buildSeries(events) {
  const map = new Map();
  for (const e of events) {
    const a = map.get(e.seriesId) || [];
    a.push(e);
    map.set(e.seriesId, a);
  }
  const series = [];
  for (const [seriesId, arr] of map) {
    const sorted = arr.sort((a, b) => a.startAt.localeCompare(b.startAt));
    const participants = [...new Set(sorted.flatMap((e) => e.attendees))].filter((a) => a && a !== OWNER);
    const title = normalizeTitle(sorted[sorted.length - 1].title) || "(no title)";
    const text = sorted.map((e) => `${e.title} ${e.description} ${e.location}`).join(" ");
    series.push({ seriesId, title, participants, text, cadence: deriveCadence(sorted), occurrences: sorted });
  }
  return series;
}

// ---- run ----------------------------------------------------------------------
const parsed = data.events.map(parseEvent);
const series = buildSeries(parsed);
const expected = data.expected;

const pad = (s, n) => String(s).padEnd(n);
console.log("\n=== calendar slice: recurrence grouping + noise + categorization (mock) ===\n");
console.log(pad("series", 12), pad("occ", 4), pad("cadence", 9), pad("result", 22), pad("expected", 22), "ok");
console.log("-".repeat(86));

let pass = 0, total = 0;
for (const s of series) {
  const exp = expected[s.seriesId];
  const res = categorizeSeries(s);
  const resultStr = res.cls === "project" ? `project:${res.projectId}` : res.cls;
  let ok = false;
  if (exp) {
    total++;
    if (exp.class === "project") ok = res.cls === "project" && res.projectId === exp.projectId;
    else if (exp.class === "noise") ok = res.cls === "noise";
    else ok = res.cls === "unrouted-or-unsure";
    // also check occurrence count + cadence where specified
    if (ok && exp.occurrences != null) ok = s.occurrences.length === exp.occurrences;
    if (ok && exp.cadence) ok = s.cadence === exp.cadence;
    if (ok) pass++;
  }
  const expStr = exp ? (exp.class === "project" ? `project:${exp.projectId}` : exp.class) : "(none)";
  console.log(pad(s.seriesId, 12), pad(s.occurrences.length, 4), pad(s.cadence, 9), pad(resultStr, 22), pad(expStr, 22), exp ? (ok ? "OK" : "XX") : "--");
}
console.log("-".repeat(86));
console.log(`\nSeries built: ${series.length} (from ${parsed.length} occurrences) — recurring collapsed correctly: ${series.find((s) => s.seriesId === "hf-series")?.occurrences.length === 3 ? "yes" : "NO"}`);
console.log(`Result: ${pass}/${total} matched expected.\n`);
if (pass !== total) process.exitCode = 1;

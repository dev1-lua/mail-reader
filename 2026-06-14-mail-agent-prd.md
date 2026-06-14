# PRD — Cortex Mail Agent (mail ingestion + project categorization specialist)

**Status:** Draft for build-chat. Not implemented.
**Date:** 2026-06-14
**Owner:** Devashish
**Companion handoff:** `docs/superpowers/handoffs/2026-06-14-cortex-mail-agent-handoff.md`
**Builds on:** Cortex program (`project_cortex_design.md` memory), the in-process Slice I email-ingestion design.

---

## 1. Why this exists

The project brain needs **email** as a first-class signal (today only calendar is ingested; the `emails` collection the classifier reads is dead — nothing writes it). The user wants to **experiment with a separate, purpose-built "mail agent"** that:

1. **Reads / captures** the user's mail (full-content snapshots, noise filtered out).
2. **Categorizes** mail threads into the user's projects (grounded, conservative).
3. **Hands the categorized result to the main agent** so My Day / `/inbox` / project pages surface mail context alongside meetings and calendar.

The bet: a focused mail specialist can be iterated, prompted, and tuned independently of the main agent, and keeps mail-reasoning isolated from the main agent's persona/onboarding pipeline.

> **This PRD's most important job is to make the "separate agent vs in-process" decision *explicit and falsifiable* before any code is written.** There is strong prior art in this codebase *against* deploying reasoning specialists as agents (see §9). Resolve §10 spikes first.

## 2. Goals / non-goals

**Goals**
- G1. Per-user Gmail ingested as **threads** with full-content snapshots, deduped, backfilled ~90 days, kept fresh by polling.
- G2. Noise (newsletters, OTPs, transactional, promotions) **filtered at ingest** — stored as low-priority context at most, never as project signal clutter.
- G3. Each ingested thread **categorized to a project** (or left unrouted) with a grounded confidence band and reasoning — same band vocabulary as the existing `routing_decisions` flow.
- G4. A **clean, typed hand-off contract** (data in / data out) the main agent consumes — see §7.
- G5. Multi-project edge cases handled: a project spans multiple threads; one thread touches multiple projects; recurring/automated senders.

**Non-goals (this agent)**
- N1. No routing-decision UI, no `/inbox` rendering (main agent + dashboard own surfacing).
- N2. No bottom-up project *discovery* (that's Slice III; this agent only categorizes against the *existing* project list, and optionally emits clustering *evidence* for III later).
- N3. No drafting/replying/sending mail (the main agent's existing gmail tools own that).
- N4. No calendar/meeting ingestion (already handled).
- N5. No Gmail Pub/Sub push in v1 — polling only (matches `calendar-sync`).

## 3. Where it fits (architecture)

```
        ┌─────────────────────── Gmail (per user, OAuth) ───────────────────────┐
        │                                                                        │
        ▼                                                                        │
  [MAIL AGENT]                                                                   │
   • email-sync JOB (poll) ── fetch threads ── noise-filter ── snapshot ──▶ email_messages
   • categorize ── thread → project (band + reasoning) ───────────────────▶ email_threads
        │                                                                        │
        │   HAND-OFF (pick ONE pattern in §6):                                   │
        │   (A) shared Data collections   →  main agent reads email_threads      │
        │   (B) webhook (data RPC)        →  main agent fetches typed JSON       │
        │   (C) Agents.invoke (LLM RPC)   →  main agent asks, gets text/JSON     │
        ▼                                                                        │
  [MAIN AGENT baseAgent_…1skpvk2r8]  ── agentPass / composeBriefing / web-routing-decisions ──▶ dashboard (My Day, /inbox, project pages)
```

**Key constraint that shapes everything:** the 90-day backfill + ongoing fetch **cannot** happen inside a single `Agents.invoke` (120 s ceiling). Ingestion **must** be a background **job** inside the mail agent (or the main agent). `Agents.invoke`/webhook is only ever for the *fast read/reason hand-off*, never the heavy fetch.

## 4. Responsibilities (decomposed)

### R1 — Ingestion (background job, modelled on `calendarSync.job.ts`)
- Poll Gmail per syncable user (`googleFetch(userId, …)`); cover **inbox + sent**.
- **Thread-centric:** list message IDs, group by `threadId`, fetch full content (`format=full`, decode body parts) for messages not already stored.
- **Backfill:** chunked/resumable via an `email_sync_state` cursor row per user; `EMAIL_SYNC_MAX_PER_RUN` budget; walk backward to a 90-day floor (configurable). **Idempotent dedup by `messageId`** (re-runs update, never duplicate — structurally avoids the zombie-lock class).
- Env-gated `NERVE_EMAIL_SYNC_ENABLED`; per-user concurrency; per-user try/catch; `GoogleTokenError → fireOauthReconnectInsight` (token-rot resilience).
- Hourly cron (tune later).

### R2 — Categorization (thread → project)
- **Deterministic-first noise filter** before any LLM spend: Gmail `CATEGORY_PROMOTIONS/SOCIAL/UPDATES/FORUMS` labels + `List-Unsubscribe` header + OTP/transactional patterns ⇒ `noise`. **Override-to-keep** if the message is directly To/From a known human contact or part of a thread the user replied to.
- **Project match** for non-noise threads: reuse the hybrid approach from `routing.ts` — participant-overlap (`participantMatch.ts`) + semantic `Data.search('projects', …)` → band; escalate the ambiguous middle to **Opus over full thread content** (`AI.generate`, parse via `parseLlmJsonObject`).
- Emit a **band** (`auto` / `likely` / `unsure`) + **reasoning** + **sourceRefs** (message/thread refs the decision cites) — grounding mandate.
- Edge cases: a thread touching multiple projects → allow >1 candidate with per-project confidence; a project spanning multiple threads → categorization is per-thread, aggregation is the main agent's job.

### R3 — Hand-off
- Expose the categorized threads to the main agent via the chosen integration pattern (§6) with the typed contract in §7.

## 5. Data model (collections the mail agent owns)

Mirrors calendar's messages/series split. Field names align with existing `RoutableEvent`/`routing_decisions` conventions.

```typescript
// email_messages — one row per Gmail message (the snapshot)
interface EmailMessageRow {
  messageId: string;          // Gmail message id — dedup key
  threadId: string;           // Gmail thread id
  userId: string;             // owner (scoping — see §8)
  orgIds: string[];           // for org visibility (NOT a visibility field — see §8)
  from: string;               // header
  to: string[];
  cc: string[];
  subject: string;
  bodyText: string;           // decoded full text snapshot
  snippet: string;            // Gmail snippet (cheap preview)
  labels: string[];           // Gmail labelIds (CATEGORY_*, etc.)
  isNoise: boolean;           // deterministic noise verdict
  receivedAt: string;         // ISO
  direction: 'inbound' | 'outbound';
  ingestedAt: string;         // ISO
}

// email_threads — one row per thread (the routable unit; ref = `email:<threadId>`)
interface EmailThreadRow {
  threadId: string;           // dedup key
  userId: string;
  orgIds: string[];
  subject: string;            // latest/representative subject
  participants: string[];     // union of from/to/cc across messages (display form)
  messageCount: number;
  firstAt: string;            // ISO
  lastAt: string;             // ISO
  isNoise: boolean;           // thread-level (all messages noise)
  // ── categorization (filled by R2; null until categorized) ──
  projectId: string | null;   // best-fit project, or null = unrouted
  band: 'auto' | 'likely' | 'unsure' | null;
  confidence: number | null;  // 0..1
  reasoning: string | null;
  sourceRefs: string[] | null;// message refs the decision cites
  candidates?: Array<{ projectId: string; confidence: number }>; // multi-project case
  categorizedAt: string | null;
  classifierVersion: string;  // e.g. "mail-agent-v1"
}

// email_sync_state — per-user backfill cursor (resumable, idempotent)
interface EmailSyncStateRow {
  userId: string;
  oldestSyncedAt: string | null;  // backfill frontier (walks toward the 90-day floor)
  newestSyncedAt: string | null;  // incremental frontier
  backfillComplete: boolean;
  lastRunAt: string | null;
  floorAt: string;                // 90-day floor (configurable)
}
```

## 6. Integration patterns (pick one — recommendation below)

| Pattern | Mechanism | Pros | Cons |
|---|---|---|---|
| **A. Shared Data** | mail agent's job writes `email_threads`; main agent reads them directly (repoint the dead `emails` read → `email_threads`). | Deterministic, cheap, no extra LLM round-trip, no 120 s ceiling, no billing-per-call. | **Requires Data collections to be shared across agents in the same org — UNVERIFIED (§10 spike #1).** |
| **B. Webhook (data RPC)** | mail agent exposes a READ webhook returning typed JSON; main agent fetches over HTTP. | Deterministic + typed; works even if Data is agent-isolated; no LLM variability. | Extra network hop; webhook has no implicit user → pass `userId`; still needs the mail agent to *have* the data (so it needs OAuth — §10 spike #2). |
| **C. `Agents.invoke` (LLM RPC)** | main agent asks the mail agent in natural language; gets `{text}` back. | Natural for *reasoning* hand-offs; matches the user's stated mental model. | 120 s ceiling, per-call billing + message persistence, LLM output variability for structured data, **onboarding-preprocessor block risk**, no recursion guard. **Wrong tool for bulk structured data.** |

**Recommendation:** ingestion is always a **job** (never an invoke). For the hand-off, prefer **A (shared Data)** if spike #1 confirms cross-agent Data sharing; else **B (webhook)**. Reserve **C (`Agents.invoke`)** only for a genuine natural-language ask ("summarize this user's mail relevant to project X this week") where prose is the desired output — not for moving rows. The user's "`agent.invoke`" intuition is best honored as a *thin C layer on top of B/A*, not as the data transport.

## 7. The hand-off contract (data IN / data OUT)

### If Pattern C (`Agents.invoke`) — the reasoning ask
```typescript
// IN (main agent → mail agent). From a job/tool, userId is implicit; from a webhook, pass it.
Agents.invoke(MAIL_AGENT_ID, {
  prompt: JSON.stringify({
    op: 'categorized_mail',
    userId,
    sinceISO,                 // window
    projects: CandidateProject[], // [{ projectId, name, members }] — main agent supplies the project list
  }),
  userId,                     // REQUIRED in webhook context
  threadId: `mail:${userId}`, // stable per-user thread → avoid history bloat
  channel: 'agent-invocation',
});
// OUT: { text, finishReason, usage, threadId } — `text` must be parseable JSON (see CategorizedMailResult)
```

### If Pattern B (webhook) — the data ask
```
POST  https://<mail-agent-host>/web-categorized-mail
body: { userId: string, sinceISO: string, projectIds?: string[] }
resp: CategorizedMailResult
```

### The payload (same shape for B or C)
```typescript
interface CategorizedMailResult {
  userId: string;
  generatedAt: string;                 // grounding: when
  windowSinceISO: string;
  threads: Array<{
    eventRef: string;                  // `email:<threadId>`
    threadId: string;
    subject: string;
    participants: string[];
    lastAt: string;
    messageCount: number;
    projectId: string | null;          // categorization
    band: 'auto' | 'likely' | 'unsure' | null;
    confidence: number | null;
    reasoning: string | null;          // grounding: why
    sourceRefs: string[];              // grounding: what sourced it (message refs)
  }>;
  counts: { total: number; categorized: number; unrouted: number; noiseFiltered: number };
}
```

This maps 1:1 onto the main agent's existing `RoutableEvent` (`email:<threadId>`) + `routing_decisions` pipeline, so the main agent's `gatherEvents` simply replaces the dead `listEmailsInScope` with "fetch CategorizedMailResult" and feeds the threads in as it already does for calendar/meetings.

## 8. Scoping & the `8004f88` trap (mandatory)

Every read the mail agent (and the main agent's consumer) does over these collections **must** scope by `{ userId }` query + explicit `if (d.userId !== scope.ownerId) continue` guard. **Do NOT use `applyVisibilityFilter`** — `email_messages`/`email_threads` carry `userId`+`orgIds` but no `visibility` field, so the fail-closed filter would drop every row (this is exactly the bug that hid calendar series and empties the candidate-projects list). Model the readers on `seriesRouting.ts:listUnroutedSeries`.

## 9. Lua primitives & config

```typescript
// The agent (separate deployment). NO onboarding/welcome preprocessor — it is headless;
// the welcome preprocessor blocks headless invokes at onboarding state B/C.
export const mailAgent = new LuaAgent({
  name: 'cortex-mail-agent',
  persona: '<headless mail-categorization specialist; returns JSON, no chit-chat>',
  model: 'anthropic/claude-opus-4-6',   // categorization reasoning is Opus-level; cost no object
  skills: [ /* mail-categorize tools if any */ ],
  jobs: [ emailSyncJob ],               // the polling ingestion job
  webhooks: [ webCategorizedMail ],     // Pattern B read webhook (if chosen)
  // NO preProcessors (no onboarding gate)
});
```
- **Job** `email-sync`: clone `calendarSync.job.ts` structure (env-gate, cursor, concurrency, token-rot handling). Cron hourly.
- **Webhook** `web-categorized-mail` (if Pattern B): READ-only, `bodySchema` + `event.body` (dashboard/agent-called webhooks must use body, not query — luaGet POSTs the body).
- Remember: adding a webhook needs `src/index.ts` registration; compile doesn't auto-discover `*.webhook.ts`.
- `AI.generate` for categorization: parse via `parseLlmJsonObject` (Anthropic fences JSON; installed lua-cli drops `structuredOutput`/`jsonSchema` on the wire).

## 10. Open spikes — RESOLVE BEFORE BUILDING

1. **Cross-agent Data scope (BLOCKER).** Do two agents in the same org (`24f3997c-…`) share Data collections? The docs do **not** say. If **yes** → Pattern A is simplest and best. If **no** → Pattern A is impossible; use B/C, and the mail agent needs its own copy of everything. *Verify empirically (tiny write-from-A/read-from-B spike) or via Lua support.*
2. **OAuth token scope (BLOCKER).** Does a second agent see the user's **Google/Gmail OAuth token** (tokens live in the main agent's `users.data`)? If **no**, the mail agent **cannot fetch Gmail at all** — the design must flip so the **main agent** (which holds OAuth) does the raw fetch and passes batches to the mail agent purely for *categorization reasoning* (the mail agent becomes a stateless classifier, Pattern C over raw mail). This materially changes R1's home.
3. **Is a separate agent warranted at all?** Prior art (`cortex-classifier`, `cortex-analyst`) chose **in-process `AI.generate`** over `Agents.invoke` for exactly this kind of tool-less reasoner (onboarding block, 120 s, no recursion guard, billing/persistence). If spikes #1/#2 come back unfavorable, the honest fallback is: build the **same logic in-process** (a `mail-sync` job + categorization service in the *main* agent, i.e. the original Slice I), and skip the separate deployment. Decide this explicitly; don't drift into a separate agent for its own sake.

**Recommended resolution order:** spike #2 → spike #1 → decide #3. If both #1 and #2 are favorable, build the true separate agent (Pattern A hand-off, ingestion job inside the mail agent). If either is unfavorable, fall back to in-process Slice I (mail-sync job + categorization in the main agent) — the data model (§5), noise filter (§4 R2), scoping (§8), and hand-off payload (§7) all carry over unchanged.

## 11. Landmines (carry-overs from memory + docs)

- `Agents.invoke` routes through the target's **onboarding preprocessor** → headless invoke blocks at state B/C unless the mail agent has **no** onboarding gate.
- **120 s invoke timeout** → ingestion is a job, never an invoke; only fast reads cross the boundary.
- **No recursion guard** → main → mail must never call back into main.
- **Webhook context has no user** → pass `userId` from the event payload.
- **Per-invoke billing + message persistence** → don't invoke in a loop over many threads; batch.
- **`8004f88` fail-closed filter** (§8).
- **Anthropic JSON fencing / dropped `structuredOutput`** → `parseLlmJsonObject`.
- **Google Meet capture is broken upstream** (Teams/Zoom only) — unrelated to mail but means meetings are thin right now; mail is the highest-leverage new signal.
- One known **OAuth-rot user** (`92dab903`) needs Google re-auth — will surface as a `GoogleTokenError` in the sync job (non-blocking, fire reconnect insight).

## 12. Acceptance criteria

- AC1. `email-sync` job ingests a test user's last 90 days into `email_threads`/`email_messages`, deduped, with `email_sync_state.backfillComplete=true`; re-running the job creates **zero** duplicates.
- AC2. Noise threads are flagged `isNoise=true` and excluded from project signal; a hand-curated set of ~20 messages (newsletters/OTP vs real human threads) classifies correctly.
- AC3. For the three test projects (Will / Highfield / Noblestride), real threads categorize to the right `projectId` with a sensible band; ambiguous threads land `unsure` (not force-attached); every categorized thread carries `reasoning` + `sourceRefs` (grounding).
- AC4. The main agent consumes `CategorizedMailResult` and email threads appear in `/inbox` "Needs routing" alongside calendar — **fixing the original symptom** (calendar-only inbox).
- AC5. Zero unexpected WhatsApp sends from any of this (preserve A2's `waSent:false` safety property).
- AC6. Thorough unit tests for the pure logic (noise classifier, thread aggregation, dedup, scoping guard, backfill cursor advance, token-rot path) — tests are not optional.

## 13. Build/ship checklist (user-driven ops)

1. Resolve §10 spikes; pick architecture; brainstorm → spec → user review → plan (writing-plans) → build via subagent-driven-development.
2. `npx vitest run` green; `lua compile --ci` clean.
3. `lua chat -e sandbox` / `lua test skill` smoke (welcome preprocessor blocks fresh sandbox users — use tool-level smoke).
4. `lua push all --force` → **ask before** `lua deploy all --force`.
5. Env flags (`lua env production -k NERVE_EMAIL_SYNC_ENABLED -v true`, etc.) flipped **after** writes land; trigger `lua jobs trigger -i email-sync` once; verify via `lua jobs history -i email-sync`.
6. Keep the 4 deliberately-uncommitted files unstaged; no Claude attribution in commits; ask before each commit.

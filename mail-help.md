# Design — Standalone WhatsApp Mail Agent (own onboarding · own OAuth · own Gmail fetch)

**Status:** Draft planning doc. Not implemented.
**Date:** 2026-06-14
**Owner:** Devashish
**Related:** `2026-06-14-mail-agent-prd.md` (the *headless categorization* mail agent — different shape; see §2), `project_cortex_design.md` (memory), main agent `baseAgent_agent_1778438693872_1skpvk2r8`.

---

## 1. What this is (one sentence)

A **new, separate Lua agent** that a user reaches **directly over WhatsApp**, which runs its **own per-user Google OAuth** consent flow and **fetches that user's Gmail** — fully self-contained, sharing no state with the main `mm-a` agent.

The user's three explicit requirements, verbatim:
1. **User can access it through WhatsApp** → it has its own WhatsApp channel + onboarding.
2. **Gets user-wise OAuth** → each user authorizes *this* agent against their own Google account; tokens stored per-user in *this* agent's Data.
3. **Can fetch their emails** → Gmail REST read, surfaced back over WhatsApp.

## 2. Why a separate agent (and how this differs from the headless mail-agent PRD)

The main `mm-a` agent already does WhatsApp + per-user OAuth + Gmail. So why a fresh one?

- **Isolation to experiment.** Mail onboarding/OAuth/fetch can be iterated and broken without touching the 150-primitive main agent or its onboarding pipeline.
- **It dodges the two BLOCKER spikes** that stalled `2026-06-14-mail-agent-prd.md`. That PRD imagined a *headless* categorization specialist and got stuck on: (#1) *can a 2nd agent in the same org read the main agent's Data collections?* and (#2) *can a 2nd agent see the user's Google OAuth token stored in the main agent's `users.data`?* — both unverified.
  **This design moots both.** A standalone, user-facing agent that runs its **own** OAuth has its **own** tokens and its **own** Data. It never needs to borrow anything from the main agent. The hard, unanswered cross-agent questions simply don't arise.
- **Honest scope note:** because it's self-contained, in v1 this agent does **not** feed the main agent's project brain. If/when we want mail to flow into My Day / `/inbox` / project routing, that hand-off is a *later* slice and re-opens spike #1/#2 (or is solved by having this agent POST results to a main-agent webhook). v1 is deliberately standalone.

## 3. Goals / non-goals

**Goals (v1)**
- G1. A user messages the agent on WhatsApp and gets onboarded (no link to the main agent; this is its own front door).
- G2. The agent walks the user through Google OAuth (consent link → callback → token stored per-user) entirely on its own.
- G3. The user can ask, in WhatsApp, things like *"show me my latest emails"* / *"any unread from \<person\>?"* / *"summarize my inbox today"* and get a grounded answer pulled live from their Gmail.
- G4. Token-rot is handled gracefully (expired/revoked → agent asks the user to reconnect, doesn't crash).
- G5. Strict per-user scoping — user A can never see user B's mail (own-user guard on every read).

**Non-goals (v1)**
- N1. No write/draft/send mail (read-only; `gmail.readonly` scope).
- N2. No project categorization / routing / hand-off to the main agent (that's the headless PRD's job; explicitly later).
- N3. No 90-day background backfill / ingestion job in v1 — **on-demand fetch only** (user asks → agent fetches live). A polling job is a later slice if we want proactive digests.
- N4. No dashboard/web UI — WhatsApp is the only surface.
- N5. No calendar/meetings — mail only.

## 4. The big decisions (made for you — flag any you want changed)

| # | Decision | Default chosen | Why / alternative |
|---|---|---|---|
| D1 | **Separate vs in-process** | **Separate Lua agent** (`mail-agent`, new deployment). | This is the user's explicit ask. It's also the only way to get a *distinct WhatsApp front door*. |
| D2 | **Google OAuth client** | **Reuse the existing published GCP OAuth client** (same `GOOGLE_CLIENT_ID`/secret as main agent), just **add this agent's callback URL to the GCP redirect-URI allow-list**. | The main client is already **published** with `gmail.modify` verified (`project_oauth_testing_mode_token_rot`). A brand-new client would need Google's multi-week sensitive-scope verification. Reusing it = zero verification; tokens are still granted + stored *independently* per agent. Alternative: separate client = clean blast radius but re-verification pain. |
| D3 | **Gmail scope** | **`gmail.readonly`** only. | v1 is read-only; subset of the already-verified `gmail.modify`, so reuse (D2) stays valid. |
| D4 | **Token storage** | This agent's **own** `users.data` (per-user), via its own OAuth callback. | Self-contained; sidesteps spike #2 entirely. |
| D5 | **WhatsApp channel** | **Its own phone number on the same Meta WABA** (or a new number). New-agent WhatsApp = Meta Business Cloud API (Phone Number ID + WABA ID + System User token) — `project_lua_whatsapp_waba_only`. | A second agent needs its own Phone Number ID. **This is the one real external dependency** — you must provision/point a WhatsApp number at this agent. No QR fallback exists. |
| D6 | **Fetch model** | **On-demand** (user asks → fetch live), not background polling. | Smallest correct v1; avoids the job/cursor/dedup machinery. Polling digest = later slice. |
| D7 | **Mail summarization model** | Gemini Flash for chat routing; **Opus for any "summarize my inbox" synthesis** (`SUMMARIZE_CLAUDE_MODEL` pattern). | Matches the main agent's cost/quality split. Plain "list my latest 10" needs no LLM at all. |

## 5. Architecture

```
  WhatsApp user
       │  (their own number ↔ this agent's WABA number)
       ▼
┌─────────────────────────── mail-agent (new Lua deployment) ───────────────────────────┐
│                                                                                        │
│  preProcessor: welcome-on-link        ── new user? → greet → prompt "connect Google"   │
│      (own onboarding state machine; NO dependency on main agent)                       │
│                                                                                        │
│  skill: mail  ── tools the LLM calls ───────────────────────────────────────────────┐ │
│     • ConnectGoogleTool      → returns a per-user OAuth consent URL                   │ │
│     • ListRecentEmailsTool   → googleFetch(userId, gmail messages?q=…) → list         │ │
│     • SearchGmailTool        → googleFetch(userId, …?q=<query>)                       │ │
│     • ReadEmailTool          → googleFetch(userId, messages/<id>?format=full)         │ │
│     • SummarizeInboxTool     → fetch N → AI.generate (Opus) → grounded summary        │ │
│  └───────────────────────────────────────────────────────────────────────────────────┘ │
│                                                                                        │
│  webhook: oauth-google-callback  ── Google redirects here → exchange code → store      │
│      token in THIS agent's users.data[userId]                                          │
│                                                                                        │
│  service: google.ts  ── googleFetch(userId,url): load token, refresh if stale, call    │
│      Gmail REST; throw GoogleTokenError on revoke/expiry                                │
│                                                                                        │
│  persona: headed, friendly mail assistant (chat, not headless)                         │
└────────────────────────────────────────────────────────────────────────────────────────┘
       ▲                                            │
       │ consent URL (WhatsApp message)             │ redirect with ?code=…
       └──────────────── user's browser ───────────►┘  → Google OAuth consent → callback
```

**Three flows, end to end:**

1. **Onboard** — user messages the agent → `welcome-on-link` sees an un-onboarded user → greets, explains, and asks them to connect Google. (Mirror the main agent's preprocessor; the link-text gotcha in §8 means the welcome fires on the user's *next* message, not on link.)
2. **Connect Google** — agent (via `ConnectGoogleTool`) sends a one-tap consent URL. User authorizes in browser → Google redirects to this agent's `oauth-google-callback` webhook with `?code` → webhook exchanges the code for tokens → stores them in this agent's `users.data[userId]` → pings the user on WhatsApp "✅ connected."
3. **Fetch mail** — user asks "show my latest emails" → LLM calls `ListRecentEmailsTool` → `googleFetch(userId, gmail messages list)` → returns sender/subject/snippet/date → agent formats a tidy WhatsApp message. "Summarize" routes through `SummarizeInboxTool` (Opus, grounded: shows what it read).

## 6. Components / Lua primitives to build

All modelled on existing main-agent code (file refs from the handoff doc §7 / memory):

| Primitive | Kind | Clone from / pattern | Notes |
|---|---|---|---|
| `mail-agent` | LuaAgent | new `agent` const; CLI manages `lua.skill.yaml` | `{ name, persona, skills:[mail], webhooks:[oauthCallback, oauthStart?], preProcessors:[welcome] , model }`. Default `google/gemini-2.5-flash`. |
| `welcome-on-link` | preProcessor | main agent's `welcome-on-link` (4-state machine A/B/C/D, `project_welcome_preprocessor_state_machine`) | **Simplify hard.** v1 states: un-onboarded → ask to connect Google → connected. Phone via `user._luaProfile.mobileNumbers[0]`; `user.userId` (not `uid`). |
| `mail` | skill | new | Hosts the 5 tools below. |
| `ConnectGoogleTool` | tool | derive an OAuth `authUrl` with state=userId | Returns the consent URL as text the persona sends. Scope `gmail.readonly`. |
| `ListRecentEmailsTool` | tool | `src/skills/tools/ListUnreadEmailsTool.ts` (main agent) | `googleFetch(userId, ".../messages?q=…")` then per-message `format=metadata` headers From/Subject/Date. |
| `SearchGmailTool` | tool | main agent's `SearchGmail` | passes user's natural query as Gmail `q`. |
| `ReadEmailTool` | tool | main agent's `ReadGmailMessage` | `format=full`, decode body parts. |
| `SummarizeInboxTool` | tool | `AI.generate` + `parseLlmJsonObject` | Opus; **grounding mandate** — show count read + time window. |
| `oauth-google-callback` | webhook | main agent's `oauth-google-callback.webhook.ts` | exchange `code`→tokens; store per-user; **register in `src/index.ts`** (compile doesn't auto-discover webhooks — `project_lua_webhook_registration_gap`). `bodySchema`+`event.body` if dashboard-called; for Google's GET redirect it's a query param — confirm webhook receives query for the redirect path. |
| `google.ts` | service | main agent's `src/services/google.ts` | `googleFetch(userId,url)`; refresh-on-stale; `GoogleTokenError` on revoke. |

**New agent scaffolding:** `/lua-agent-builder:lua-init` (collects name/org/model) creates the project; or stand it up inside this repo as a second agent export. Decide repo layout in build-planning (separate repo vs. monorepo second-agent). Recommendation: **separate folder/repo** so its `lua.skill.yaml` and deploys don't tangle with the main agent's 150 primitives.

## 7. Per-user OAuth — the part that needs the most care

This is the highest-risk piece. Concrete checklist:

1. **GCP redirect URI.** This agent's `oauth-google-callback` webhook has a *Lua-hosted* URL distinct from the main agent's `bridge.luameet.in/oauth/google/callback`. That new URL **must be added to the OAuth client's Authorized redirect URIs at the GCP Console** — env changes do *not* propagate to Google's allow-list (`project_google_oauth_redirect_uri_drift`). Until it's whitelisted, every callback 400s.
2. **Reuse the published client (D2).** Set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` env on this agent = the main agent's values. Because the client is already **published** (not in testing mode), tokens won't rot on the 7-day testing cadence (`project_oauth_testing_mode_token_rot`).
3. **`state` = userId.** The consent URL carries `state=<userId>` so the callback knows which user to store tokens against (webhook context has no implicit user — `project_lua_preprocessor_notes` / handoff §8).
4. **Token storage shape.** Store `{ access_token, refresh_token, expiry, scope }` in this agent's `users.data[userId]` (its own Data — independent of main agent). `googleFetch` refreshes using `refresh_token` when `access_token` is stale.
5. **Scope.** Request `https://www.googleapis.com/auth/gmail.readonly` (+ `openid email` to identify the account). Subset of the verified `gmail.modify` → no re-verification.
6. **Revoke/expiry path.** `googleFetch` throws `GoogleTokenError` → tool catches → persona tells the user "your Google connection expired, tap here to reconnect" and re-sends a consent URL. Never silently fail (grounding mandate).

## 8. Landmines (carried from memory — do not re-learn the hard way)

- **WhatsApp is WABA-only** (`project_lua_whatsapp_waba_only`): a second agent needs its own Phone Number ID + WABA ID + System User token. No QR pairing. **This is the gating external setup (D5).**
- **`link-me-to:<agentId>` text is swallowed by the platform** (`project_whatsapp_link_me_to_swallowed`): if onboarding uses a deep link, the connect message never reaches the runtime; the welcome must fire on the user's **next** message. The greedy parser also eats trailing text (`project_link_me_to_parser_greedy`).
- **WhatsApp profile name leaks into LLM context** (`project_whatsapp_profile_name_leak`): don't let the model treat a profile name as "returning user." Gate onboarding deterministically in the preprocessor, not via the LLM.
- **Welcome preprocessor blocks fresh sandbox users at state B/C** (`feedback_sandbox_chat_preprocessor_block`): you can't full-round-trip test onboarding in `lua chat -e sandbox`; use `lua test skill --name` for tool-level smoke.
- **OAuth redirect_uri drift** (§7.1) — the #1 cause of a silent 400 on callback.
- **Webhook needs `src/index.ts` registration** (`project_lua_webhook_registration_gap`) — `lua compile` doesn't auto-discover `*.webhook.ts`. `/lua-agent-builder:lua-new` handles it.
- **`AI.generate` JSON fencing** (`project_lua_cli_ai_constraints`): installed lua-cli drops `structuredOutput`/`jsonSchema` on the wire; Anthropic fences JSON → parse via shared `parseLlmJsonObject`. 30 s wall.
- **One known OAuth-rot user** (`92dab903`) needs Google re-auth — surfaces as `GoogleTokenError`; non-blocking (reconnect prompt).
- **`lua push` uploads, `lua deploy` activates** (`feedback_lua_push_vs_deploy`); **ask before every deploy** (`feedback_ask_before_every_lua_deploy`).

## 9. Data model (this agent's own collections)

```typescript
// users.data[userId] — per-user OAuth + onboarding state (this agent's own store)
interface MailAgentUser {
  userId: string;
  phone: string;                 // from _luaProfile.mobileNumbers[0]
  onboardingState: 'new' | 'awaiting_oauth' | 'connected';
  google?: {
    accessToken: string;
    refreshToken: string;
    expiry: string;              // ISO
    scope: string;
    email: string;               // the connected Google account
    connectedAt: string;
  };
}

// (v1 has NO email cache — fetch is on-demand. A later polling slice would add
//  email_threads/email_messages mirroring the headless PRD §5 if we want digests.)
```

Every read that touches Google data **must** scope by `{ userId }` and guard `if (row.userId !== caller) throw` — own-user only (G5). Do **not** use `applyVisibilityFilter` (it's fail-closed and would drop rows with no `visibility` field — the `8004f88` trap, handoff §6).

## 10. WhatsApp UX (happy path)

```
User:  hey
Agent: 👋 I'm your mail assistant. I can read your Gmail and pull up messages
       for you right here. First, connect your Google account:
       → https://<agent-host>/oauth/google/start?u=<userId>
       (read-only — I can't send or delete anything.)

[user taps, authorizes, Google redirects to callback]

Agent: ✅ Connected as devashish@gostylist.in. Try: "show my latest emails"
       or "any unread from Conor?"

User:  show my latest 5 emails
Agent: Here are your 5 most recent:
       1. Conor — "Highfield kickoff notes" · 2h ago
       2. Stripe — "Your receipt" · 5h ago
       …
       Want me to open any of them?
```

## 11. Build order (slices)

- **Slice 0 — WhatsApp + OAuth foundation (the actual ask).**
  - S0.1 `lua init` the new agent; minimal persona; deploy a "hello" that replies on WhatsApp (proves the channel/number works — D5).
  - S0.2 `welcome-on-link` preprocessor (deterministic onboarding gate) + `ConnectGoogleTool` (consent URL) + `oauth-google-callback` webhook + `google.ts`. Whitelist the redirect URI at GCP (§7.1). Prove: user connects Google, token lands in `users.data`.
  - S0.3 `ListRecentEmailsTool` + `ReadEmailTool` + `SearchGmailTool` → user fetches real mail over WhatsApp. **This satisfies all three requirements.**
- **Slice 1 — polish.** `SummarizeInboxTool` (Opus, grounded); `GoogleTokenError` reconnect UX; thorough unit tests for token refresh, scoping guard, onboarding state transitions (`feedback_testing_posture` — tests not optional).
- **Slice 2 (later, optional) — proactive + hand-off.** Background polling digest (`calendarSync.job.ts` pattern, env-gated); and/or POST categorized mail to a main-agent webhook to feed the project brain (re-opens spike #1/#2 — decide then).

## 12. Acceptance criteria (v1 = Slice 0)

- AC1. A fresh WhatsApp user messaging this agent's number gets a deterministic onboarding greeting (no main-agent dependency, no profile-name "returning user" hallucination).
- AC2. The user completes Google OAuth via a consent link from the agent; tokens land in *this* agent's `users.data[userId]`; the agent confirms the connected account over WhatsApp.
- AC3. The user fetches real Gmail (list / read / search) over WhatsApp; results are live and correct.
- AC4. User A cannot retrieve user B's mail (own-user guard verified by test).
- AC5. A revoked/expired token produces a friendly reconnect prompt, not an error/crash.
- AC6. Unit tests cover token refresh, the scoping guard, and onboarding-state transitions; `lua compile --ci` clean.

## 13. Open items to confirm before build-planning

These are the only things I couldn't decide from context — defaults proposed, change any:

1. **WhatsApp number (D5)** — which Phone Number ID does this agent answer on? New number, or repoint an existing one? *(Hard external dependency — nothing works without it.)*
2. **Repo layout** — separate repo/folder for the new agent (recommended), or a second agent export inside `mm-a`?
3. **OAuth client (D2)** — confirm reusing the published GCP client (no re-verification) vs. a fresh client.
4. **Standalone-forever vs. eventual hand-off (§2/N2)** — is v1 genuinely standalone, or should Slice 2 hand-off to the main agent be on the roadmap now? (Affects whether the data model mirrors the headless PRD's `email_threads` from the start.)

---

### Next step
Once you confirm §13 (or say "defaults are fine"), I'll turn this into a step-by-step implementation plan via the **writing-plans** skill, then build Slice 0 with subagent-driven-development (Sonnet implements, Opus reviews; ask before every deploy).

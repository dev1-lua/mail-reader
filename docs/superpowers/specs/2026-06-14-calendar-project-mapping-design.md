# Calendar → project mapping (design)

Date: 2026-06-14
Status: approved (build)

## Goal

Extend the Observer mail agent so Google Calendar events are mapped to the **same
projects** the mail slice already routes threads into (`will`, `highfield`,
`noblestride`). The result is a unified mail+calendar-per-project view. This mirrors
the mail slice 1:1 so the two halves stay symmetric.

## Decisions (locked)

1. **Source:** fresh ingestion via the Google Calendar API inside this agent (not a
   read of the main agent's calendar). Requires adding `calendar.readonly` scope and
   re-minting the owner refresh token.
2. **Recurrence:** collapse recurring meetings into one **series**, routed once, with
   occurrences aggregated. `seriesId = recurringEventId || eventId`.
3. **Surfacing:** fold meetings into the existing `get_my_update` briefing (mail +
   meetings grouped per project).

## New `src/calendar/` slice (mirrors `src/mail/`)

- `config.ts` — `CAL` config (window/budget/model) + `COLLECTIONS`
  (`calendar_events`, `meeting_series`, `calendar_sync_state`). Imports the same
  `PROJECTS` from `mail/config`.
- `gcal.ts` — Calendar REST client: `listEvents` (`singleEvents=true`,
  `timeMin`/`timeMax`, paged) → `ParsedEvent`. Reuses the OAuth refresh pattern from
  `gmail.ts`.
- `types.ts` — `CalendarEventRow` (one per occurrence), `MeetingSeriesRow` (routable
  unit), `CalendarSyncStateRow`. Reuses `Verdict` from `mail/types`.
- `categorize.ts` — `categorizeSeries`: deterministic (attendee overlap +
  title/description/location keyword hit) → band; LLM fallback for the ambiguous
  middle. Light noise filter (declined / solo-block / holiday-birthday calendars).
- `repo.ts` — Data access, scoped by `userId` query + explicit
  `if (r.userId !== userId) continue` guard. **Never `applyVisibilityFilter`** (the
  `8004f88` fail-closed trap — these rows have no `visibility` field).
- `calendarSync.job.ts` — poll → upsert events → group by `recurringEventId` into
  series → categorize each touched series (LLM-budgeted) → advance cursor. Env-gated
  `NERVE_CALENDAR_SYNC_ENABLED`. Idempotent dedup by `seriesId` / `eventId`.

## Data model

```typescript
interface CalendarEventRow {
  eventId: string;            // occurrence id — dedup key
  seriesId: string;           // recurringEventId || eventId
  userId: string;
  title: string;
  description: string;
  location: string;
  organizer: string;
  attendees: string[];        // emails (lowercased), owner excluded for matching
  startAt: string;            // ISO
  endAt: string;              // ISO
  isAllDay: boolean;
  isRecurring: boolean;
  status: string;             // confirmed / tentative / cancelled
  responseStatus: string;     // owner's response: accepted / declined / needsAction
  isNoise: boolean;
  ingestedAt: string;
}

interface MeetingSeriesRow {
  seriesId: string;           // routable ref cal:<seriesId> — dedup key
  userId: string;
  title: string;              // normalized representative title
  participants: string[];     // union of attendees across occurrences
  cadence: 'weekly' | 'biweekly' | 'irregular' | 'one-off';
  occurrenceCount: number;
  firstAt: string;
  lastAt: string;
  nextAt: string | null;      // soonest future occurrence
  isNoise: boolean;
  projectId: string | null;
  band: 'auto' | 'likely' | 'unsure' | null;
  confidence: number | null;
  reasoning: string | null;
  sourceRefs: string[] | null;
  candidates: Array<{ projectId: string; confidence: number }> | null;
  aggregatedContext: {
    recentSummaries: string[];   // per-occurrence title/desc, newest first
    relatedThreadRefs: string[]; // email:<threadId> — [] for now (out of scope)
  };
  categorizedAt: string | null;
  classifierVersion: string;
}

interface CalendarSyncStateRow {
  userId: string;
  pageToken: string | null;
  syncToken: string | null;   // Calendar incremental sync token (future use)
  lastRunAt: string | null;
  totalIngested: number;
}
```

## Window

Calendar spans past and future: `timeMin = now − CALENDAR_SYNC_FLOOR_DAYS`,
`timeMax = now + CALENDAR_SYNC_FUTURE_DAYS`.

## OAuth (prerequisite)

- Add `https://www.googleapis.com/auth/calendar.readonly` to the scope in
  `mail/oauth.ts` and to `scripts/get-gmail-token.mjs`.
- The owner's current `GMAIL_REFRESH_TOKEN` is Gmail-only → **re-run the token
  script once and re-consent** to mint a token that also grants Calendar.
- Same `gmail_connections` token store is reused (one Google token, both scopes).

## Surfacing

`get_my_update` additionally loads `meeting_series` for the user (scoped) and folds
meetings into the per-project briefing. A new `sync_my_calendar` tool parallels
`sync_my_mail`. Register the new job + tool in `src/index.ts`; persona mentions
calendar.

## Env additions

`NERVE_CALENDAR_SYNC_ENABLED`, `CALENDAR_SYNC_FLOOR_DAYS` (default 14),
`CALENDAR_SYNC_FUTURE_DAYS` (default 30), `CALENDAR_MAX_PER_RUN` (default 50),
`CALENDAR_MAX_LLM_PER_RUN` (default 25), `CALENDAR_CATEGORIZE_MODEL`.

## Out of scope

Linking mail threads to a series (`relatedThreadRefs` stays `[]`), bottom-up project
discovery/auto-proposal, Google Meet/transcript content.

## Landmines respected

- Fail-closed visibility filter → manual `userId` scoping only.
- 120s invoke ceiling → ingestion is a **job**, not an invoke.
- Idempotent dedup by `seriesId`/`eventId`; re-routing updates, never double-attaches.
- Defensive JSON parsing of `AI.generate` output (fenced/unfenced).

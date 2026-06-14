// Row shapes (stored under DataEntry.data) + intermediate types for the calendar slice.

export interface CalendarEventRow {
  eventId: string;            // occurrence id — dedup key
  seriesId: string;           // recurringEventId || eventId
  userId: string;
  title: string;
  description: string;
  location: string;
  organizer: string;
  attendees: string[];        // emails (lowercased)
  startAt: string;            // ISO
  endAt: string;              // ISO
  isAllDay: boolean;
  isRecurring: boolean;
  status: string;             // confirmed / tentative / cancelled
  responseStatus: string;     // owner's response: accepted / declined / tentative / needsAction
  isNoise: boolean;
  ingestedAt: string;
}

export interface MeetingSeriesRow {
  seriesId: string;           // routable ref cal:<seriesId> — dedup key
  userId: string;
  title: string;              // normalized representative title
  participants: string[];     // union of attendees across occurrences (owner excluded)
  cadence: 'weekly' | 'biweekly' | 'irregular' | 'one-off';
  occurrenceCount: number;
  firstAt: string;            // ISO
  lastAt: string;             // ISO
  nextAt: string | null;      // soonest future occurrence (ISO), null if all past
  isNoise: boolean;
  projectId: string | null;
  band: 'auto' | 'likely' | 'unsure' | null;
  confidence: number | null;
  reasoning: string | null;
  sourceRefs: string[] | null; // event refs the decision cites
  candidates: Array<{ projectId: string; confidence: number }> | null;
  aggregatedContext: {
    recentSummaries: string[];   // per-occurrence title/desc, newest first
    relatedThreadRefs: string[]; // email:<threadId> — [] for now (out of scope)
  };
  categorizedAt: string | null;
  classifierVersion: string;
}

export interface CalendarSyncStateRow {
  userId: string;
  pageToken: string | null;
  syncToken: string | null;   // Calendar incremental sync token (reserved for future use)
  lastRunAt: string | null;
  totalIngested: number;
}

// Normalized Calendar event returned by the client (one per occurrence).
export interface ParsedEvent {
  eventId: string;
  seriesId: string;
  title: string;
  description: string;
  location: string;
  organizer: string;
  attendees: string[];
  startAt: string;
  endAt: string;
  isAllDay: boolean;
  isRecurring: boolean;
  status: string;
  responseStatus: string;
}

export const CALENDAR_CLASSIFIER_VERSION = 'calendar-agent-v1';

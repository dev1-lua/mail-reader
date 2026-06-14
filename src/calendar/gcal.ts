import { CAL } from './config';
import type { ParsedEvent } from './types';

// Minimal Google Calendar REST client. Per-user: takes the caller's refresh token,
// reusing the single OAuth client (id/secret) for token refresh. Mirrors gmail.ts.
// NOTE: the token must have been granted https://www.googleapis.com/auth/calendar.readonly
// (see mail/oauth.ts SCOPE) — a Gmail-only token will 403 here.

async function getAccessToken(refreshToken: string): Promise<string> {
  const { clientId, clientSecret } = CAL.google;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Missing Google OAuth client creds or user refresh token');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`Calendar token refresh failed ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { access_token: string };
  return j.access_token;
}

async function gapi(token: string, path: string): Promise<any> {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Calendar ${path.split('?')[0]} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

export interface CalendarClient {
  // Returns one page of fully-expanded single events between timeMin/timeMax.
  listEvents(
    timeMinISO: string,
    timeMaxISO: string,
    pageToken: string | null,
    max: number
  ): Promise<{ events: ParsedEvent[]; nextPageToken: string | null }>;
}

export async function makeCalendarClient(refreshToken: string): Promise<CalendarClient> {
  const token = await getAccessToken(refreshToken);
  return {
    async listEvents(timeMinISO, timeMaxISO, pageToken, max) {
      const params = new URLSearchParams({
        singleEvents: 'true', // expand recurring events into instances (each carries recurringEventId)
        orderBy: 'startTime',
        timeMin: timeMinISO,
        timeMax: timeMaxISO,
        maxResults: String(max),
        showDeleted: 'false',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const j = await gapi(token, `calendars/primary/events?${params}`);
      const events = (j.items || []).map(parseEvent).filter(Boolean) as ParsedEvent[];
      return { events, nextPageToken: j.nextPageToken || null };
    },
  };
}

function lc(s: any): string {
  return String(s || '').trim().toLowerCase();
}

// Google start/end is either { dateTime } (timed) or { date } (all-day).
function whenISO(slot: any): { iso: string; allDay: boolean } {
  if (slot?.dateTime) return { iso: new Date(slot.dateTime).toISOString(), allDay: false };
  if (slot?.date) return { iso: new Date(`${slot.date}T00:00:00Z`).toISOString(), allDay: true };
  return { iso: '', allDay: false };
}

function parseEvent(e: any): ParsedEvent | null {
  if (!e || !e.id) return null;
  const start = whenISO(e.start);
  const end = whenISO(e.end);
  const attendeesRaw: any[] = e.attendees || [];
  const attendees = attendeesRaw.map((a) => lc(a.email)).filter(Boolean);
  const self = attendeesRaw.find((a) => a.self) || null;
  return {
    eventId: e.id,
    seriesId: e.recurringEventId || e.id, // recurring instances share recurringEventId
    title: String(e.summary || '(no title)'),
    description: String(e.description || '').slice(0, 4000),
    location: String(e.location || ''),
    organizer: lc(e.organizer?.email),
    attendees,
    startAt: start.iso,
    endAt: end.iso,
    isAllDay: start.allDay,
    isRecurring: !!e.recurringEventId,
    status: String(e.status || 'confirmed'),
    responseStatus: String(self?.responseStatus || (e.organizer?.self ? 'accepted' : 'needsAction')),
  };
}

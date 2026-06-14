import { Data } from 'lua-cli';
import { COLLECTIONS } from './config';
import type { CalendarEventRow, MeetingSeriesRow, CalendarSyncStateRow, ParsedEvent } from './types';

async function findOne(coll: string, filter: Record<string, any>): Promise<{ id: string; data: any } | null> {
  const res: any = await Data.get(coll, filter, 1, 1);
  const arr = res?.data || [];
  return arr.length ? { id: arr[0].id, data: arr[0].data } : null;
}

export async function eventExists(userId: string, eventId: string): Promise<boolean> {
  return (await findOne(COLLECTIONS.events, { userId, eventId })) !== null;
}

export async function upsertEvent(row: CalendarEventRow): Promise<void> {
  const existing = await findOne(COLLECTIONS.events, { userId: row.userId, eventId: row.eventId });
  const searchText = `${row.title} ${row.description} ${row.location}`.slice(0, 1000);
  if (existing) await Data.update(COLLECTIONS.events, existing.id, row, searchText);
  else await Data.create(COLLECTIONS.events, row, searchText);
}

function toParsed(r: CalendarEventRow): ParsedEvent {
  return {
    eventId: r.eventId,
    seriesId: r.seriesId,
    title: r.title,
    description: r.description,
    location: r.location,
    organizer: r.organizer,
    attendees: r.attendees,
    startAt: r.startAt,
    endAt: r.endAt,
    isAllDay: r.isAllDay,
    isRecurring: r.isRecurring,
    status: r.status,
    responseStatus: r.responseStatus,
  };
}

export async function getSeriesEvents(userId: string, seriesId: string): Promise<ParsedEvent[]> {
  const res: any = await Data.get(COLLECTIONS.events, { userId, seriesId }, 1, 200);
  const rows: CalendarEventRow[] = (res?.data || [])
    .map((e: any) => e.data as CalendarEventRow)
    .filter((r: CalendarEventRow) => r.userId === userId); // explicit guard, never a visibility filter
  return rows.map(toParsed);
}

export async function getUserEvents(userId: string, limit = 300): Promise<ParsedEvent[]> {
  const res: any = await Data.get(COLLECTIONS.events, { userId }, 1, limit);
  const rows: CalendarEventRow[] = (res?.data || [])
    .map((e: any) => e.data as CalendarEventRow)
    .filter((r: CalendarEventRow) => r.userId === userId); // explicit guard, never a visibility filter
  return rows.map(toParsed);
}

export async function upsertSeries(row: MeetingSeriesRow): Promise<void> {
  const existing = await findOne(COLLECTIONS.series, { userId: row.userId, seriesId: row.seriesId });
  const searchText = `${row.title} ${row.participants.join(' ')}`.slice(0, 1000);
  if (existing) await Data.update(COLLECTIONS.series, existing.id, row, searchText);
  else await Data.create(COLLECTIONS.series, row, searchText);
}

export async function getState(userId: string): Promise<CalendarSyncStateRow | null> {
  const e = await findOne(COLLECTIONS.state, { userId });
  return e ? (e.data as CalendarSyncStateRow) : null;
}

export async function saveState(state: CalendarSyncStateRow): Promise<void> {
  const e = await findOne(COLLECTIONS.state, { userId: state.userId });
  if (e) await Data.update(COLLECTIONS.state, e.id, state);
  else await Data.create(COLLECTIONS.state, state);
}

export async function listSeries(userId: string, limit = 50): Promise<MeetingSeriesRow[]> {
  const res: any = await Data.get(COLLECTIONS.series, { userId }, 1, limit);
  return (res?.data || [])
    .map((e: any) => e.data as MeetingSeriesRow)
    .filter((r: MeetingSeriesRow) => r.userId === userId);
}

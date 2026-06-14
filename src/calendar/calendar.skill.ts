import { LuaSkill, LuaTool, User } from 'lua-cli';
import { z } from 'zod';
import { CAL } from './config';
import { getConnection } from '../mail/connections';
import { makeCalendarClient } from './gcal';
import { eventHasNoiseSignal } from './categorize';
import * as repo from './repo';
import type { CalendarEventRow } from './types';

async function currentUserId(): Promise<string> {
  const u: any = await User.get();
  return String(u?.userId || u?.id || u?.data?.userId || 'anon');
}

export class SyncMyCalendarTool implements LuaTool {
  name = 'sync_my_calendar';
  description = "Fetch the user's recent and upcoming Google Calendar events (after they've connected Google), filter housekeeping noise, and store them.";
  inputSchema = z.object({
    pastDays: z.number().int().min(1).max(90).optional(),
    futureDays: z.number().int().min(1).max(90).optional(),
  });

  async execute(input: z.infer<typeof this.inputSchema>) {
    const userId = await currentUserId();
    const conn = await getConnection(userId);
    if (!conn?.refreshToken) {
      return { message: "You haven't connected Google yet — use connect_email first (it now also grants calendar access)." };
    }
    const ownerEmail = (conn.email || CAL.ownerEmail).toLowerCase();
    const past = input.pastDays ?? CAL.floorDays;
    const future = input.futureDays ?? CAL.futureDays;
    const now = Date.now();
    const timeMinISO = new Date(now - past * 86400000).toISOString();
    const timeMaxISO = new Date(now + future * 86400000).toISOString();

    let cal;
    try {
      cal = await makeCalendarClient(conn.refreshToken);
    } catch (e) {
      return { message: `Couldn't reach Google Calendar (${String(e).slice(0, 120)}). If you connected before calendar access was added, reconnect with connect_email.` };
    }

    let fetched = 0;
    try {
      const { events } = await cal.listEvents(timeMinISO, timeMaxISO, null, 250);
      for (const ev of events) {
        if (!ev.startAt) continue;
        if (await repo.eventExists(userId, ev.eventId)) continue;
        const row: CalendarEventRow = {
          eventId: ev.eventId,
          seriesId: ev.seriesId,
          userId,
          title: ev.title,
          description: ev.description,
          location: ev.location,
          organizer: ev.organizer,
          attendees: ev.attendees,
          startAt: ev.startAt,
          endAt: ev.endAt,
          isAllDay: ev.isAllDay,
          isRecurring: ev.isRecurring,
          status: ev.status,
          responseStatus: ev.responseStatus,
          isNoise: eventHasNoiseSignal(ev, ownerEmail),
          ingestedAt: new Date().toISOString(),
        };
        await repo.upsertEvent(row);
        fetched++;
      }
    } catch (e) {
      const msg = String(e);
      if (/403|insufficient|scope|Forbidden/i.test(msg)) {
        return { message: 'Google denied calendar access — your connection predates calendar permission. Reconnect with connect_email and approve calendar access.' };
      }
      return { message: `Calendar sync hit an error: ${msg.slice(0, 160)}` };
    }

    return {
      message: `Synced ${fetched} new calendar event(s) (${past}d back, ${future}d ahead). Ask "what's happening across my projects?" for a combined mail + meetings briefing.`,
      fetched,
    };
  }
}

export const calendarSkill = new LuaSkill({
  name: 'calendar-assistant',
  description: "Pull a user's Google Calendar and map their meetings into the same projects as their mail.",
  context: `Use sync_my_calendar to pull the user's recent + upcoming meetings after they've connected Google (connect_email grants both Gmail and Calendar). The combined per-project briefing is produced by get_my_update, which now includes meetings. Never invent meeting details; only report what the tools return.`,
  tools: [new SyncMyCalendarTool()],
});

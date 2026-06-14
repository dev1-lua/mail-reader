import { env } from 'lua-cli';
import { MAIL } from '../mail/config';

// Central config for the calendar slice. Mirrors MAIL: secrets come from env, and the
// Google OAuth client (id/secret) + owner ids are shared with the mail slice — calendar
// rides the SAME per-user Google token (one consent, both gmail + calendar scopes).
// Window/budget kept SMALL for the first real run.
export const CAL = {
  ownerUserId: MAIL.ownerUserId,
  ownerEmail: MAIL.ownerEmail,
  enabled: env('NERVE_CALENDAR_SYNC_ENABLED') === 'true',
  floorDays: Number(env('CALENDAR_SYNC_FLOOR_DAYS') || 14), // how far back to pull
  futureDays: Number(env('CALENDAR_SYNC_FUTURE_DAYS') || 30), // how far ahead to pull
  maxPerRun: Number(env('CALENDAR_MAX_PER_RUN') || 50),
  maxLlmPerRun: Number(env('CALENDAR_MAX_LLM_PER_RUN') || 25),
  model: env('CALENDAR_CATEGORIZE_MODEL') || MAIL.model,
  // Reuse the mail slice's Google OAuth client + owner refresh token (same token after
  // re-consent with the broadened scope). Per-user connects use gmail_connections.
  google: MAIL.google,
};

export const COLLECTIONS = {
  events: 'calendar_events',
  series: 'meeting_series',
  state: 'calendar_sync_state',
} as const;

// Re-export the single shared project list so mail + calendar route into the SAME projects.
export { PROJECTS, type ProjectDef } from '../mail/config';

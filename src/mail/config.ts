import { env } from 'lua-cli';

// Central config for the mail slice. Secrets come from env (local .env for `lua test`,
// `lua env sandbox` for the cloud job). Window/budget kept SMALL for the first real run.
export const MAIL = {
  ownerUserId: env('GMAIL_OWNER_ID') || env('BRAIN_BRIDGE_OWNER_USER_ID') || 'owner',
  ownerEmail: (env('GMAIL_OWNER_EMAIL') || 'devashish@gostylist.in').toLowerCase(),
  enabled: env('NERVE_EMAIL_SYNC_ENABLED') === 'true',
  floorDays: Number(env('EMAIL_SYNC_FLOOR_DAYS') || 14), // raise to 90 once the small run works
  maxPerRun: Number(env('EMAIL_SYNC_MAX_PER_RUN') || 40),
  maxLlmPerRun: Number(env('EMAIL_MAX_LLM_PER_RUN') || 25),
  model: env('MAIL_CATEGORIZE_MODEL') || 'anthropic/claude-opus-4-6',
  google: {
    clientId: env('GOOGLE_OAUTH_CLIENT_ID') || '',
    clientSecret: env('GOOGLE_OAUTH_CLIENT_SECRET') || '',
    refreshToken: env('GMAIL_REFRESH_TOKEN') || '',
  },
};

export const COLLECTIONS = {
  messages: 'email_messages',
  threads: 'email_threads',
  state: 'email_sync_state',
} as const;

// Seed project list for the first test. Fill `members` with the real email addresses
// (Conor/Sue/Aisling for Highfield, etc.) for strong participant matching; until then
// the LLM categorizes from thread content. A real deployment reads a `projects` collection.
export interface ProjectDef {
  id: string;
  name: string;
  members: string[];
  keywords: string[];
}

export const PROJECTS: ProjectDef[] = [
  { id: 'will', name: 'Will', members: [], keywords: ['will'] },
  { id: 'highfield', name: 'Highfield', members: [], keywords: ['highfield'] },
  { id: 'noblestride', name: 'Noblestride', members: [], keywords: ['noblestride'] },
];

// Sets the sandbox env vars the email-sync job needs, reading values from .env so
// secrets never get typed into the chat. Run it yourself after minting the refresh token:
//   ! node scripts/push-sandbox-env.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const env = {};
for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}

const toSet = {
  GOOGLE_OAUTH_CLIENT_ID: env.GOOGLE_OAUTH_CLIENT_ID,
  GOOGLE_OAUTH_CLIENT_SECRET: env.GOOGLE_OAUTH_CLIENT_SECRET,
  GMAIL_REDIRECT_URI: env.GMAIL_REDIRECT_URI, // the Cloudflare Worker URL
  GMAIL_REFRESH_TOKEN: env.GMAIL_REFRESH_TOKEN, // shared Google token (gmail + calendar)
  NERVE_EMAIL_SYNC_ENABLED: 'true',
  GMAIL_OWNER_EMAIL: env.GMAIL_OWNER_EMAIL || 'devashish@gostylist.in',
  EMAIL_SYNC_FLOOR_DAYS: env.EMAIL_SYNC_FLOOR_DAYS || '14',
  EMAIL_SYNC_MAX_PER_RUN: env.EMAIL_SYNC_MAX_PER_RUN || '40',
  // calendar sync (rides the same GMAIL_REFRESH_TOKEN)
  NERVE_CALENDAR_SYNC_ENABLED: 'true',
  CALENDAR_SYNC_FLOOR_DAYS: env.CALENDAR_SYNC_FLOOR_DAYS || '14',
  CALENDAR_SYNC_FUTURE_DAYS: env.CALENDAR_SYNC_FUTURE_DAYS || '30',
  CALENDAR_MAX_PER_RUN: env.CALENDAR_MAX_PER_RUN || '50',
  CALENDAR_MAX_LLM_PER_RUN: env.CALENDAR_MAX_LLM_PER_RUN || '25',
};

// Deployed webhooks/jobs/agent run in PRODUCTION env; lua test/sandbox chat use SANDBOX. Set both.
for (const targetEnv of ['sandbox', 'production']) {
  for (const [k, v] of Object.entries(toSet)) {
    if (!v) {
      console.log(`skip   ${targetEnv}/${k} (not found in .env)`);
      continue;
    }
    try {
      // execFileSync (not a shell) => value isn't interpolated/echoed; stdout suppressed so secrets don't print
      execFileSync('lua', ['env', targetEnv, '-k', k, '-v', v], { stdio: ['ignore', 'ignore', 'inherit'] });
      console.log(`set    ${targetEnv}/${k}`);
    } catch {
      console.error(`FAILED ${targetEnv}/${k}`);
    }
  }
}
console.log('\nDone. Tell Claude "sandbox env is set" and I will push + trigger the job.');

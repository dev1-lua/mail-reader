import { env } from 'lua-cli';
import { MAIL } from './config';

// Per-user Google OAuth (authorization-code flow). Redirect target is our webhook,
// whose public URL is stored in GMAIL_REDIRECT_URI. One consent grants BOTH Gmail and
// Calendar (read-only) so a single per-user token drives mail + calendar sync.
const SCOPE = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.readonly',
].join(' ');
const redirectUri = () => env('GMAIL_REDIRECT_URI') || '';

export function buildConsentUrl(userId: string): string {
  return (
    'https://accounts.google.com/o/oauth2/v2/auth?' +
    new URLSearchParams({
      client_id: MAIL.google.clientId,
      redirect_uri: redirectUri(),
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state: userId,
    }).toString()
  );
}

export async function exchangeCode(code: string): Promise<{ access_token: string; refresh_token: string }> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: MAIL.google.clientId,
      client_secret: MAIL.google.clientSecret,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`OAuth token exchange ${res.status}: ${await res.text()}`);
  return res.json() as Promise<{ access_token: string; refresh_token: string }>;
}

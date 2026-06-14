import { MAIL } from './config';
import type { ParsedMessage } from './types';

// Minimal Gmail REST client. Per-user: takes the caller's refresh token (multi-user),
// reusing the single OAuth client (id/secret) for token refresh.

async function getAccessToken(refreshToken: string): Promise<string> {
  const { clientId, clientSecret } = MAIL.google;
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
  if (!res.ok) throw new Error(`Gmail token refresh failed ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { access_token: string };
  return j.access_token;
}

async function gapi(token: string, path: string): Promise<any> {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Gmail ${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

export interface GmailClient {
  listIds(afterEpochSec: number, pageToken: string | null, max: number): Promise<{ ids: string[]; nextPageToken: string | null }>;
  getMessage(id: string): Promise<ParsedMessage>;
  getProfileEmail(): Promise<string>;
}

export async function makeGmailClient(refreshToken: string): Promise<GmailClient> {
  const token = await getAccessToken(refreshToken);
  return {
    async listIds(afterEpochSec, pageToken, max) {
      const params = new URLSearchParams({ maxResults: String(max), q: `after:${afterEpochSec}` });
      if (pageToken) params.set('pageToken', pageToken);
      const j = await gapi(token, `messages?${params}`);
      return { ids: (j.messages || []).map((m: any) => m.id), nextPageToken: j.nextPageToken || null };
    },
    async getMessage(id) {
      const m = await gapi(token, `messages/${id}?format=full`);
      const headers: Array<{ name: string; value: string }> = m.payload?.headers || [];
      const h = (n: string) => headers.find((x) => x.name.toLowerCase() === n.toLowerCase())?.value || '';
      const labels: string[] = m.labelIds || [];
      return {
        messageId: m.id,
        threadId: m.threadId,
        from: extractEmail(h('From')),
        to: extractEmails(h('To')),
        cc: extractEmails(h('Cc')),
        subject: h('Subject'),
        bodyText: extractText(m.payload).slice(0, 8000),
        snippet: m.snippet || '',
        labels,
        listUnsubscribe: !!h('List-Unsubscribe'),
        receivedAt: new Date(Number(m.internalDate || Date.now())).toISOString(),
        direction: labels.includes('SENT') ? 'outbound' : 'inbound',
      };
    },
    async getProfileEmail() {
      const p = await gapi(token, 'profile');
      return (p.emailAddress || '').toLowerCase();
    },
  };
}

function b64url(data: string): string {
  try {
    return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function extractText(payload: any): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) return b64url(payload.body.data);
  if (payload.parts) {
    const plain = payload.parts.find((p: any) => p.mimeType === 'text/plain' && p.body?.data);
    if (plain) return b64url(plain.body.data);
    for (const p of payload.parts) {
      const nested = extractText(p);
      if (nested) return nested;
    }
    const html = payload.parts.find((p: any) => p.mimeType === 'text/html' && p.body?.data);
    if (html) return b64url(html.body.data).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return b64url(payload.body.data).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function extractEmail(header: string): string {
  const m = header.match(/<([^>]+)>/);
  return (m ? m[1] : header).trim().toLowerCase();
}

function extractEmails(header: string): string[] {
  if (!header) return [];
  return header.split(',').map((s) => extractEmail(s)).filter(Boolean);
}

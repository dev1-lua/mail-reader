import { Data } from 'lua-cli';

// Per-user Gmail connection store: refresh token keyed by the Lua userId.
const COLL = 'gmail_connections';

export interface GmailConnection {
  userId: string;
  refreshToken: string;
  email: string | null;
  connectedAt: string;
}

export async function getConnection(userId: string): Promise<GmailConnection | null> {
  const res: any = await Data.get(COLL, { userId }, 1, 1);
  const arr = res?.data || [];
  return arr.length ? (arr[0].data as GmailConnection) : null;
}

export async function saveConnection(userId: string, refreshToken: string, email: string): Promise<void> {
  const res: any = await Data.get(COLL, { userId }, 1, 1);
  const arr = res?.data || [];
  const row: GmailConnection = { userId, refreshToken, email: email || null, connectedAt: new Date().toISOString() };
  if (arr.length) await Data.update(COLL, arr[0].id, row);
  else await Data.create(COLL, row);
}

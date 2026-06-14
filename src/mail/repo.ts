import { Data } from 'lua-cli';
import { COLLECTIONS } from './config';
import type { EmailMessageRow, EmailThreadRow, EmailSyncStateRow, ParsedMessage } from './types';

async function findOne(coll: string, filter: Record<string, any>): Promise<{ id: string; data: any } | null> {
  const res: any = await Data.get(coll, filter, 1, 1);
  const arr = res?.data || [];
  return arr.length ? { id: arr[0].id, data: arr[0].data } : null;
}

export async function messageExists(userId: string, messageId: string): Promise<boolean> {
  return (await findOne(COLLECTIONS.messages, { userId, messageId })) !== null;
}

export async function upsertMessage(row: EmailMessageRow): Promise<void> {
  const existing = await findOne(COLLECTIONS.messages, { userId: row.userId, messageId: row.messageId });
  const searchText = `${row.subject} ${row.bodyText}`.slice(0, 1000);
  if (existing) await Data.update(COLLECTIONS.messages, existing.id, row, searchText);
  else await Data.create(COLLECTIONS.messages, row, searchText);
}

export async function getThreadMessages(userId: string, threadId: string): Promise<ParsedMessage[]> {
  const res: any = await Data.get(COLLECTIONS.messages, { userId, threadId }, 1, 100);
  const rows: EmailMessageRow[] = (res?.data || [])
    .map((e: any) => e.data as EmailMessageRow)
    .filter((r: EmailMessageRow) => r.userId === userId); // explicit guard, never a visibility filter
  return rows.map((r) => ({
    messageId: r.messageId,
    threadId: r.threadId,
    from: r.from,
    to: r.to,
    cc: r.cc,
    subject: r.subject,
    bodyText: r.bodyText,
    snippet: r.snippet,
    labels: r.labels,
    listUnsubscribe: r.listUnsubscribe,
    receivedAt: r.receivedAt,
    direction: r.direction,
  }));
}

export async function getUserMessages(userId: string, limit = 200): Promise<ParsedMessage[]> {
  const res: any = await Data.get(COLLECTIONS.messages, { userId }, 1, limit);
  const rows: EmailMessageRow[] = (res?.data || [])
    .map((e: any) => e.data as EmailMessageRow)
    .filter((r: EmailMessageRow) => r.userId === userId);
  return rows.map((r) => ({
    messageId: r.messageId,
    threadId: r.threadId,
    from: r.from,
    to: r.to,
    cc: r.cc,
    subject: r.subject,
    bodyText: r.bodyText,
    snippet: r.snippet,
    labels: r.labels,
    listUnsubscribe: r.listUnsubscribe,
    receivedAt: r.receivedAt,
    direction: r.direction,
  }));
}

export async function upsertThread(row: EmailThreadRow): Promise<void> {
  const existing = await findOne(COLLECTIONS.threads, { userId: row.userId, threadId: row.threadId });
  const searchText = `${row.subject} ${row.participants.join(' ')}`.slice(0, 1000);
  if (existing) await Data.update(COLLECTIONS.threads, existing.id, row, searchText);
  else await Data.create(COLLECTIONS.threads, row, searchText);
}

export async function getState(userId: string): Promise<EmailSyncStateRow | null> {
  const e = await findOne(COLLECTIONS.state, { userId });
  return e ? (e.data as EmailSyncStateRow) : null;
}

export async function saveState(state: EmailSyncStateRow): Promise<void> {
  const e = await findOne(COLLECTIONS.state, { userId: state.userId });
  if (e) await Data.update(COLLECTIONS.state, e.id, state);
  else await Data.create(COLLECTIONS.state, state);
}

export async function listThreads(userId: string, limit = 50): Promise<EmailThreadRow[]> {
  const res: any = await Data.get(COLLECTIONS.threads, { userId }, 1, limit);
  return (res?.data || [])
    .map((e: any) => e.data as EmailThreadRow)
    .filter((r: EmailThreadRow) => r.userId === userId);
}

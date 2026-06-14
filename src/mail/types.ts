// Row shapes (stored under DataEntry.data) + intermediate types.

export interface EmailMessageRow {
  messageId: string;
  threadId: string;
  userId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  bodyText: string;
  snippet: string;
  labels: string[];
  listUnsubscribe: boolean;
  isNoise: boolean;
  receivedAt: string;
  direction: 'inbound' | 'outbound';
  ingestedAt: string;
}

export interface EmailThreadRow {
  threadId: string;
  userId: string;
  subject: string;
  participants: string[];
  messageCount: number;
  firstAt: string;
  lastAt: string;
  isNoise: boolean;
  projectId: string | null;
  band: 'auto' | 'likely' | 'unsure' | null;
  confidence: number | null;
  reasoning: string | null;
  sourceRefs: string[] | null;
  candidates: Array<{ projectId: string; confidence: number }> | null;
  categorizedAt: string | null;
  classifierVersion: string;
}

export interface EmailSyncStateRow {
  userId: string;
  pageToken: string | null;
  backfillComplete: boolean;
  floorEpochSec: number;
  lastRunAt: string | null;
  totalIngested: number;
}

// Normalized Gmail message returned by the client.
export interface ParsedMessage {
  messageId: string;
  threadId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  bodyText: string;
  snippet: string;
  labels: string[];
  listUnsubscribe: boolean;
  receivedAt: string;
  direction: 'inbound' | 'outbound';
}

export interface Verdict {
  isNoise: boolean;
  projectId: string | null;
  band: 'auto' | 'likely' | 'unsure' | null;
  confidence: number | null;
  reasoning: string;
  sourceRefs: string[];
  candidates: Array<{ projectId: string; confidence: number }>;
}

export const CLASSIFIER_VERSION = 'mail-agent-v1';

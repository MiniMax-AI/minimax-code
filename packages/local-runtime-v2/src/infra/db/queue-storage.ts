import { inArray } from 'drizzle-orm';

import { queueItems } from './schema/queue.js';

type QueueStatus = 'queued' | 'claimed';

export type QueueIsolationPrefix = 'qq-queue/' | 'channel-queue/';

// Older runtimes select a Session by its exact id and recover only the original
// queue statuses. Keep their queries from discovering or executing rows from
// newer channel sources:
// - `qq-queue/`: isolates QQ rows from pre-QQ runtimes while staying readable by
//   QQ-capable runtimes.
// - `channel-queue/`: isolates newer multi-IM channel rows (wecom, dingtalk,
//   slack, discord) from both pre-QQ and QQ-only runtimes.
export const LEGACY_QQ_QUEUE_PREFIX: QueueIsolationPrefix = 'qq-queue/';
export const CHANNEL_QUEUE_PREFIX: QueueIsolationPrefix = 'channel-queue/';
const QUEUE_ISOLATION_PREFIXES: readonly QueueIsolationPrefix[] = [
  LEGACY_QQ_QUEUE_PREFIX,
  CHANNEL_QUEUE_PREFIX,
];

function resolveIsolationPrefix(
  prefix?: QueueIsolationPrefix | boolean,
): QueueIsolationPrefix | undefined {
  if (prefix === true) return LEGACY_QQ_QUEUE_PREFIX;
  if (!prefix) return undefined;
  return prefix;
}

export function queueStorageSessionId(
  sessionId: string,
  prefix?: QueueIsolationPrefix | boolean,
): string {
  const resolved = resolveIsolationPrefix(prefix);
  return resolved ? `${resolved}${sessionId}` : sessionId;
}

export function queueSessionIdFromStorage(sessionId: string): string {
  for (const prefix of QUEUE_ISOLATION_PREFIXES) {
    if (sessionId.startsWith(prefix)) return sessionId.slice(prefix.length);
  }
  return sessionId;
}

export function queueStorageStatus(
  status: QueueStatus,
  prefix?: QueueIsolationPrefix | boolean,
): string {
  const resolved = resolveIsolationPrefix(prefix);
  return resolved ? `${resolved}${status}` : status;
}

export function queueSessionFilter(sessionId: string) {
  return inArray(queueItems.sessionId, [
    sessionId,
    ...QUEUE_ISOLATION_PREFIXES.map((prefix) => `${prefix}${sessionId}`),
  ]);
}

export function queueStatusFilter(...statuses: QueueStatus[]) {
  return inArray(
    queueItems.status,
    statuses.flatMap((status) => [
      status,
      ...QUEUE_ISOLATION_PREFIXES.map((prefix) => `${prefix}${status}`),
    ]),
  );
}

import { createHash } from 'node:crypto';

import type { messageRows } from '../../../../infra/db/schema/messages.js';
import { MessageDataCorruptionError } from './contract.js';
import type {
  DisplayMessageRecord,
  MessageSourceRecord,
  NormalizedDisplayMessage,
  UserMessageCommitInput,
} from './contract.js';
import { sanitizeDisplayMessageRecord } from '../display-binary-sanitizer.js';

export type MessageStorageRow = typeof messageRows.$inferSelect;

export function normalizedFromRow(row: MessageStorageRow): NormalizedDisplayMessage {
  return {
    msgId: row.messageId,
    role: row.role,
    turnId: row.turnId,
    source: row.source,
    sourceContextJson: row.sourceContextJson,
    createdAtMs: row.createdAtMs,
    dataJson: row.dataJson,
  };
}

export function normalizeDisplayMessage(
  message: DisplayMessageRecord,
  input: {
    readonly turnId?: string;
    readonly source?: string;
    readonly sourceContext?: Record<string, unknown>;
    readonly generatedIdDiscriminator?: string;
    readonly nowMs: () => number;
  },
): NormalizedDisplayMessage {
  const explicitTime = parseTime(message.timestamp ?? message.created_at);
  const createdAtMs = explicitTime ?? Math.floor(input.nowMs());
  const msgId = resolveMessageId(message, explicitTime, input.generatedIdDiscriminator);
  const turnId = resolveTurnId(message, input.turnId);
  const messageHasProvenance = message.source !== undefined || message.sourceContext !== undefined;
  const source = messageHasProvenance ? message.source : input.source;
  const sourceContext = messageHasProvenance ? message.sourceContext : input.sourceContext;
  const data = normalizedData(message, { msgId, createdAtMs, turnId, source, sourceContext });
  return {
    msgId,
    role: typeof data.role === 'string' ? data.role : null,
    turnId: turnId ?? null,
    source: source ?? null,
    sourceContextJson: sourceContext ? JSON.stringify(sourceContext) : null,
    createdAtMs,
    dataJson: JSON.stringify(data),
  };
}

function normalizedData(
  message: DisplayMessageRecord,
  values: {
    readonly msgId: string;
    readonly createdAtMs: number;
    readonly turnId?: string;
    readonly source?: string;
    readonly sourceContext?: Record<string, unknown>;
  },
): DisplayMessageRecord {
  const displayMessage = sanitizeDisplayMessageRecord(message);
  return {
    ...displayMessage,
    msg_id: values.msgId,
    ...(displayMessage.timestamp === undefined && displayMessage.created_at === undefined
      ? { timestamp: values.createdAtMs }
      : {}),
    ...(values.turnId ? { turnId: values.turnId } : {}),
    ...(values.source ? { source: values.source } : {}),
    ...(values.sourceContext ? { sourceContext: values.sourceContext } : {}),
  };
}

function resolveMessageId(
  message: DisplayMessageRecord,
  explicitTime: number | undefined,
  discriminator: string | undefined,
): string {
  return typeof message.msg_id === 'string' && message.msg_id
    ? message.msg_id
    : generatedMessageId(message, explicitTime, discriminator);
}
function resolveTurnId(
  message: DisplayMessageRecord,
  input: string | undefined,
): string | undefined {
  return input ?? message.turnId ?? message.meta?.turnId;
}
export function decodeDisplayMessage(row: MessageStorageRow): DisplayMessageRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.dataJson);
  } catch {
    throw new MessageDataCorruptionError(row.sessionId, row.messageId);
  }
  if (!isObject(parsed) || parsed.msg_id !== row.messageId) {
    throw new MessageDataCorruptionError(row.sessionId, row.messageId);
  }
  const sourceContext = parseSourceContext(row.sourceContextJson, row);
  const result = { ...parsed };
  delete result.source;
  delete result.sourceContext;
  return sanitizeDisplayMessageRecord({
    ...result,
    ...(row.source ? { source: row.source } : {}),
    ...(sourceContext ? { sourceContext } : {}),
  });
}

export function decodeMessageSource(row: MessageStorageRow): MessageSourceRecord | undefined {
  const sourceContext = parseSourceContext(row.sourceContextJson, row);
  if (!row.source && !sourceContext) return undefined;
  return {
    ...(row.source ? { source: row.source } : {}),
    ...(sourceContext ? { sourceContext } : {}),
  };
}

function parseSourceContext(
  raw: string | null,
  row: Pick<MessageStorageRow, 'sessionId' | 'messageId'>,
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) return parsed;
  } catch {
    // Fail closed below.
  }
  throw new MessageDataCorruptionError(row.sessionId, row.messageId);
}

function generatedMessageId(
  message: DisplayMessageRecord,
  explicitTime: number | undefined,
  discriminator: string | undefined,
): string {
  const suffix = createHash('sha256')
    .update(JSON.stringify({ message, discriminator }))
    .digest('base64url')
    .slice(0, 20);
  return `msg-${explicitTime ?? 'untimed'}-${suffix}`;
}
function parseTime(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? Math.floor(parsed) : undefined;
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function unconsumedSteeringTransfer(
  stored: NormalizedDisplayMessage,
  intended: NormalizedDisplayMessage,
  input: Pick<UserMessageCommitInput, 'unconsumedFromTurnIds' | 'unstartedFromTurnIds'>,
): NormalizedDisplayMessage | undefined {
  if (stored.role !== 'user') return undefined;
  if (!canTransferUnconsumedDisplay(stored, input)) return undefined;
  const oldData = parseJsonRecord(stored.dataJson);
  const newData = parseJsonRecord(intended.dataJson);
  const samePayload = { ...newData };
  for (const field of ['kind', 'query_key', 'turnId']) {
    if (Object.hasOwn(oldData, field)) samePayload[field] = oldData[field];
    else delete samePayload[field];
  }
  if (
    !sameUserMessageCommit(stored, {
      ...intended,
      turnId: stored.turnId,
      dataJson: JSON.stringify(samePayload),
    })
  ) {
    return undefined;
  }
  return {
    ...intended,
    createdAtMs: stored.createdAtMs,
    dataJson: JSON.stringify({
      ...newData,
      timestamp: oldData.timestamp,
      ...(oldData.created_at !== undefined ? { created_at: oldData.created_at } : {}),
    }),
  };
}

/**
 * The requeue names the Turns that never consumed this message, so their row
 * may move to the Turn that finally runs it. How the row was displayed does not
 * matter: a teardown that could not finish leaves a peer message's row in its
 * own display kind, not `steered_user`, and refusing it would conflict forever.
 */
function canTransferUnconsumedDisplay(
  stored: NormalizedDisplayMessage,
  input: Pick<UserMessageCommitInput, 'unconsumedFromTurnIds' | 'unstartedFromTurnIds'>,
): boolean {
  const turnId = stored.turnId ?? '';
  return (
    input.unstartedFromTurnIds?.includes(turnId) === true ||
    input.unconsumedFromTurnIds?.includes(turnId) === true
  );
}

/** @internal */
export function sameUserMessageCommit(
  stored: NormalizedDisplayMessage,
  intended: NormalizedDisplayMessage,
): boolean {
  return JSON.stringify(commitIdentity(stored)) === JSON.stringify(commitIdentity(intended));
}

function commitIdentity(message: NormalizedDisplayMessage): unknown {
  const data = parseJsonRecord(message.dataJson);
  delete data.timestamp;
  delete data.created_at;
  return canonicalJsonValue({
    role: message.role,
    turnId: message.turnId,
    source: message.source,
    sourceContext: message.sourceContextJson ? parseJsonRecord(message.sourceContextJson) : null,
    data,
  });
}

function parseJsonRecord(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Committed user Message JSON must be an object');
  }
  return { ...(parsed as Record<string, unknown>) };
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Readonly<Record<string, unknown>>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
  );
}

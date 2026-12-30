import { createHash } from 'node:crypto';

export type UserMessageId = `msg-user-v1-${string}`;

const USER_MESSAGE_ID_PREFIX = 'msg-user-v1-';
const USER_MESSAGE_ID_RE = /^msg-user-v1-[A-Za-z0-9_-]+$/;

export function createUserMessageId(input: {
  readonly sessionId: string;
  readonly messageKey: string;
}): UserMessageId {
  if (!input.sessionId) throw new Error('sessionId is required');
  if (!input.messageKey) throw new Error('messageKey is required');
  const digest = createHash('sha256')
    .update(input.sessionId)
    .update('\0')
    .update(input.messageKey)
    .digest('base64url');
  return `${USER_MESSAGE_ID_PREFIX}${digest}` as UserMessageId;
}

export function queueUserMessageId(
  sessionId: string,
  item: { itemId: string; userMessageId?: UserMessageId },
) {
  return (
    item.userMessageId ?? createUserMessageId({ sessionId, messageKey: `queue:${item.itemId}` })
  );
}

export function parseUserMessageId(value: unknown): UserMessageId | undefined {
  return typeof value === 'string' && USER_MESSAGE_ID_RE.test(value)
    ? (value as UserMessageId)
    : undefined;
}

export function isUserMessageId(value: unknown): value is UserMessageId {
  return parseUserMessageId(value) !== undefined;
}

export function isSpecialDisplayMessageRow(message: {
  readonly kind?: unknown;
  readonly displayKind?: unknown;
  readonly delivered_as?: unknown;
}): boolean {
  return (
    (typeof message.kind === 'string' && message.kind.length > 0) ||
    (typeof message.displayKind === 'string' && message.displayKind.length > 0) ||
    message.delivered_as !== undefined
  );
}

export function isSettledCompactionDisplayRow(message: {
  readonly kind?: unknown;
  readonly delivered_as?: unknown;
  readonly source?: unknown;
}): boolean {
  return (
    message.kind === 'compaction' &&
    message.delivered_as === undefined &&
    message.source !== 'optimistic' &&
    message.source !== 'streaming' &&
    message.source !== 'error'
  );
}

export function isInvalidForkAssistantDisplayRow(message: {
  readonly source?: unknown;
  readonly finish_reason?: unknown;
  readonly finishReason?: unknown;
  readonly preparation_error?: unknown;
}): boolean {
  return (
    message.source === 'optimistic' ||
    message.source === 'error' ||
    message.source === 'turn-preparation' ||
    message.finish_reason === 'error' ||
    message.finishReason === 'error' ||
    (typeof message.preparation_error === 'object' && message.preparation_error !== null)
  );
}

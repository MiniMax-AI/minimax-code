import {
  CHANNEL_QUEUE_PREFIX,
  LEGACY_QQ_QUEUE_PREFIX,
  queueSessionIdFromStorage,
  queueStorageSessionId,
  queueStorageStatus,
  type QueueIsolationPrefix,
} from '../../../../infra/db/queue-storage.js';
import type { queueItems } from '../../../../infra/db/schema/queue.js';
import { logger } from '../../../../infra/logging/logger.js';
import { isInputSafetyDecision } from '../../../content-safety/index.js';
import { QueueDataCorruptionError } from './contract.js';
import { isUserMessageId } from '../../shared/user-message-id.js';
import type {
  QueueChannelContext,
  QueueItem,
  QueueImmediateSendBatch,
  QueueMessageAttachment,
  QueueMessageInput,
  QueueMessageSource,
  QueueModelOverride,
} from './contract.js';

import { queueRoutingFingerprint } from '../routing.js';

export type QueueStorageRow = typeof queueItems.$inferSelect;

export interface SafeQueueDecodeOptions {
  readonly log?: boolean;
}

// Accept queue rows from development builds that represented QQ as Telegram.
const LEGACY_QQ_SOURCE = 'channel:telegram';

const CHANNEL_QUEUE_ISOLATED_SOURCES = new Set<QueueMessageSource>([
  'channel:wecom',
  'channel:dingtalk',
  'channel:slack',
  'channel:discord',
]);

const CHANNEL_QUEUE_ISOLATED_PLATFORMS = new Set<string>([
  'wecom',
  'dingtalk',
  'slack',
  'discord',
]);

interface StoredQueueSource {
  source: QueueMessageSource;
  queuedViaQQ?: true;
}

export function encodeQueueRow(item: QueueItem): Omit<QueueStorageRow, 'id'> {
  const prefix = queueItemIsolationPrefix(item);
  return {
    sessionId: queueStorageSessionId(item.sessionId, prefix),
    itemId: item.itemId,
    status: queueStorageStatus(item.status, prefix),
    createdAtMs: item.createdAt,
    dataJson: JSON.stringify(item),
    source: item.source,
    clientRequestId: item.clientRequestId ?? null,
    dedupeKey: item.dedupeKey ?? null,
    expiresAtMs: item.expiresAt ?? null,
    claimId: item.claimId ?? null,
    claimLeaseExpiresAtMs: item.claimLeaseExpiresAt ?? null,
    routingFingerprint: queueRoutingFingerprint(item),
  };
}

function queueItemIsolationPrefix(item: QueueItem): QueueIsolationPrefix | undefined {
  if (queueItemContainsMultiImChannel(item)) return CHANNEL_QUEUE_PREFIX;
  if (queueItemContainsQQ(item)) return LEGACY_QQ_QUEUE_PREFIX;
  return undefined;
}

function queueItemContainsMultiImChannel(item: QueueItem): boolean {
  return (
    CHANNEL_QUEUE_ISOLATED_SOURCES.has(item.source) ||
    hasIsolatedChannelContext(item.message.channelContext) ||
    hasIsolatedChannelContext(item.channelContext) ||
    (item.immediateSendBatch?.members.some(
      ({ message, provenance }) =>
        CHANNEL_QUEUE_ISOLATED_SOURCES.has(provenance.source) ||
        hasIsolatedChannelContext(message.channelContext) ||
        hasIsolatedChannelContext(provenance.sourceContext),
    ) ??
      false)
  );
}

function hasIsolatedChannelContext(value: unknown): boolean {
  if (!record(value)) return false;
  if (typeof value.platform === 'string' && CHANNEL_QUEUE_ISOLATED_PLATFORMS.has(value.platform)) {
    return true;
  }
  return (
    record(value.channelContext) &&
    typeof value.channelContext.platform === 'string' &&
    CHANNEL_QUEUE_ISOLATED_PLATFORMS.has(value.channelContext.platform)
  );
}

function queueItemContainsQQ(item: QueueItem): boolean {
  return (
    item.source === 'channel:qq' ||
    hasQQContext(item.message.channelContext) ||
    hasQQContext(item.channelContext) ||
    (item.immediateSendBatch?.members.some(
      ({ message, provenance }) =>
        provenance.source === 'channel:qq' ||
        hasQQContext(message.channelContext) ||
        hasQQContext(provenance.sourceContext),
    ) ??
      false)
  );
}

function hasQQContext(value: unknown): boolean {
  if (!record(value)) return false;
  if (value.platform === 'qq') return true;
  return record(value.channelContext) && value.channelContext.platform === 'qq';
}

function decodeQQSource<T extends StoredQueueSource>(entry: T): T {
  if (entry.source !== LEGACY_QQ_SOURCE || entry.queuedViaQQ !== true) return entry;
  const restored = { ...entry, source: 'channel:qq' as const };
  delete restored.queuedViaQQ;
  return restored;
}

function restoreLegacyQQSources(item: QueueItem): QueueItem {
  const mapped = decodeQQSource(item);
  const batch = mapped.immediateSendBatch;
  if (!batch) return mapped;
  return {
    ...mapped,
    immediateSendBatch: {
      ...batch,
      members: batch.members.map((member) => ({
        ...member,
        provenance: decodeQQSource(member.provenance),
      })),
    },
  };
}
/** @internal Exported only for focused tests. */
export function decodeQueueRow(row: QueueStorageRow): QueueItem {
  const item = parseQueueItem(row.dataJson);
  if (
    !item ||
    !matchesStoredScope(item, row) ||
    item.itemId !== row.itemId ||
    item.createdAt !== row.createdAtMs
  ) {
    throw new QueueDataCorruptionError(row.sessionId, row.itemId);
  }
  return item;
}

export function decodeQueueRowSafely(
  row: QueueStorageRow,
  options: SafeQueueDecodeOptions = {},
): QueueItem | undefined {
  try {
    return decodeQueueRow(row);
  } catch (error) {
    if (!(error instanceof QueueDataCorruptionError)) throw error;
    if (options.log !== false) {
      const source = resolveRowSourceForLog(row);
      logger.warn(
        {
          sessionId: queueSessionIdFromStorage(row.sessionId),
          storedSessionId: row.sessionId,
          itemId: row.itemId,
          source,
          reason: isUnknownChannelSource(source) ? 'unknown-channel-source' : 'corrupt-queue-row',
          err: error,
        },
        'Skipping unreadable queue row',
      );
    }
    return undefined;
  }
}

export function decodeQueueRowsSafely(
  rows: readonly QueueStorageRow[],
  options: SafeQueueDecodeOptions = {},
): QueueItem[] {
  const items: QueueItem[] = [];
  for (const row of rows) {
    const decoded = decodeQueueRowSafely(row, options);
    if (decoded) items.push(decoded);
  }
  return items;
}

function resolveRowSourceForLog(row: QueueStorageRow): string {
  if (typeof row.source === 'string' && row.source.length > 0) return row.source;
  try {
    const parsed: unknown = JSON.parse(row.dataJson);
    if (record(parsed) && typeof parsed.source === 'string' && parsed.source.length > 0) {
      return parsed.source;
    }
  } catch {
    // Malformed JSON: fall back to 'unknown'.
  }
  return 'unknown';
}

function isUnknownChannelSource(source: string): boolean {
  return source.startsWith('channel:') && !isQueueMessageSource(source);
}

function matchesStoredScope(item: QueueItem, row: QueueStorageRow): boolean {
  if (item.sessionId === row.sessionId && item.status === row.status) return true;
  const prefix = queueItemIsolationPrefix(item);
  if (!prefix) return false;
  if (
    queueStorageSessionId(item.sessionId, prefix) === row.sessionId &&
    queueStorageStatus(item.status, prefix) === row.status
  ) {
    return true;
  }
  return (
    queueItemContainsQQ(item) &&
    queueStorageSessionId(item.sessionId, LEGACY_QQ_QUEUE_PREFIX) === row.sessionId &&
    queueStorageStatus(item.status, LEGACY_QQ_QUEUE_PREFIX) === row.status
  );
}

function parseQueueItem(raw: string): QueueItem | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isQueueItem(value) ? restoreLegacyQQSources(withoutRetiredFields(value)) : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Rows written before PTC followed the Session mode alone may carry the retired
 * `ptcEligible` ingress marker. Nothing reads it any more, so it is dropped
 * whatever its value instead of failing the row.
 */
function withoutRetiredFields(item: QueueItem): QueueItem {
  if (!Object.hasOwn(item, 'ptcEligible')) return item;
  const { ptcEligible, ...rest } = item as QueueItem & { readonly ptcEligible?: unknown };
  void ptcEligible;
  return rest;
}
export function isQueueItem(value: unknown): value is QueueItem {
  if (!hasBase(value)) return false;
  if (value.status === 'queued') return claimFieldsAbsent(value);
  return (
    value.status === 'claimed' &&
    nonEmpty(value.claimId) &&
    finite(value.claimedAt) &&
    optionalString(value.claimOwnerId) &&
    optionalFinite(value.claimLeaseExpiresAt)
  );
}
export function isQueueMessageSource(value: unknown): value is QueueMessageSource {
  return SOURCES.has(value as QueueMessageSource);
}
export function isQueueMessageInput(value: unknown): value is QueueMessageInput {
  if (!hasQueueMessageShape(value)) return false;
  return (
    hasValidAttachmentsAndSafety(value) &&
    optionalArray(value.displayAttachments, record) &&
    validMessageOptionals(value) &&
    optionalRecord(value.quotedMessage, isQuoted) &&
    optionalRecord(value.channelContext, isChannelContext)
  );
}
function hasQueueMessageShape(
  value: unknown,
): value is Record<string, unknown> & { content: string; attachments: unknown[] } {
  return record(value) && typeof value.content === 'string' && Array.isArray(value.attachments);
}
function hasValidAttachmentsAndSafety(value: {
  attachments: unknown[];
  inputSafetyDecision?: unknown;
}): boolean {
  return (
    value.attachments.every(isAttachment) &&
    (value.inputSafetyDecision === undefined || isInputSafetyDecision(value.inputSafetyDecision))
  );
}
function hasBase(value: unknown): value is QueueItem & Record<string, unknown> {
  if (!record(value)) return false;
  return hasIdentity(value) && hasOptionalMetadata(value);
}
function hasIdentity(value: Record<string, unknown>) {
  return (
    nonEmpty(value.itemId) &&
    nonEmpty(value.sessionId) &&
    nonEmpty(value.agentName) &&
    isQueueMessageSource(value.source) &&
    (value.status === 'queued' || value.status === 'claimed') &&
    isQueueMessageInput(value.message) &&
    finite(value.createdAt)
  );
}
function hasOptionalMetadata(value: Record<string, unknown>) {
  return (
    [value.requestedTurnId, value.clientRequestId, value.dedupeKey].every(optionalString) &&
    (value.userMessageId === undefined || isUserMessageId(value.userMessageId)) &&
    optionalFinite(value.expiresAt) &&
    optionalRecord(value.channelContext, isChannelContext) &&
    optionalRecord(value.model, isModel) &&
    optionalRecord(value.immediateSendBatch, isQueueImmediateSendBatch) &&
    validDeliveryAttempts(value.deliveryAttempts)
  );
}
export function isQueueImmediateSendBatch(value: unknown): value is QueueImmediateSendBatch {
  if (
    !record(value) ||
    !nonEmpty(value.id) ||
    !Array.isArray(value.members) ||
    value.members.length === 0
  )
    return false;
  const ids = new Set<string>();
  return value.members.every((member) => {
    if (!record(member) || !isUserMessageId(member.userMessageId) || ids.has(member.userMessageId))
      return false;
    ids.add(member.userMessageId);
    return validImmediateSendMember(member);
  });
}

function validImmediateSendMember(member: Record<string, unknown>): boolean {
  return (
    isQueueMessageInput(member.message) &&
    nonEmpty(member.messageKey) &&
    optionalRecord(
      member.queueClaim,
      (claim) => record(claim) && nonEmpty(claim.itemId) && nonEmpty(claim.claimId),
    ) &&
    finite(member.createdAt) &&
    validUnconsumedTurnIds(member.unconsumedFromTurnIds) &&
    validUnconsumedTurnIds(member.unstartedFromTurnIds) &&
    optionalString(member.sourceMessageId) &&
    optionalRecord(member.model, isModel) &&
    validBatchProvenance(member.provenance)
  );
}

function validBatchProvenance(value: unknown): boolean {
  return (
    record(value) &&
    isQueueMessageSource(value.source) &&
    nonEmpty(value.routingFingerprint) &&
    optionalRecord(value.sourceContext, record)
  );
}

function claimFieldsAbsent(value: Record<string, unknown>) {
  return (
    value.claimId === undefined &&
    value.claimedAt === undefined &&
    value.claimOwnerId === undefined &&
    value.claimLeaseExpiresAt === undefined
  );
}
function isAttachment(value: unknown): value is QueueMessageAttachment {
  return (
    record(value) &&
    (value.type === 'file' || value.type === 'image' || value.type === 'folder') &&
    typeof value.filePath === 'string' &&
    typeof value.fileName === 'string' &&
    typeof value.mimeType === 'string' &&
    [value.dataUrl, value.assetId, value.error, value.driveNodeId, value.drivePath].every(
      optionalString,
    ) &&
    optionalSizeBytes(value.sizeBytes)
  );
}
function optionalSizeBytes(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0);
}
function isQuoted(value: unknown) {
  return record(value) && typeof value.text === 'string' && optionalString(value.senderName);
}
function validMessageOptionals(value: Record<string, unknown>) {
  return (
    optionalBoolean(value.hideUserMessage) &&
    (value.genUi === undefined || record(value.genUi)) &&
    optionalBoolean(value.remoteControl) &&
    optionalBoolean(value.unattended) &&
    [value.displayContent, value.queueItemId, value.source, value.clientIntent].every(
      optionalString,
    )
  );
}
function isChannelContext(value: unknown): value is QueueChannelContext {
  return (
    record(value) &&
    ['platform', 'chatType', 'chatId', 'senderId', 'clientName'].every(
      (key) => typeof value[key] === 'string',
    ) &&
    optionalString(value.targetAgentId)
  );
}
function isModel(value: unknown): value is QueueModelOverride {
  return record(value) && validModelIdentity(value) && validModelParameters(value);
}
function validModelIdentity(value: Record<string, unknown>): boolean {
  return (
    optionalString(value.provider_id) &&
    optionalString(value.model_id) &&
    optionalString(value.variant)
  );
}
function validModelParameters(value: Record<string, unknown>): boolean {
  return (
    validModelReasoning(value.reasoning) &&
    isModelContext(value.context_limit) &&
    isModelContext(value.max_output_tokens) &&
    isFrozenModel(value.frozen) &&
    isQueueModelSource(value.modelSource) &&
    isParameterSnapshot(value.parameterSnapshot) &&
    optionalRecord(value.thinking, isModelThinking)
  );
}
function validModelReasoning(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}
function isFrozenModel(value: unknown): boolean {
  return value === undefined || value === true;
}
function isQueueModelSource(value: unknown): boolean {
  return value === undefined || value === 'agent' || value === 'runtime-default';
}
function isModelContext(value: unknown): boolean {
  return (
    value === undefined ||
    (Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 2_147_483_647)
  );
}
function isParameterSnapshot(value: unknown): boolean {
  return (
    value === undefined ||
    (record(value) &&
      ['default', 'selection', 'legacy'].includes(String(value.context)) &&
      ['default', 'selection', 'legacy'].includes(String(value.effort)))
  );
}
function isModelThinking(value: unknown) {
  return record(value) && optionalString(value.effort);
}
const SOURCES = new Set<QueueMessageSource>([
  'api',
  'cron',
  'task',
  'background-task',
  'team',
  'thread-goal',
  'questionnaire',
  'communication',
  'code_review',
  'greeting',
  'channel:wechat',
  'channel:feishu',
  'channel:telegram',
  'channel:qq',
  'channel:wecom',
  'channel:dingtalk',
  'channel:slack',
  'channel:discord',
  'miniapp',
]);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function optionalString(value: unknown) {
  return value === undefined || typeof value === 'string';
}
function optionalBoolean(value: unknown) {
  return value === undefined || typeof value === 'boolean';
}
function optionalFinite(value: unknown) {
  return value === undefined || finite(value);
}
function optionalArray(value: unknown, validate: (candidate: unknown) => boolean) {
  return value === undefined || (Array.isArray(value) && value.every(validate));
}
function optionalRecord(value: unknown, validate: (candidate: unknown) => boolean) {
  return value === undefined || validate(value);
}

function validUnconsumedTurnIds(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length > 0 &&
      value.every(nonEmpty) &&
      new Set(value).size === value.length)
  );
}

function validDeliveryAttempts(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length === 0) return false;
  const claims = new Set<string>();
  const turns = new Set<string>();
  return value.every((attempt) => {
    if (!record(attempt) || !nonEmpty(attempt.claimId) || !nonEmpty(attempt.turnId)) return false;
    if (claims.has(attempt.claimId) || turns.has(attempt.turnId)) return false;
    claims.add(attempt.claimId);
    turns.add(attempt.turnId);
    return true;
  });
}

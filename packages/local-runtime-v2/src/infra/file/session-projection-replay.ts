import type { AgentMessage as PiAgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentMessage } from '@mavis/agent-core/protocol/agent-message';

import type { LocalSessionRecord } from '../conversation/session-record.js';
import type { LocalSessionLedgerEvent, LocalSessionLedgerWatermark } from './session-ledger.js';

export interface ReplayedLocalSessionProjection {
  sessionId: string;
  record?: LocalSessionRecord;
  displayMessages: AgentMessage[];
  piHistory: PiAgentMessage[];
  fileApiUploads?: Record<string, LocalFileApiUploadProjectionEntry>;
  deleted: boolean;
  watermark?: LocalSessionLedgerWatermark;
}

export interface LocalSessionProjectionReplayBase {
  record?: LocalSessionRecord;
  displayMessages?: AgentMessage[];
  piHistory?: PiAgentMessage[];
  fileApiUploads?: Record<string, LocalFileApiUploadProjectionEntry>;
  deleted?: boolean;
  watermark?: LocalSessionLedgerWatermark;
}

export interface LocalFileApiUploadProjectionEntry {
  contentHash: string;
  endpointHash: string;
  callerIdentityHash: string;
  ttlSec: number;
  fileId: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export function replayLocalSessionLedger(
  sessionId: string,
  events: Iterable<LocalSessionLedgerEvent>,
  base: LocalSessionProjectionReplayBase = {},
): ReplayedLocalSessionProjection {
  const projection: ReplayedLocalSessionProjection = {
    sessionId,
    ...(base.record ? { record: base.record } : {}),
    displayMessages: [...(base.displayMessages ?? [])],
    piHistory: [...(base.piHistory ?? [])],
    ...(base.fileApiUploads ? { fileApiUploads: { ...base.fileApiUploads } } : {}),
    deleted: base.deleted ?? false,
    ...(base.watermark ? { watermark: base.watermark } : {}),
  };
  const displayMessageIndexes = new Map<string, number>();
  indexDisplayMessages(projection.displayMessages, displayMessageIndexes);

  for (const event of [...events].sort(compareLedgerEvents)) {
    if (event.sessionId !== sessionId) continue;
    projection.watermark = {
      sessionId,
      lastSeq: event.seq,
      lastEventId: event.eventId,
      updatedAtMs: event.createdAtMs,
    };
    applyLedgerEvent(projection, displayMessageIndexes, event);
  }

  return projection;
}

function applyLedgerEvent(
  projection: ReplayedLocalSessionProjection,
  displayMessageIndexes: Map<string, number>,
  event: LocalSessionLedgerEvent,
): void {
  switch (event.kind) {
    case 'session.created':
    case 'session.metadata_updated':
      projection.record = event.record;
      projection.deleted = false;
      return;
    case 'session.deleted':
      projection.record = undefined;
      projection.deleted = true;
      clearMessageProjection(projection, displayMessageIndexes);
      return;
    case 'media.file_api_uploaded':
      (projection.fileApiUploads ??= {})[
        `${event.contentHash}:${event.endpointHash}:${event.callerIdentityHash}:${event.ttlSec}`
      ] = {
        contentHash: event.contentHash,
        endpointHash: event.endpointHash,
        callerIdentityHash: event.callerIdentityHash,
        ttlSec: event.ttlSec,
        fileId: event.fileId,
        createdAtMs: event.createdAtMs,
        expiresAtMs: event.expiresAtMs,
      };
      return;
    default:
      applyMessageEvent(projection, displayMessageIndexes, event);
  }
}

function applyMessageEvent(
  projection: ReplayedLocalSessionProjection,
  displayMessageIndexes: Map<string, number>,
  event: LocalSessionLedgerEvent,
): void {
  switch (event.kind) {
    case 'message.display_upserted':
      upsertDisplayMessage(projection.displayMessages, displayMessageIndexes, event.message);
      break;
    case 'message.pi_history_appended':
      projection.piHistory.push(...event.messages);
      break;
    case 'message.pi_history_replaced':
      projection.piHistory = [...event.messages];
      break;
    case 'message.state_deleted':
      clearMessageProjection(projection, displayMessageIndexes);
      break;
    case 'message.turn_retracted':
      retractDisplayMessages(projection, displayMessageIndexes, event.removedDisplayMsgIds);
      projection.piHistory = [...event.messages];
      break;
    case 'session.snapshot_created':
      break;
  }
}

function clearMessageProjection(
  projection: ReplayedLocalSessionProjection,
  indexes: Map<string, number>,
): void {
  projection.displayMessages = [];
  projection.piHistory = [];
  projection.fileApiUploads = {};
  indexes.clear();
}

function retractDisplayMessages(
  projection: ReplayedLocalSessionProjection,
  indexes: Map<string, number>,
  removedDisplayMsgIds: string[],
): void {
  const removed = new Set(removedDisplayMsgIds);
  if (removed.size === 0) return;
  projection.displayMessages = projection.displayMessages.filter((message) => {
    const msgId = readDisplayMsgId(message);
    return !(msgId !== undefined && removed.has(msgId));
  });
  indexes.clear();
  indexDisplayMessages(projection.displayMessages, indexes);
}

function indexDisplayMessages(messages: AgentMessage[], indexes: Map<string, number>): void {
  messages.forEach((message, index) => {
    indexes.set(readDisplayMessageKey(message), index);
  });
}

function compareLedgerEvents(
  left: LocalSessionLedgerEvent,
  right: LocalSessionLedgerEvent,
): number {
  return left.seq - right.seq || left.eventId.localeCompare(right.eventId);
}

function upsertDisplayMessage(
  messages: AgentMessage[],
  indexes: Map<string, number>,
  message: AgentMessage,
): void {
  const key = readDisplayMessageKey(message);
  const index = indexes.get(key);
  if (index === undefined) {
    indexes.set(key, messages.length);
    messages.push(message);
    return;
  }
  messages[index] = message;
}

function readDisplayMessageKey(message: AgentMessage): string {
  const msgId = (message as { msg_id?: unknown }).msg_id;
  if (typeof msgId === 'string' && msgId) return `msg_id:${msgId}`;
  return `json:${JSON.stringify(message)}`;
}

function readDisplayMsgId(message: AgentMessage): string | undefined {
  const msgId = (message as { msg_id?: unknown }).msg_id;
  return typeof msgId === 'string' && msgId ? msgId : undefined;
}

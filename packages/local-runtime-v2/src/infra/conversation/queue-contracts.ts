import { type LocalMessageChannelContext, type LocalMessageInput } from './input-contracts.js';
import { type LocalQueuedMessageSource } from './queue-source.js';
import { type LocalModelOverride } from './model-selection.js';

type LocalQueuedMessageStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'injected';

export interface LocalQueuedMessage {
  itemId: string;
  sessionId: string;
  agentName: string;
  source: LocalQueuedMessageSource;
  status: LocalQueuedMessageStatus;
  message: LocalMessageInput;
  /**
   * Persisted channel origin (raised from `message.channelContext` at enqueue time).
   * Stays on the queue item across runtime restarts so the idle-drain can
   * locate the originating IM binding even after a `replaceQueue` + reload
   * round-trip via the SQLite blob.
   */
  channelContext?: LocalMessageChannelContext;
  model?: LocalModelOverride;
  turnId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  failedReason?: string;
  /** Idempotency key from the public session queue API. */
  clientRequestId?: string;
  /** Latest-wins key: a new queued item with the same key replaces the old one. */
  dedupeKey?: string;
  /** Unix ms after which a still-queued item is harvested as 'expired'. */
  expiresAt?: number;
}

export interface LocalEnqueueOptions {
  source?: LocalQueuedMessageSource;
  clientRequestId?: string;
  dedupeKey?: string;
  expiresAt?: number;
}

export interface LocalQueueUpdatePayload extends Record<string, unknown> {
  sessionId: string;
  itemId?: string;
  status?: LocalQueuedMessageStatus;
  failedReason?: string;
  queuedCount: number;
}

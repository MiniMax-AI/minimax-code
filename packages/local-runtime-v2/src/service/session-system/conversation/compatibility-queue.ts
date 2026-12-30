import type {
  LocalQueuedMessage,
  LocalEnqueueOptions,
  LocalQueueUpdatePayload,
} from '../../../infra/conversation/queue-contracts.js';
import { readLocalMessageInputs } from '../../../infra/conversation/input.js';
import type { LocalMessageInput } from '../../../infra/conversation/input-contracts.js';
import type { MetricsClient } from '../../../infra/logging/metrics.js';
import type { LocalRuntimeQueueStore } from '../../../infra/legacy-db/contracts.js';
import {
  completeQueuedMessagesForDrain,
  drainQueuedMessagesForInjection,
  failQueuedMessagesForDrain,
  startQueuedMessagesForDrain,
} from './representation/queue-serialization.js';
import {
  normalizeQueueSourceLabel,
  type LocalQueuedMessageSource,
} from '../../../infra/conversation/queue-source.js';
import {
  readLocalModelOverride,
  type LocalModelOverride,
} from '../../../infra/conversation/model-selection.js';






export interface LocalMessageQueueStoreOptions {
  nowMs: () => number;
  makeId: (prefix: string) => string;
  store?: LocalRuntimeQueueStore;
  onUpdated?: (payload: LocalQueueUpdatePayload) => void;
  /** Optional sink for `message_queue_op_total`; absent = noop. */
  metricsClient?: MetricsClient;
  /** Production v2 composition uses this to fail closed before legacy Queue writes. */
  assertWritable?: (operation: string) => void;
}

export class LocalMessageQueueStore {
  private readonly queues = new Map<string, LocalQueuedMessage[]>();
  private readonly sessionLocks = new Map<string, Promise<void>>();
  private readonly hydratedSessions = new Set<string>();

  constructor(private readonly options: LocalMessageQueueStoreOptions) {}

  private countQueueOp(
    op: 'enqueue' | 'dequeue' | 'edit' | 'delete',
    source: LocalQueuedMessageSource,
  ): void {
    this.options.metricsClient?.counter('message_queue_op_total', 1, {
      op,
      source: normalizeQueueSourceLabel(source),
    });
  }

  async list(sessionId: string): Promise<LocalQueuedMessage[]> {
    return (await this.loadQueue(sessionId)).filter(isQueuedListItem);
  }

  async find(sessionId: string, itemId: string): Promise<LocalQueuedMessage | undefined> {
    return (await this.loadQueue(sessionId)).find(
      (item) => item.itemId === itemId && isActiveQueuedMessage(item),
    );
  }

  async enqueue(
    session: { sessionId: string; agentName: string },
    body: Record<string, unknown>,
    options?: LocalEnqueueOptions,
  ): Promise<LocalQueuedMessage | undefined> {
    this.assertWritable('enqueue');
    return this.withSessionLock(session.sessionId, async () => {
      const [message] = readLocalMessageInputs(body);
      if (!message || isEmptyQueuedMessage(message)) return undefined;
      const model = readModelOverride(body);
      const clientRequestId =
        options?.clientRequestId ??
        readOptionalString(body, ['clientRequestId', 'client_request_id']);
      const expiresAt = options?.expiresAt ?? readOptionalNumber(body, ['expiresAt', 'expires_at']);
      const queue = await this.loadQueue(session.sessionId);
      const existing = findQueuedClientRequest(queue, clientRequestId);
      if (existing) return existing;
      const item: LocalQueuedMessage = {
        itemId: this.options.makeId('queue'),
        sessionId: session.sessionId,
        agentName: session.agentName,
        source: options?.source ?? 'api',
        status: 'queued',
        message,
        ...queuedMessageContext(message, model),
        turnId: this.options.makeId('turn_queue_item'),
        createdAt: this.options.nowMs(),
        ...queuedMessageDeliveryOptions({
          clientRequestId,
          expiresAt,
          dedupeKey: options?.dedupeKey,
        }),
      };
      // Latest-wins per dedupeKey: cancel the still-queued previous item and
      // take its slot (mirrors daemon SessionInboundQueue.insertItem).
      const replaced = item.dedupeKey
        ? queue.find(
            (candidate) => candidate.status === 'queued' && candidate.dedupeKey === item.dedupeKey,
          )
        : undefined;
      if (replaced) {
        replaced.status = 'cancelled';
        replaced.finishedAt = this.options.nowMs();
        queue[queue.indexOf(replaced)] = item;
      } else {
        queue.push(item);
      }
      await this.replaceQueue(session.sessionId, queue);
      this.countQueueOp('enqueue', item.source);
      if (replaced) this.emitUpdated(replaced);
      this.emitUpdated(item);
      return item;
    });
  }

  async claimSource(
    sessionId: string,
    itemId: string,
    source: LocalQueuedMessageSource,
  ): Promise<LocalQueuedMessage | 'not_editable' | undefined> {
    this.assertWritable('claim-source');
    return this.withSessionLock(sessionId, async () => {
      const item = await this.find(sessionId, itemId);
      if (!item) return undefined;
      if (item.status !== 'queued') return 'not_editable';
      item.source = source;
      await this.replaceQueue(sessionId, this.queues.get(sessionId) ?? []);
      this.emitUpdated(item);
      return item;
    });
  }

  async update(
    sessionId: string,
    itemId: string,
    body: Record<string, unknown>,
  ): Promise<LocalQueuedMessage | 'invalid' | 'not_editable' | undefined> {
    this.assertWritable('update');
    return this.withSessionLock(sessionId, async () => {
      const item = await this.find(sessionId, itemId);
      if (!item) return undefined;
      if (item.status !== 'queued') return 'not_editable';
      const hasMessageUpdate = hasAnyOwn(body, ['content', 'attachments']);
      const hasModelUpdate = hasAnyOwn(body, ['model']);
      const expiresAt = readOptionalNumber(body, ['expiresAt', 'expires_at']);
      if (hasMessageUpdate) {
        const [message] = readLocalMessageInputs(body);
        if (!message || isEmptyQueuedMessage(message)) return 'invalid';
        item.message = message;
      }
      if (hasModelUpdate) item.model = readModelOverride(body);
      if (expiresAt !== undefined) item.expiresAt = expiresAt;
      await this.replaceQueue(sessionId, this.queues.get(sessionId) ?? []);
      this.countQueueOp('edit', item.source);
      this.emitUpdated(item);
      return item;
    });
  }

  async cancel(
    sessionId: string,
    itemId: string,
  ): Promise<LocalQueuedMessage | 'not_editable' | undefined> {
    this.assertWritable('cancel');
    return this.withSessionLock(sessionId, async () => {
      const item = await this.find(sessionId, itemId);
      if (!item) return undefined;
      if (item.status !== 'queued') return 'not_editable';
      item.status = 'cancelled';
      item.finishedAt = this.options.nowMs();
      await this.replaceQueue(sessionId, this.queues.get(sessionId) ?? []);
      this.countQueueOp('delete', item.source);
      this.emitUpdated(item);
      return item;
    });
  }

  async reorder(
    sessionId: string,
    body: Record<string, unknown>,
  ): Promise<LocalQueuedMessage[] | 'invalid'> {
    this.assertWritable('reorder');
    return this.withSessionLock(sessionId, async () => {
      const requestedIds = readQueueItemIds(body);
      const current = await this.loadQueue(sessionId);
      const queue = current.filter(isQueuedListItem);
      const requestedSet = new Set(requestedIds);
      if (
        requestedIds.length === 0 ||
        requestedSet.size !== requestedIds.length ||
        requestedSet.size !== queue.length ||
        queue.some((item) => !requestedSet.has(item.itemId))
      ) {
        return 'invalid';
      }
      const byId = new Map(queue.map((item) => [item.itemId, item]));
      const next = requestedIds.map((id) => byId.get(id)!);
      await this.replaceQueue(sessionId, [
        ...next,
        ...current.filter((item) => !isQueuedListItem(item)),
      ]);
      this.emitUpdated(undefined, sessionId);
      return next;
    });
  }

  async startDrain(sessionId: string, itemIds: string[]): Promise<void> {
    this.assertWritable('start-drain');
    await this.withSessionLock(sessionId, async () => {
      const queue = await this.loadQueue(sessionId);
      const changed = queue.filter((item) => itemIds.includes(item.itemId));
      // Only queued→running transitions are a dequeue; repeat drains of an
      // already-running item must not double count.
      const dequeued = changed.filter((item) => item.status === 'queued');
      await this.replaceQueue(
        sessionId,
        startQueuedMessagesForDrain(queue, itemIds, this.options.nowMs()),
      );
      for (const item of dequeued) this.countQueueOp('dequeue', item.source);
      this.emitUpdates(changed);
    });
  }

  async finishDrain(sessionId: string, itemIds: string[], status: string): Promise<void> {
    this.assertWritable('finish-drain');
    await this.withSessionLock(sessionId, async () => {
      const queue = await this.loadQueue(sessionId);
      const changed = queue.filter((item) => itemIds.includes(item.itemId));
      await this.replaceQueue(
        sessionId,
        status === 'finished'
          ? completeQueuedMessagesForDrain(queue, itemIds, this.options.nowMs())
          : failQueuedMessagesForDrain(
              queue,
              itemIds,
              this.options.nowMs(),
              status === 'aborted' ? 'Turn aborted' : 'Turn failed',
            ),
      );
      this.emitUpdates(changed);
    });
  }

  async drainInjectable(sessionId: string): Promise<LocalQueuedMessage[]> {
    this.assertWritable('drain-injectable');
    return this.withSessionLock(sessionId, async () => {
      const { drained, remaining } = drainQueuedMessagesForInjection(
        await this.loadQueue(sessionId),
        this.options.nowMs(),
      );
      await this.replaceQueue(sessionId, remaining);
      for (const item of drained) this.countQueueOp('dequeue', item.source);
      this.emitUpdates(drained);
      return drained;
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.assertWritable('delete-session');
    await this.withSessionLock(sessionId, async () => {
      this.queues.delete(sessionId);
      this.hydratedSessions.delete(sessionId);
      await this.options.store?.deleteSession(sessionId);
    });
  }

  private async loadQueue(sessionId: string): Promise<LocalQueuedMessage[]> {
    const raw = this.options.store
      ? await this.options.store.list(sessionId)
      : (this.queues.get(sessionId) ?? []);
    const recoverRunning = this.options.store ? !this.hydratedSessions.has(sessionId) : false;
    const { items, changed, expired } = normalizeLoadedQueue(
      raw,
      this.options.nowMs(),
      recoverRunning,
    );
    this.hydratedSessions.add(sessionId);
    this.queues.set(sessionId, items);
    if (changed) {
      this.assertWritable('normalize');
      await this.replaceQueue(sessionId, items);
    }
    this.emitUpdates(expired);
    return items;
  }

  private async replaceQueue(sessionId: string, queue: LocalQueuedMessage[]): Promise<void> {
    const active = queue.filter(isActiveQueuedMessage);
    this.queues.set(sessionId, active);
    await this.options.store?.replaceSession(sessionId, active);
  }

  private async withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = chainSessionLock(previous, next);
    this.sessionLocks.set(sessionId, lock);
    await ignoreSessionLockFailure(previous);
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === lock) this.sessionLocks.delete(sessionId);
    }
  }

  private assertWritable(operation: string): void {
    this.options.assertWritable?.(operation);
  }

  private emitUpdates(items: LocalQueuedMessage[]): void {
    for (const item of items) this.emitUpdated(item);
  }

  private emitUpdated(item?: LocalQueuedMessage, sessionId = item?.sessionId): void {
    if (!sessionId) return;
    const queuedCount = (this.queues.get(sessionId) ?? []).filter(
      (next) => next.status === 'queued',
    ).length;
    this.options.onUpdated?.({
      sessionId,
      ...(item
        ? {
            itemId: item.itemId,
            status: item.status,
            ...(item.failedReason ? { failedReason: item.failedReason } : {}),
          }
        : {}),
      queuedCount,
    });
  }
}

function findQueuedClientRequest(queue: LocalQueuedMessage[], clientRequestId: string | undefined) {
  if (!clientRequestId) return undefined;
  return queue.find(
    (candidate) =>
      candidate.clientRequestId === clientRequestId && isActiveQueuedMessage(candidate),
  );
}

function queuedMessageContext(message: LocalMessageInput, model: LocalModelOverride | undefined) {
  return {
    // Persist channelContext at the queue-item level so channel drain can
    // locate the IM binding across runtime restarts, alongside the message copy.
    ...(message.channelContext ? { channelContext: message.channelContext } : {}),
    ...(model ? { model } : {}),
  };
}

function queuedMessageDeliveryOptions(options: {
  clientRequestId: string | undefined;
  dedupeKey: string | undefined;
  expiresAt: number | undefined;
}) {
  return {
    ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
    ...(options.dedupeKey ? { dedupeKey: options.dedupeKey } : {}),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  };
}

async function chainSessionLock(previous: Promise<void>, next: Promise<void>): Promise<void> {
  await ignoreSessionLockFailure(previous);
  await next;
}

async function ignoreSessionLockFailure(previous: Promise<void>): Promise<void> {
  try {
    await previous;
  } catch {
    // A failed predecessor must not block the next operation for this session.
  }
}

function normalizeLoadedQueue(
  queue: LocalQueuedMessage[],
  now: number,
  recoverRunning: boolean,
): { items: LocalQueuedMessage[]; changed: boolean; expired: LocalQueuedMessage[] } {
  let changed = false;
  const expired: LocalQueuedMessage[] = [];
  const items: LocalQueuedMessage[] = [];
  for (const item of queue.filter(isActiveQueuedMessage)) {
    // Harvest stale queued items so list/drain never hand out prompts past
    // their deadline (mirrors daemon SessionInboundQueue.pickNextBatch).
    if (isExpiredQueueItem(item, now)) {
      changed = true;
      expired.push({ ...item, status: 'expired', finishedAt: item.finishedAt ?? now });
      continue;
    }
    if (recoverRunning && item.status === 'running') {
      changed = true;
      items.push(toRecoveredQueueItem(item, now));
      continue;
    }
    items.push(item);
  }
  return { items, changed: changed || items.length !== queue.length, expired };
}

function isExpiredQueueItem(item: LocalQueuedMessage, now: number): boolean {
  return item.status === 'queued' && item.expiresAt !== undefined && now >= item.expiresAt;
}

function toRecoveredQueueItem(item: LocalQueuedMessage, now: number): LocalQueuedMessage {
  return {
    ...item,
    status: 'failed',
    finishedAt: item.finishedAt ?? now,
    failedReason:
      item.failedReason ?? 'Local runtime restarted before this queued message completed.',
  };
}

function isActiveQueuedMessage(item: LocalQueuedMessage): boolean {
  return item.status === 'queued' || item.status === 'running' || item.status === 'failed';
}

function isQueuedListItem(item: LocalQueuedMessage): boolean {
  return item.status === 'queued';
}

/** @internal Exported only for focused tests. */
export function readModelOverride(data: Record<string, unknown>): LocalModelOverride | undefined {
  return readLocalModelOverride(data.model);
}

function isEmptyQueuedMessage(message: LocalMessageInput): boolean {
  return message.content.length === 0 && message.attachments.length === 0;
}

function readQueueItemIds(data: Record<string, unknown>): string[] {
  const raw = data.itemIds ?? data.item_ids;
  return Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === 'string')
    : [];
}

function hasAnyOwn(data: Record<string, unknown>, keys: string[]): boolean {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(data, key));
}

function readOptionalString(data: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function readOptionalNumber(data: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}


export type { LocalQueuedMessage } from '../../../infra/conversation/queue-contracts.js';
export type { LocalEnqueueOptions } from '../../../infra/conversation/queue-contracts.js';


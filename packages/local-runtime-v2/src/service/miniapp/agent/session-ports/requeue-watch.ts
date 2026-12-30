import type { GlobalEvent } from '@mavis/shared/global-events';

import { settleInBackground } from '../../../../infra/async/settle.js';
import type {
  CommittedQueueCapability,
  QueueItem,
  UserMessageId,
} from '../../../session-system/index.js';
import type { MiniAppAgentModelSelection } from '../contracts.js';
import { modelSelectionFromQueue } from '../model-selection.js';
import { errorFields } from './turn-follow.js';

export interface RequeueWatchPorts {
  readonly queue: Pick<CommittedQueueCapability, 'get' | 'list'>;
  readonly eventBus: {
    subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
  };
  readonly logger: {
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

/** The queue item a steered text was put back into, as last seen for that text. */
interface RequeuedItem {
  readonly itemId: string;
  /** The model the item carries; undefined when it froze none. */
  readonly model?: MiniAppAgentModelSelection;
  /** True when the item carries this single message alone, with no other merged message. */
  readonly singleMessage: boolean;
  /** True while this item is still waiting in the queue (not yet accepted or injected). */
  readonly waiting: boolean;
}

export const QUEUE_REMOVED = Symbol('queue-removed');

/** Removals before activation; `accepted` (claimed for its turn) and `injected` (steered) are not. */
const REMOVED_BEFORE_RUNNING: ReadonlySet<string> = new Set([
  'cancelled',
  'expired',
  'composer-transferred',
  'admission-rejected',
]);
const CLAIMED_FROM_QUEUE: ReadonlySet<string> = new Set(['accepted', 'injected']);

type ReadOutcome =
  | { readonly ok: true; readonly item: QueueItem | undefined }
  | { readonly ok: false };

interface LiveIncarnation {
  readonly itemId: string;
  readonly generation: number;
  status: 'queued' | 'claimed' | 'removed';
  failed: boolean;
}

interface PendingRead {
  readonly generation: number;
  promise: Promise<void>;
}

interface MatchedRequeue {
  readonly generation: number;
  readonly item: Omit<RequeuedItem, 'waiting'>;
  claimed: boolean;
}

export interface RequeueWatch {
  /**
   * The running turn ended: re-read the matched item so an in-place user edit made while a Stop
   * hook ran is picked up, falling back to the initial `queued` snapshot if already claimed.
   */
  resolve(): Promise<void>;
  /** The item carrying the text, as last seen (`onlyAlreadyQueued` ignores events after detach). */
  item(options?: { readonly onlyAlreadyQueued?: boolean }): Promise<RequeuedItem | undefined>;
  /** Settles once the requeued item carrying the text left the queue without running. */
  removed(): Promise<typeof QUEUE_REMOVED>;
  dispose(): void;
}

/**
 * Tracks a steered text across one or more unread requeues using a single authoritative
 * `(itemId, generation)` incarnation model. Unrelated or settled queue items are dropped as soon
 * as their read finishes, while a failed `queue.get` on a still-queued incarnation is reconciled
 * once through `queue.list` under its own generation.
 */
export function watchRequeue(
  options: RequeueWatchPorts,
  sessionId: string,
  userMessageId: UserMessageId,
  detachSignal?: AbortSignal,
): RequeueWatch {
  let sequence = 0;
  let detachCutoff: number | undefined = detachSignal?.aborted ? 0 : undefined;
  const onDetach = (): void => {
    detachCutoff ??= sequence;
  };
  detachSignal?.addEventListener('abort', onDetach, { once: true });

  let current: MatchedRequeue | undefined;
  const liveItems = new Map<string, LiveIncarnation>();
  const pendingReads = new Set<PendingRead>();
  const itemLocks = new Map<string, PendingRead>();
  let resolveRemoved!: () => void;
  const removedPromise = new Promise<typeof QUEUE_REMOVED>((resolve) => {
    resolveRemoved = () => resolve(QUEUE_REMOVED);
  });

  const dropCurrent = (itemId: string): boolean => {
    if (current?.item.itemId !== itemId) return false;
    current = undefined;
    return true;
  };
  const applyMatched = (incarnation: LiveIncarnation, loaded: QueueItem): void => {
    if (incarnation.status === 'removed') {
      if (!current || incarnation.generation >= current.generation) {
        current = undefined;
        resolveRemoved();
      }
      return;
    }
    if (current && incarnation.generation < current.generation) return;
    current = {
      generation: incarnation.generation,
      item: toRequeuedItem(incarnation.itemId, loaded),
      claimed: incarnation.status === 'claimed',
    };
  };
  const settleFailedRead = (incarnation: LiveIncarnation, isLatest: boolean): void => {
    if (!isLatest) return;
    if (incarnation.status === 'queued') {
      incarnation.failed = true;
      return;
    }
    liveItems.delete(incarnation.itemId);
    if (incarnation.status === 'removed' && dropCurrent(incarnation.itemId)) resolveRemoved();
  };
  const settleLoadedRead = (
    incarnation: LiveIncarnation,
    isLatest: boolean,
    loaded: QueueItem | undefined,
  ): void => {
    if (isLatest) liveItems.delete(incarnation.itemId);
    if (!loaded) {
      if (isLatest && incarnation.status === 'removed' && dropCurrent(incarnation.itemId)) {
        resolveRemoved();
      }
      return;
    }
    if (!carries(loaded, userMessageId)) {
      const ownsCurrent =
        isLatest &&
        current?.item.itemId === incarnation.itemId &&
        incarnation.generation >= current.generation;
      if (ownsCurrent) current = undefined;
      return;
    }
    applyMatched(incarnation, loaded);
  };
  const settleRead = (incarnation: LiveIncarnation, outcome: ReadOutcome): void => {
    const isLatest = liveItems.get(incarnation.itemId) === incarnation;
    if (!outcome.ok) settleFailedRead(incarnation, isLatest);
    else settleLoadedRead(incarnation, isLatest, outcome.item);
  };
  const startRead = (incarnation: LiveIncarnation): Promise<void> => {
    const loading = readItem(options, sessionId, incarnation.itemId);
    const prior = itemLocks.get(incarnation.itemId)?.promise;
    const pending: PendingRead = { generation: incarnation.generation, promise: Promise.resolve() };
    const promise = (async () => {
      try {
        if (prior) await prior;
        settleRead(incarnation, await loading);
      } finally {
        pendingReads.delete(pending);
        if (itemLocks.get(incarnation.itemId) === pending) {
          itemLocks.delete(incarnation.itemId);
        }
      }
    })();
    pending.promise = promise;
    pendingReads.add(pending);
    itemLocks.set(incarnation.itemId, pending);
    return promise;
  };
  const onQueueStatus = (itemId: string, status: string): void => {
    if (status === 'queued') {
      const incarnation: LiveIncarnation = {
        itemId,
        generation: ++sequence,
        status: 'queued',
        failed: false,
      };
      liveItems.set(itemId, incarnation);
      settleInBackground(startRead(incarnation));
      return;
    }
    if (REMOVED_BEFORE_RUNNING.has(status)) {
      markIncarnationLeft(liveItems, itemId, 'removed');
      if (dropCurrent(itemId)) resolveRemoved();
      return;
    }
    if (CLAIMED_FROM_QUEUE.has(status)) {
      markIncarnationLeft(liveItems, itemId, 'claimed');
      if (current?.item.itemId === itemId) current.claimed = true;
    }
  };
  const unsubscribe = options.eventBus.subscribe({
    next(event) {
      if (event.type !== 'session.queue.updated') return;
      const { sessionId: eventSessionId, itemId, status } = event.payload;
      if (eventSessionId !== sessionId || !itemId || !status) return;
      onQueueStatus(itemId, status);
    },
  });

  const maybeRecoverWaiting = async (maxGeneration?: number): Promise<void> => {
    const candidates = selectFailedIncarnations(liveItems, maxGeneration);
    if (candidates.size === 0) return;
    try {
      if (current && !current.claimed) return;
      const listed = await readList(options, sessionId);
      const found = listed.find((item) => carries(item, userMessageId));
      const cand = found ? candidates.get(found.itemId) : undefined;
      if (!found || !cand || liveItems.get(found.itemId) !== cand) return;
      applyMatched(cand, found);
    } finally {
      for (const [id, cand] of candidates) {
        if (liveItems.get(id) === cand) liveItems.delete(id);
      }
    }
  };
  let resolved: Promise<void> | undefined;
  const refreshCandidates = async (): Promise<void> => {
    await drainPending(pendingReads);
    if (current && !current.claimed) {
      const refresh: LiveIncarnation = {
        itemId: current.item.itemId,
        generation: current.generation,
        status: 'queued',
        failed: false,
      };
      liveItems.set(refresh.itemId, refresh);
      await startRead(refresh);
    }
    await maybeRecoverWaiting();
  };
  const findItem = async (findOptions?: {
    readonly onlyAlreadyQueued?: boolean;
  }): Promise<RequeuedItem | undefined> => {
    const cutoff = findOptions?.onlyAlreadyQueued ? (detachCutoff ?? sequence) : undefined;
    if (cutoff === undefined) await resolved;
    await drainPending(pendingReads, cutoff);
    await maybeRecoverWaiting(cutoff);
    if (!current || (cutoff !== undefined && current.generation > cutoff)) return undefined;
    return { ...current.item, waiting: !current.claimed };
  };
  return {
    resolve() {
      resolved ??= refreshCandidates();
      return resolved;
    },
    item: findItem,
    removed: () => removedPromise,
    dispose() {
      detachSignal?.removeEventListener('abort', onDetach);
      unsubscribe();
    },
  };
}

function markIncarnationLeft(
  liveItems: Map<string, LiveIncarnation>,
  itemId: string,
  nextStatus: 'removed' | 'claimed',
): void {
  const active = liveItems.get(itemId);
  if (!active) return;
  if (nextStatus === 'removed' || active.status === 'queued') {
    active.status = nextStatus;
    if (active.failed) liveItems.delete(itemId);
  }
}

function selectFailedIncarnations(
  liveItems: ReadonlyMap<string, LiveIncarnation>,
  maxGeneration?: number,
): Map<string, LiveIncarnation> {
  const selected = new Map<string, LiveIncarnation>();
  for (const [itemId, incarnation] of liveItems) {
    if (
      incarnation.failed &&
      incarnation.status === 'queued' &&
      (maxGeneration === undefined || incarnation.generation <= maxGeneration)
    ) {
      selected.set(itemId, incarnation);
    }
  }
  return selected;
}

async function drainPending(
  pendingReads: ReadonlySet<PendingRead>,
  maxGeneration?: number,
): Promise<void> {
  for (;;) {
    const matching = Array.from(pendingReads).filter(
      (entry) => maxGeneration === undefined || entry.generation <= maxGeneration,
    );
    if (matching.length === 0) return;
    await Promise.all(matching.map((entry) => entry.promise));
  }
}

function toRequeuedItem(itemId: string, loaded: QueueItem): Omit<RequeuedItem, 'waiting'> {
  const model = modelSelectionFromQueue(loaded.model);
  return {
    itemId,
    ...(model ? { model } : {}),
    singleMessage: (loaded.immediateSendBatch?.members.length ?? 1) <= 1,
  };
}

async function readItem(
  options: RequeueWatchPorts,
  sessionId: string,
  itemId: string,
): Promise<ReadOutcome> {
  try {
    return { ok: true, item: await options.queue.get(sessionId, itemId) };
  } catch (error) {
    options.logger.warn(
      { stage: 'requeued-model', sessionId, itemId, ...errorFields(error) },
      'Mini App Agent could not read the queue item its steered text went back to',
    );
    return { ok: false };
  }
}

async function readList(
  options: RequeueWatchPorts,
  sessionId: string,
): Promise<readonly QueueItem[]> {
  try {
    return await options.queue.list(sessionId);
  } catch (error) {
    options.logger.warn(
      { stage: 'requeued-list', sessionId, ...errorFields(error) },
      'Mini App Agent could not list the session queue to recover its requeued text',
    );
    return [];
  }
}

function carries(item: QueueItem, userMessageId: UserMessageId): boolean {
  if (item.userMessageId === userMessageId) return true;
  return (item.immediateSendBatch?.members ?? []).some(
    (member) => member.userMessageId === userMessageId,
  );
}

import { MINIAPP_AGENT_QUEUE_FACTOR, type MiniAppHostTurn } from './contracts.js';

/** The switch a call runs under; `agent.run` and `session.run` share one pool per plugin. */
export type SlotPermission = 'agent:run' | 'session:run';

/**
 * Per-plugin run slots, kept across process generations so a `session.run` turn that outlives its
 * caller still counts. A slot belongs to a session from its first call until the last call on it
 * settles; a `whenBusy` call joins its session's slot instead of taking another.
 */
export interface RunSlotPool {
  /** Runs at once: the current policy's `maxConcurrent` (deny-all never admits). */
  maxConcurrent: number;
  /** `MINIAPP_AGENT_QUEUE_FACTOR` × `maxConcurrent`. */
  maxQueued: number;
  /** Taken run slots; at most `maxConcurrent`. */
  readonly slots: Set<SessionSlot>;
  /** Every call in flight, joined ones and detached `session.run` turns included. */
  readonly calls: Set<Slot>;
  /** Sessions holding a slot; only a `whenBusy` call may join one. */
  readonly runningSessions: Map<string, SessionSlot>;
  /** Calls in flight that joined a session's slot; kept below `maxQueued`. */
  joined: number;
  /** Calls waiting for a free slot, oldest first; at most `maxQueued`. */
  readonly queue: QueuedTurn[];
}

/** A run slot held by one session; a new session holds it before its id is known. */
export interface SessionSlot {
  sessionId?: string;
  calls: number;
}

/** A `run` / `answer` / `sessionRun` waiting in its plugin's FIFO. */
export interface QueuedTurn {
  readonly permission: SlotPermission;
  /** A slot is free: take it, or settle as `BUSY` when the call's session started meanwhile. */
  dequeue(): void;
  /** The arena was released or the account changed; settle as `REQUEST_CANCELLED`. */
  cancel(): void;
  /** The user switched the call's permission off; settle as `PERMISSION_DENIED`. */
  refuse(): void;
}

/**
 * One call's share of a session slot; `joined` when the session already held it.
 * `queuedAt` is the 1-based FIFO position the call waited at, if it waited.
 */
export interface Slot {
  readonly permission: SlotPermission;
  /** Stops the call and its turn: a cancel, a revoke, an `agent.run` arena release. */
  readonly controller: AbortController;
  /**
   * `session.run` only: the caller went away (page closed, arena released). The call ends, but a
   * turn already running in the user's session keeps running and keeps this slot.
   */
  readonly detachController: AbortController;
  readonly session: SessionSlot;
  readonly joined: boolean;
  readonly queuedAt?: number;
  /** `session.run`: the turn its own text opened in the user's session. */
  hostTurn?: MiniAppHostTurn;
}

export function createRunSlotPool(maxConcurrent: number): RunSlotPool {
  const pool: RunSlotPool = {
    maxConcurrent: 0,
    maxQueued: 0,
    slots: new Set(),
    calls: new Set(),
    runningSessions: new Map(),
    joined: 0,
    queue: [],
  };
  resizePool(pool, maxConcurrent);
  return pool;
}

/** A new generation's policy; slots already taken stay until their calls settle. */
export function resizePool(pool: RunSlotPool, maxConcurrent: number): void {
  pool.maxConcurrent = maxConcurrent;
  pool.maxQueued = maxConcurrent * MINIAPP_AGENT_QUEUE_FACTOR;
}

/** A slot is free and nobody waits ahead. */
export function hasFreeSlot(pool: RunSlotPool): boolean {
  return pool.slots.size < pool.maxConcurrent && pool.queue.length === 0;
}

export function runningSlot(
  pool: RunSlotPool,
  sessionId: string | undefined,
): SessionSlot | undefined {
  return sessionId === undefined ? undefined : pool.runningSessions.get(sessionId);
}

export function occupy(
  pool: RunSlotPool,
  permission: SlotPermission,
  sessionId: string | undefined,
  queuedAt?: number,
): Slot {
  const session: SessionSlot = { calls: 0 };
  pool.slots.add(session);
  if (sessionId !== undefined) bindSlot(pool, session, sessionId);
  return enter(pool, { permission, session, joined: false, queuedAt });
}

/** Shares a session's slot; undefined when the joined calls in flight reached `maxQueued`. */
export function joinSlot(
  pool: RunSlotPool,
  permission: SlotPermission,
  session: SessionSlot,
  queuedAt?: number,
): Slot | undefined {
  if (pool.joined >= pool.maxQueued) return undefined;
  pool.joined += 1;
  return enter(pool, { permission, session, joined: true, queuedAt });
}

function enter(
  pool: RunSlotPool,
  entry: {
    readonly permission: SlotPermission;
    readonly session: SessionSlot;
    readonly joined: boolean;
    readonly queuedAt: number | undefined;
  },
): Slot {
  const { queuedAt, ...rest } = entry;
  const slot: Slot = {
    ...rest,
    controller: new AbortController(),
    detachController: new AbortController(),
    ...(queuedAt === undefined ? {} : { queuedAt }),
  };
  pool.calls.add(slot);
  entry.session.calls += 1;
  return slot;
}

export function bindSlot(pool: RunSlotPool, session: SessionSlot, sessionId: string): void {
  session.sessionId = sessionId;
  pool.runningSessions.set(sessionId, session);
}

/** The session's slot frees only when the last call on it settles. */
export function releaseSlot(pool: RunSlotPool, slot: Slot): void {
  const { session } = slot;
  pool.calls.delete(slot);
  if (slot.joined) pool.joined -= 1;
  session.calls -= 1;
  if (session.calls > 0) return;
  pool.slots.delete(session);
  if (session.sessionId !== undefined && pool.runningSessions.get(session.sessionId) === session) {
    pool.runningSessions.delete(session.sessionId);
  }
}

/** Hands each free slot to the oldest waiting call; a refused or joining call leaves it to the next. */
export function drain(pool: RunSlotPool): void {
  while (pool.slots.size < pool.maxConcurrent) {
    const next = pool.queue.shift();
    if (!next) return;
    next.dequeue();
  }
}

/** Removes and returns the waiting calls of one permission; the others keep their order. */
export function takeQueued(pool: RunSlotPool, permission: SlotPermission): QueuedTurn[] {
  const taken = pool.queue.filter((entry) => entry.permission === permission);
  const kept = pool.queue.filter((entry) => entry.permission !== permission);
  pool.queue.splice(0, pool.queue.length, ...kept);
  return taken;
}

export function slotsOf(pool: RunSlotPool, permission: SlotPermission): Slot[] {
  return [...pool.calls].filter((slot) => slot.permission === permission);
}

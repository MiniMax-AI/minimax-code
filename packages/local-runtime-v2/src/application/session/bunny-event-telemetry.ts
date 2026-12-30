import type { BunnyInboxTelemetry } from '../../service/bunny-inbox/index.js';
import type { BunnyOutboxTelemetry } from '../../service/bunny-outbox/index.js';
import type { BunnyTelemetry } from '../../service/bunny/index.js';
import type { BunnyUserInputTelemetry } from './bunny-user-input-composition.js';

type Telemetry = Pick<
  BunnyTelemetry,
  | 'failure'
  | 'inboxSettled'
  | 'inboxRetried'
  | 'userInputTaken'
  | 'userInputFirstWord'
  | 'outboxRecorded'
  | 'outboxFallback'
  | 'dispatchFailed'
>;

/**
 * How long a Turn is remembered until its first word. A Turn an input reserved and never ran (taken
 * into another Turn first) is only ever let go this way, so the limit is time, never a count: a
 * busy conversation must not drop an input still waiting for its Turn (spec 8.2).
 */
const TRACKED_TURN_TTL_MS = 30 * 60 * 1_000;

/** Past this many Turn registrations, the ones older than {@link TRACKED_TURN_TTL_MS} go. */
const PRUNE_ABOVE_TURNS = 256;

/**
 * Bunny's event-driven telemetry (spec 8.2): the inbox, the outbox, dispatch and the user's input
 * report through Bunny's own telemetry, which counts them in the shared registry, traces each
 * inbox event once at its end and logs failures by scope. Nothing here changes what they do.
 */
export function bunnyEventTelemetry(telemetry: Telemetry, nowMs: () => number) {
  /**
   * When the entries received the inputs that started each Turn of a main conversation, or were
   * queued to run as it, by Session and Turn, until its first word. Process memory only (spec 8.2).
   */
  const starters = new Map<string, number[]>();
  return {
    inbox: {
      settled: (event, facts) => telemetry.inboxSettled(event, facts.waitedMs),
      retried: (event) => telemetry.inboxRetried(event.type),
      failure: (error, event) =>
        telemetry.failure({
          scope: 'inbox',
          error,
          ...(event ? { sessionId: event.targetSessionId } : {}),
        }),
    } satisfies BunnyInboxTelemetry,
    outbox: {
      recorded: (record) => telemetry.outboxRecorded(record.kind),
      failure: (error, facts) => {
        if (facts.op === 'append' || facts.op === 'update')
          telemetry.outboxFallback(facts.op, facts.kind);
        if (facts.op === 'outlet') telemetry.dispatchFailed(facts.outlet ?? 'other');
        const dispatch = facts.op === 'outlet' || facts.op === 'read';
        telemetry.failure({ scope: dispatch ? 'dispatch' : 'outbox', error });
      },
    } satisfies BunnyOutboxTelemetry,
    /** What the main conversation's stream shows, as the desktop's writer takes its frames. */
    output: {
      word: (sessionId: string, turnId: string) => word(sessionId, turnId),
      turnEnded: (sessionId: string, turnId: string) => {
        // A Turn that ended without a word times nothing.
        starters.delete(turnKey(sessionId, turnId));
      },
    },
    userInput: {
      startedTurn: ({ sessionId, turnId, receivedAtMs }) => {
        const key = turnKey(sessionId, turnId);
        const times = starters.get(key) ?? [];
        times.push(receivedAtMs);
        starters.set(key, times);
        if (starters.size > PRUNE_ABOVE_TURNS) forgetAged(receivedAtMs);
      },
      taken: (kind, take, waitedMs) => telemetry.userInputTaken(kind, take, waitedMs),
      failure: (error) => telemetry.failure({ scope: 'user_input', error }),
    } satisfies BunnyUserInputTelemetry,
  };

  /** Lets go the Turn registrations older than the window, so a Turn still waiting is kept. */
  function forgetAged(atMs: number): void {
    for (const [key, times] of starters) {
      const received = times[0];
      if (received !== undefined && atMs - received > TRACKED_TURN_TTL_MS) starters.delete(key);
    }
  }

  /** The first word of a Turn handed to the desktop times each input that started it, once. */
  function word(sessionId: string, turnId: string): void {
    const key = turnKey(sessionId, turnId);
    const times = starters.get(key);
    if (!times) return;
    starters.delete(key);
    for (const atMs of times) telemetry.userInputFirstWord(Math.max(0, nowMs() - atMs));
  }
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

export type BunnyEventTelemetry = ReturnType<typeof bunnyEventTelemetry>;

import type { GlobalEvent } from '@mavis/shared/global-events';

export interface TurnTerminalPorts {
  readonly eventBus: {
    subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
  };
}

/** When turns of one session end, for turns whose completion promise the caller never held. */
export interface TurnTerminalWatch {
  /** Settles once `turnId` ended, also when it ended after the watch started but before this. */
  ended(turnId: string): Promise<void>;
  /** Stops listening, except for turns an `ended` promise still waits on. */
  dispose(): void;
}

type TerminalEvent = Extract<
  GlobalEvent,
  { type: 'session.finish' | 'session.error' | 'session.abort' }
>;

function isTerminalEvent(event: GlobalEvent): event is TerminalEvent {
  return (
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort'
  );
}

/**
 * A `session.run` text steered into someone else's turn, or put back and run in a turn the queue
 * opened, has no completion promise of its own; the session's terminal events stand in for it.
 * Started before the text is handed over, so a turn cannot end unseen.
 */
export function watchTurnTerminals(ports: TurnTerminalPorts, sessionId: string): TurnTerminalWatch {
  const endedTurns = new Set<string>();
  const waiting = new Map<string, { readonly promise: Promise<void>; resolve(): void }>();
  let disposed = false;
  let listening = true;
  const unsubscribe = ports.eventBus.subscribe({
    next(event) {
      if (!isTerminalEvent(event)) return;
      const { payload } = event;
      if (payload.sessionId !== sessionId || !payload.turnId) return;
      endedTurns.add(payload.turnId);
      waiting.get(payload.turnId)?.resolve();
      waiting.delete(payload.turnId);
      stopWhenIdle();
    },
  });
  const stopWhenIdle = () => {
    if (!listening || !disposed || waiting.size > 0) return;
    listening = false;
    unsubscribe();
  };
  return {
    ended(turnId) {
      if (endedTurns.has(turnId)) return Promise.resolve();
      const known = waiting.get(turnId);
      if (known) return known.promise;
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      waiting.set(turnId, { promise, resolve });
      return promise;
    },
    dispose() {
      disposed = true;
      stopWhenIdle();
    },
  };
}

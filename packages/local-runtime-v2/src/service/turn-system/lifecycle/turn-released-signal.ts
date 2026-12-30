import { settleInBackground } from '../../../infra/async/settle.js';

export interface TurnReleasedSignal {
  publish(sessionId: string): Promise<void>;
  subscribe(listener: (sessionId: string) => void | Promise<void>): () => void;
}

/** In-process release notification for Queue-blocking Session ownership. */
export function createTurnReleasedSignal(): TurnReleasedSignal {
  const listeners = new Set<(sessionId: string) => void | Promise<void>>();
  return {
    publish: async (sessionId) => {
      await Promise.allSettled([...listeners].map((listener) => listener(sessionId)));
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Queue wake requested after an admission recovered a failed settlement. The
 * recovery only proves the durable lease is gone: the stopped Turn may still
 * hold its in-process owner (unpersisted steering, or a settlement retry still
 * in flight), and a Turn dispatched then would fail registration and consume
 * its Queue item. So the wake is published once this process holds no Turn
 * owner for the Session, deferred until that owner releases. Requests that
 * arrive before the controller is bound wait for it.
 */
export function createRecoveredQueueWake(released: Pick<TurnReleasedSignal, 'publish'>) {
  const publish = (sessionId: string) => settleInBackground(released.publish(sessionId));
  let whenReleased: ((sessionId: string, listener: () => void) => void) | undefined;
  const beforeBind = new Set<string>();
  return {
    wake: (sessionId: string): void => {
      if (whenReleased) whenReleased(sessionId, () => publish(sessionId));
      else beforeBind.add(sessionId);
    },
    bindController: (controller: {
      whenReleased?(sessionId: string, listener: () => void): void;
    }): void => {
      whenReleased = (sessionId, listener) => {
        if (controller.whenReleased) controller.whenReleased(sessionId, listener);
        else listener();
      };
      for (const sessionId of beforeBind) whenReleased(sessionId, () => publish(sessionId));
      beforeBind.clear();
    },
  };
}

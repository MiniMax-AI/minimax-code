import type { PiEventWriter, RuntimeEvent } from '@mavis/agent-core/pi-turn-runner';

/**
 * 路由能接的本轮 writer：本地送审的 `LocalOutputSafetyEventWriter`，或网关模式的
 * `GatewayOutputEventWriter`（后者没有网络软停，不带 `networkStopped`）。
 */
interface TurnSideEventWriter extends PiEventWriter {
  readonly blocked: boolean;
  readonly networkStopped?: boolean;
  discardPendingMessage(messageId: string): void;
}

/**
 * Turn-scoped lane for native side events raised outside Pi, such as the
 * user-steering retraction and its queued receipt.
 *
 * These events share one runtime-sequence counter with Pi's own output, so they
 * must also share the running attempt's safety writer: safety buffering holds a
 * tail of already-sequenced events until review releases them, and an event
 * written straight to the Turn writer would deliver a newer runtime sequence
 * before an older buffered one. That is the delivery invariant
 * `RequiredAgentEventDelivery` enforces, and it fails the whole Turn.
 *
 * While no attempt writer is attached — or the attached one has stopped, because
 * a blocked or network-stopped writer drops everything handed to it — the events
 * are buffered and flushed through the next one, so producer order never depends
 * on when the preemption fires relative to attempt boundaries.
 */
export interface TurnSideEventRouter {
  /** Route later side events through `writer`, flushing anything buffered first. */
  attach(writer: TurnSideEventWriter): Promise<void>;
  /** Stop routing to `writer`; later side events buffer until the next attach. */
  detach(writer: TurnSideEventWriter): void;
  appendEvents(events: readonly RuntimeEvent[]): Promise<void>;
  /**
   * Void one assistant message's buffered output before it can be released.
   * Dropping the window only removes content; it cannot restore delivery order
   * on its own, because earlier messages of the same Turn may still hold tails.
   */
  discardPendingMessage(messageId: string): void;
  /** Turn end: deliver whatever never reached an attempt writer. */
  close(): Promise<void>;
}

/**
 * A Turn that ends while a side event is still buffered must not lose it; a
 * failure here cannot change the Turn's own outcome.
 */
export async function closeSideEventRouter(
  router: TurnSideEventRouter | undefined,
  turn: { readonly sessionId: string; readonly turnId: string },
  logger: { warn?: (fields: Record<string, unknown>, message: string) => void } | undefined,
): Promise<void> {
  if (!router) return;
  try {
    await router.close();
  } catch (error) {
    logger?.warn?.(
      {
        session_id: turn.sessionId,
        turn_id: turn.turnId,
        error: error instanceof Error ? error.message : String(error),
      },
      '[turn] side-event router close failed',
    );
  }
}

/**
 * A stopped writer silently discards every event it is handed: `deliverRuntime`
 * returns before releasing anything once `blocked` or `networkStopped` is set,
 * and only a FAILED `SESSION_STATUS` survives a network stop. Routing a side
 * event into one therefore loses it with no error and no log, so a stopped
 * writer must be treated exactly like a detached one.
 */
function hasStopped(writer: TurnSideEventWriter): boolean {
  return writer.blocked || writer.networkStopped === true;
}

export function createTurnSideEventRouter(fallback: PiEventWriter): TurnSideEventRouter {
  let active: TurnSideEventWriter | undefined;
  let retained: TurnSideEventWriter | undefined;
  let closed = false;
  const buffered: RuntimeEvent[] = [];

  const flush = async (writer: PiEventWriter): Promise<void> => {
    while (buffered.length > 0) {
      await writer.appendEvents(buffered.splice(0, buffered.length));
    }
  };

  return {
    attach: async (writer) => {
      active = writer;
      retained = writer;
      await flush(writer);
    },
    detach: (writer) => {
      if (active === writer) active = undefined;
    },
    appendEvents: async (events) => {
      if (events.length === 0) return;
      if (closed) {
        await fallback.appendEvents([...events]);
        return;
      }
      const writer = active;
      // A stopped writer would drop these; hold them for the next attempt instead.
      if (!writer || hasStopped(writer)) {
        buffered.push(...events);
        return;
      }
      await writer.appendEvents([...events]);
    },
    discardPendingMessage: (messageId) => {
      (active ?? retained)?.discardPendingMessage(messageId);
    },
    close: async () => {
      closed = true;
      active = undefined;
      if (buffered.length === 0) return;
      await flush(retained ?? fallback);
    },
  };
}

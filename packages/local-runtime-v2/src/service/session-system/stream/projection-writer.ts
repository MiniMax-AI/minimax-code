import type { RuntimeEvent } from '@mavis/agent-core/protocol';

import type {
  SessionFrameInput,
  SessionFrameWriteResult,
  SessionStreamWriter,
} from './session-frame.js';

/** What the stream projection knows of the event behind a frame. */
export interface ProjectedFrameContext {
  /** The runtime event the frame projects; absent for a frame the projection made itself. */
  readonly eventId?: string;
  /** That event, as the Agent's observers receive it. */
  readonly event?: RuntimeEvent;
  readonly provenance?: {
    readonly source: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
  };
  /** Why the Turn started, when the event carried it. */
  readonly wakeReasons?: readonly string[];
}

/** The writer the stream projection writes a Turn's frames through. */
export interface SessionStreamProjectionWriter {
  write(input: SessionFrameInput, context: ProjectedFrameContext): SessionFrameWriteResult;
}

/**
 * Wraps the writer: the wrapper must hand every frame, unchanged and synchronously, to the writer
 * it wraps, so the frames keep their order with every other writer of the Session stream.
 */
export type SessionStreamProjectionWrapper = (
  inner: SessionStreamProjectionWriter,
) => SessionStreamProjectionWriter;

/**
 * The stream projection's writer (event-driven spec 6.4): the frames the Agent's runtime events and
 * its Turn ends project to. A capability owner may wrap it for the Sessions it selects, after the
 * Session system is built; the choice is made at each frame. Every other Session's frames, and
 * every other writer of the Session stream (committed messages, compaction, safety reconcile,
 * query collapse, child executions), go to the stream directly.
 */
export function createSessionStreamProjection(stream: Pick<SessionStreamWriter, 'write'>) {
  const direct: SessionStreamProjectionWriter = { write: (input) => stream.write(input) };
  const wrapped: {
    selects: (sessionId: string) => boolean;
    writer: SessionStreamProjectionWriter;
  }[] = [];
  return {
    writer: {
      write: (input, context) =>
        (wrapped.find((entry) => selected(entry.selects, input.sessionId))?.writer ?? direct).write(
          input,
          context,
        ),
    } satisfies SessionStreamProjectionWriter,
    /** Wraps the writer for the Sessions `selects` answers true for. */
    wrap(selects: (sessionId: string) => boolean, wrapper: SessionStreamProjectionWrapper): void {
      wrapped.push({ selects, writer: wrapper(direct) });
    },
  };
}

/** A choice that fails selects nothing: the frame goes to the stream as it would unwrapped. */
function selected(selects: (sessionId: string) => boolean, sessionId: string): boolean {
  try {
    return selects(sessionId);
  } catch {
    return false;
  }
}

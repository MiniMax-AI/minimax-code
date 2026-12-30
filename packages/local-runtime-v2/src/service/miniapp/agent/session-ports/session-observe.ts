import type { GlobalEvent } from '@mavis/shared/global-events';

import type {
  DisplayMessageRecord,
  ResumeSessionInput,
  SessionFrame,
  SessionKind,
  SessionRecord,
} from '../../../session-system/index.js';
import {
  MINIAPP_AGENT_SESSION_LIST_LIMIT,
  type MiniAppAgentModelSelection,
  type MiniAppAgentObservedEvent,
  type MiniAppAgentSessionSummary,
  type MiniAppAgentSessionView,
} from '../contracts.js';
import { modelSelectionFromRecord } from '../model-selection.js';
import {
  createFrameProjector,
  finalAssistantText,
  readTurnTerminal,
  type MiniAppAgentFrameProjector,
  type MiniAppAgentTurnTerminal,
} from './projection.js';

/** The session fields observation reads. */
export type ObservedSessionRecord = Pick<
  SessionRecord,
  | 'sessionId'
  | 'agentName'
  | 'title'
  | 'status'
  | 'errorMessage'
  | 'workspaceDir'
  | 'isDefaultWorkspace'
  | 'createdAtMs'
  | 'updatedAtMs'
  | 'visibility'
  | 'parentSessionId'
  | 'miniAppOrigin'
  | 'sessionKind'
  | 'originCronId'
  | 'effectiveModel'
  | 'effectiveModelVariant'
  | 'effectiveModelThinking'
>;

/** Session-system reads behind `sessions.list/get` and `observe`; a subset of the ports options. */
export interface MiniAppAgentSessionReadOptions {
  readonly repository: {
    get(sessionId: string): Promise<ObservedSessionRecord | undefined>;
    list(options: {
      readonly includeHidden: false;
      readonly parentSessionId: null;
      readonly archived: false;
      readonly excludeSessionKinds: readonly SessionKind[];
      readonly originCronId: null;
      readonly limit: number;
    }): Promise<readonly ObservedSessionRecord[]>;
  };
  readonly stream: {
    resume(input: ResumeSessionInput): AsyncIterableIterator<SessionFrame>;
  };
  readonly messages: {
    listTurn(sessionId: string, turnId: string): Promise<readonly DisplayMessageRecord[]>;
    listRecent(
      sessionId: string,
      options: { readonly limit: number; readonly role?: string },
    ): Promise<readonly DisplayMessageRecord[]>;
  };
  readonly eventBus: {
    subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
  };
  readonly logger: {
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

type EmitEvent = (event: MiniAppAgentObservedEvent) => void;

/** Assistant messages read back to find the latest reply of a whole session. */
const RECENT_ASSISTANT_MESSAGES = 20;

/** Kinds the user's own session list leaves out: scheduled runs and peek side sessions. */
const UNLISTED_SESSION_KINDS: readonly SessionKind[] = ['peek', 'cron'];

/**
 * The user's conversations, as their session list shows them: not hidden (every Mini App's own
 * session is), not a delegated child, not a scheduled (cron) run nor a peek.
 */
export function isListed(record: ObservedSessionRecord): boolean {
  return unlistedReason(record) === undefined;
}

type UnlistedReason = 'hidden' | 'child' | 'miniapp-origin' | 'session-kind' | 'cron-origin';

function unlistedReason(record: ObservedSessionRecord): UnlistedReason | undefined {
  if (record.visibility === 'hidden') return 'hidden';
  if (record.parentSessionId) return 'child';
  if (record.miniAppOrigin) return 'miniapp-origin';
  if (UNLISTED_SESSION_KINDS.includes(record.sessionKind)) return 'session-kind';
  return record.originCronId ? 'cron-origin' : undefined;
}

const SESSION_STATUS: Readonly<
  Record<ObservedSessionRecord['status'], MiniAppAgentSessionSummary['status']>
> = {
  idle: 'idle',
  started: 'running',
  error: 'error',
  aborted: 'aborted',
  interrupted: 'aborted',
};

function toSummary(record: ObservedSessionRecord): MiniAppAgentSessionSummary {
  return {
    sessionId: record.sessionId,
    ...(record.title ? { title: record.title } : {}),
    agent: record.agentName,
    status: SESSION_STATUS[record.status],
    workspaceDir: record.workspaceDir,
    isDefaultWorkspace: record.isDefaultWorkspace === true,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
  };
}

/** What `session` adds to the summary from the record: its model, and the error of a failed session. */
function toDetail(record: ObservedSessionRecord): MiniAppAgentSessionView['detail'] {
  const model = modelSelectionFromRecord(record);
  const message = record.status === 'error' ? record.errorMessage : undefined;
  return { ...(model ? { model } : {}), ...(message ? { error: { message } } : {}) };
}

export async function listObservableSessions(
  options: MiniAppAgentSessionReadOptions,
): Promise<readonly MiniAppAgentSessionSummary[]> {
  const records = await options.repository.list({
    includeHidden: false,
    parentSessionId: null,
    archived: false,
    excludeSessionKinds: UNLISTED_SESSION_KINDS,
    originCronId: null,
    limit: MINIAPP_AGENT_SESSION_LIST_LIMIT,
  });
  // The query already excludes everything `isListed` does (a Mini App's own session is hidden);
  // a record still dropped here came from a creation path that broke that rule and shortens the list.
  return records
    .filter((record) => {
      const reason = unlistedReason(record);
      if (reason) {
        options.logger.warn(
          { stage: 'observe-list', sessionId: record.sessionId, reason },
          'Mini App Agent session list query returned a session it should have excluded',
        );
      }
      return !reason;
    })
    .map(toSummary);
}

export async function findObservableSession(
  options: MiniAppAgentSessionReadOptions,
  sessionId: string,
): Promise<MiniAppAgentSessionView | undefined> {
  const record = await options.repository.get(sessionId);
  if (!record) return undefined;
  const ownerPluginId = record.miniAppOrigin?.pluginId;
  return {
    summary: toSummary(record),
    detail: toDetail(record),
    ...(ownerPluginId ? { ownerPluginId } : {}),
    listed: isListed(record),
  };
}

export async function lastAssistantText(
  options: MiniAppAgentSessionReadOptions,
  sessionId: string,
): Promise<string | undefined> {
  return finalAssistantText(
    await options.messages.listRecent(sessionId, {
      limit: RECENT_ASSISTANT_MESSAGES,
      role: 'assistant',
    }),
  );
}

type LifecycleEvent = Extract<
  GlobalEvent,
  { type: 'session.start' | 'session.finish' | 'session.error' | 'session.abort' }
>;

function isLifecycleEvent(event: GlobalEvent): event is LifecycleEvent {
  return (
    event.type === 'session.start' ||
    event.type === 'session.finish' ||
    event.type === 'session.error' ||
    event.type === 'session.abort'
  );
}

/**
 * Projects turn lifecycle of every listed session from the global events until `signal`
 * aborts. Events are projected one at a time so each session's turns keep their order.
 */
export function observeAllSessions(
  options: MiniAppAgentSessionReadOptions,
  input: { readonly signal: AbortSignal; readonly onEvent: EmitEvent },
): Promise<void> {
  const { signal } = input;
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let open = true;
    let tail = Promise.resolve();
    const sink = eventSink(options, input.onEvent, () => open);
    const deliver: EmitEvent = (event) => sink([event]);
    const unsubscribe = options.eventBus.subscribe({
      next(event) {
        if (!open || !isLifecycleEvent(event)) return;
        tail = projectAfter(tail, () => projectLifecycle(options, event, deliver));
      },
    });
    signal.addEventListener(
      'abort',
      () => {
        open = false;
        unsubscribe();
        resolve();
      },
      { once: true },
    );
  });
}

async function projectAfter(previous: Promise<void>, next: () => Promise<void>): Promise<void> {
  await previous;
  await next();
}

/** The terminal a global terminal event reports; `session.error` carries its error source. */
function lifecycleTerminal(
  event: Exclude<LifecycleEvent, { type: 'session.start' }>,
): MiniAppAgentTurnTerminal {
  if (event.type === 'session.finish') return { status: 'finished' };
  if (event.type === 'session.abort') return { status: 'aborted' };
  return (
    readTurnTerminal({ status: 'failed', errorSource: event.payload.errorSource }) ?? {
      status: 'aborted',
    }
  );
}

async function projectLifecycle(
  options: MiniAppAgentSessionReadOptions,
  event: LifecycleEvent,
  deliver: EmitEvent,
): Promise<void> {
  const { sessionId, turnId } = event.payload;
  if (!turnId) return;
  try {
    const record = await options.repository.get(sessionId);
    if (!record || !isListed(record)) return;
    const titled = record.title ? { title: record.title } : {};
    if (event.type === 'session.start') {
      const model = modelSelectionFromRecord(record);
      deliver({ type: 'turn.started', sessionId, turnId, ...(model ? { model } : {}), ...titled });
      return;
    }
    await deliverTerminal(
      options,
      { sessionId, turnId, titled },
      lifecycleTerminal(event),
      deliver,
    );
  } catch (error) {
    options.logger.warn(
      {
        stage: 'observe-lifecycle',
        sessionId,
        turnId,
        eventType: event.type,
        ...errorFields(error),
      },
      'Mini App Agent session observer could not project an event',
    );
  }
}

async function deliverTerminal(
  options: MiniAppAgentSessionReadOptions,
  turn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly titled: { readonly title?: string };
  },
  terminal: MiniAppAgentTurnTerminal,
  deliver: EmitEvent,
): Promise<void> {
  const { sessionId, turnId, titled } = turn;
  const text = await readFinalText(options, sessionId, turnId, terminal);
  if (text) deliver({ type: 'message.committed', sessionId, turnId, text, ...titled });
  deliver({
    type: 'turn.finished',
    sessionId,
    turnId,
    ...terminal,
    ...(text ? { text } : {}),
    ...titled,
  });
}

const STOPPED = Symbol('stopped');

/**
 * Follows every turn of one session until `signal` aborts or its stream ends (the session
 * was deleted or the runtime is closing). Each resume iterator closes on a turn terminal, so
 * the next turn is picked up by resuming from that terminal's cursor. Every read races the
 * signal, and nothing is delivered once it aborted.
 */
export async function observeOneSession(
  options: MiniAppAgentSessionReadOptions,
  input: { readonly sessionId: string; readonly signal: AbortSignal; readonly onEvent: EmitEvent },
): Promise<void> {
  if (input.signal.aborted) return;
  const follower = createSessionFollower(options, input);
  try {
    if (!(await follower.stillExists())) return;
    for (;;) {
      const frame = await follower.next();
      if (!frame || !(await follower.handle(frame))) return;
    }
  } finally {
    await follower.close();
  }
}

type TurnProjection = {
  readonly turnId: string;
  readonly projector: MiniAppAgentFrameProjector<MiniAppAgentObservedEvent>;
};

/** One single-session subscription: the resume iterator, the turn it is in, and the stop race. */
function createSessionFollower(
  options: MiniAppAgentSessionReadOptions,
  input: { readonly sessionId: string; readonly signal: AbortSignal; readonly onEvent: EmitEvent },
) {
  const { sessionId, signal } = input;
  const stopped = stopPromise(signal);
  const untilStopped = <T>(work: Promise<T>): Promise<T | typeof STOPPED> =>
    Promise.race([work, stopped.promise]);
  const deliver = eventSink(options, input.onEvent, () => !signal.aborted);
  const resume = (afterCursor: string | undefined) =>
    options.stream.resume({
      sessionId,
      ...(afterCursor ? { afterCursor } : {}),
      waitForTerminal: true,
    });
  let source = resume(undefined);
  let pending: Promise<IteratorResult<SessionFrame>> | undefined;
  let turn: TurnProjection | undefined;
  // Checked after each resume: resuming a deleted session would wait forever, while a session
  // deleted after the check ends the iterator just opened.
  const stillExists = async () => (await untilStopped(sessionExists(options, sessionId))) === true;
  const reopen = async (afterCursor: string | undefined): Promise<boolean> => {
    await source.return?.();
    pending = undefined;
    turn = undefined;
    source = resume(afterCursor);
    return stillExists();
  };
  /** The turn a frame belongs to; the model is read as the turn starts (a run may switch it). */
  const enterTurn = async (turnId: string): Promise<TurnProjection | undefined> => {
    if (turn?.turnId === turnId) return turn;
    const model = await untilStopped(readSessionModel(options, sessionId));
    if (model === STOPPED) return undefined;
    turn = { turnId, projector: createFrameProjector(sessionId, turnId, model) };
    return turn;
  };
  return {
    stillExists,
    /** The next frame; undefined once stopped or the stream ended. */
    async next(): Promise<SessionFrame | undefined> {
      pending ??= source.next();
      const next = await untilStopped(pending);
      pending = undefined;
      return next === STOPPED || next.done ? undefined : next.value;
    },
    /** False once the subscription is over. */
    async handle(frame: SessionFrame): Promise<boolean> {
      if (frame.kind === 'resync-required') return reopen(undefined);
      if (frame.turnId === undefined) return true;
      const current = await enterTurn(frame.turnId);
      if (!current) return false;
      if (frame.kind !== 'turn-terminal') {
        deliver(current.projector.project(frame));
        return true;
      }
      const finished = await untilStopped(
        readTurnFinished(options, sessionId, current.turnId, frame.data),
      );
      if (finished === STOPPED) return false;
      if (finished) deliver([finished]);
      return reopen(frame.cursor);
    },
    async close(): Promise<void> {
      stopped.dispose();
      await source.return?.();
    },
  };
}

/** A failed lookup counts as present: the stream itself ends if the session is gone. */
async function sessionExists(
  options: MiniAppAgentSessionReadOptions,
  sessionId: string,
): Promise<boolean> {
  try {
    return (await options.repository.get(sessionId)) !== undefined;
  } catch (error) {
    options.logger.warn(
      { stage: 'observe-session', sessionId, ...errorFields(error) },
      'Mini App Agent session observer could not confirm the session',
    );
    return true;
  }
}

/** The session's current model; undefined when it cannot be read, so `turn.started` omits it. */
async function readSessionModel(
  options: MiniAppAgentSessionReadOptions,
  sessionId: string,
): Promise<MiniAppAgentModelSelection | undefined> {
  try {
    const record = await options.repository.get(sessionId);
    return record ? modelSelectionFromRecord(record) : undefined;
  } catch (error) {
    options.logger.warn(
      { stage: 'observe-model', sessionId, ...errorFields(error) },
      'Mini App Agent session observer could not read the session model',
    );
    return undefined;
  }
}

/** `turn.finished` with the final reply of a finished turn; undefined for unknown terminal data. */
async function readTurnFinished(
  options: MiniAppAgentSessionReadOptions,
  sessionId: string,
  turnId: string,
  data: unknown,
): Promise<MiniAppAgentObservedEvent | undefined> {
  const terminal = readTurnTerminal(data);
  if (!terminal) return undefined;
  const text = await readFinalText(options, sessionId, turnId, terminal);
  return { type: 'turn.finished', sessionId, turnId, ...terminal, ...(text ? { text } : {}) };
}

/**
 * The final reply of a finished turn; nothing for other outcomes. The reply is optional: a failed
 * read still lets the turn finish, just without text.
 */
async function readFinalText(
  options: MiniAppAgentSessionReadOptions,
  sessionId: string,
  turnId: string,
  terminal: MiniAppAgentTurnTerminal,
): Promise<string | undefined> {
  if (terminal.status !== 'finished') return undefined;
  try {
    return finalAssistantText(await options.messages.listTurn(sessionId, turnId));
  } catch (error) {
    options.logger.warn(
      { stage: 'observe-final-text', sessionId, turnId, ...errorFields(error) },
      'Mini App Agent session observer could not read the final reply',
    );
    return undefined;
  }
}

function stopPromise(signal: AbortSignal): {
  readonly promise: Promise<typeof STOPPED>;
  dispose(): void;
} {
  let onAbort: () => void = () => undefined;
  const promise = new Promise<typeof STOPPED>((resolve) => {
    onAbort = () => resolve(STOPPED);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/**
 * Delivers events while `isOpen()`. A subscriber failure never ends the subscription; the first
 * one is logged so a broken handler is visible on the Host.
 */
function eventSink(
  options: MiniAppAgentSessionReadOptions,
  onEvent: EmitEvent,
  isOpen: () => boolean,
): (events: readonly MiniAppAgentObservedEvent[]) => void {
  let reported = false;
  return (events) => {
    for (const event of events) {
      if (!isOpen()) return;
      try {
        onEvent(event);
      } catch (error) {
        if (reported) continue;
        reported = true;
        options.logger.warn(
          { stage: 'observe-deliver', sessionId: event.sessionId, ...errorFields(error) },
          'Mini App Agent session observer subscriber threw; later failures are not logged',
        );
      }
    }
  };
}

function errorFields(error: unknown): { readonly errorName: string; readonly error: string } {
  return error instanceof Error
    ? { errorName: error.name, error: error.message }
    : { errorName: typeof error, error: String(error) };
}

import type { AskQuestionnaireRequest } from '@mavis/shared/questionnaire';

import type {
  DisplayMessageRecord,
  ResumeSessionInput,
  SessionFrame,
  SessionRecord,
} from '../../../session-system/index.js';
import type { AbortTurnResult, TurnService } from '../../../turn-system/index.js';
import {
  MiniAppAgentError,
  type MiniAppAgentModelSelection,
  type MiniAppAgentRunEvent,
  type MiniAppAgentRunResult,
  type MiniAppAgentSessionPorts,
  type MiniAppSessionRunEvent,
} from '../contracts.js';
import { createFrameProjector, finalAssistantText, readTurnTerminal } from './projection.js';

/** Following one Mini App Agent turn on the session stream, shared by `runTurn` and `answerQuestion`. */
export interface TurnFollowPorts {
  readonly turns: Pick<TurnService, 'abort'>;
  readonly stream: {
    resume(input: ResumeSessionInput): AsyncIterableIterator<SessionFrame>;
  };
  readonly messages: {
    listTurn(sessionId: string, turnId: string): Promise<readonly DisplayMessageRecord[]>;
  };
  readonly repository: {
    get(sessionId: string): Promise<Pick<SessionRecord, 'agentName'> | undefined>;
  };
  readonly questionnaires: {
    getPending(input: {
      agentName: string;
      sessionId: string;
    }): Promise<AskQuestionnaireRequest | undefined>;
  };
  readonly logger: {
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

export type RunTurnInput = Parameters<MiniAppAgentSessionPorts['runTurn']>[0];
export type RunTurnResult = Omit<MiniAppAgentRunResult, 'sessionId'>;
export type PendingQuestion = NonNullable<MiniAppAgentRunResult['pendingQuestion']>;

/** A failure before anything was dispatched: nothing ran, so the caller may retry. */
export async function beforeDispatch<T>(
  options: TurnFollowPorts,
  context: { readonly stage: string; readonly sessionId: string; readonly requestId?: string },
  lookup: () => Promise<T>,
): Promise<T> {
  try {
    return await lookup();
  } catch (error) {
    if (error instanceof MiniAppAgentError) throw error;
    options.logger.warn(
      { ...context, ...errorFields(error) },
      'Mini App Agent lookup failed before dispatch',
    );
    throw new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent session is unavailable', true);
  }
}

/** Unknown outcome: something may have run or been recorded, so a blind retry is not safe. */
export function outcomeUnknown(message: string): MiniAppAgentError {
  return new MiniAppAgentError('AGENT_OUTCOME_UNKNOWN', message);
}

export function errorFields(error: unknown): {
  readonly errorName: string;
  readonly error: string;
} {
  return error instanceof Error
    ? { errorName: error.name, error: error.message }
    : { errorName: typeof error, error: String(error) };
}

/** What a followed turn reports: a Mini App session's run, or a `session.run` in a user's session. */
export type FollowEvent = MiniAppAgentRunEvent | MiniAppSessionRunEvent;

/** What following one turn needs from any entry (`runTurn` / `answerQuestion` / `runHostTurn`). */
export interface FollowInput {
  readonly sessionId: string;
  /**
   * Read before dispatch; reported on `turn.started` and the result. Only a user's session
   * (`runHostTurn`) may leave it unknown.
   */
  readonly model: MiniAppAgentModelSelection | undefined;
  readonly onEvent?: (event: FollowEvent) => void;
  /** The call's cancel; stops the turn the call opened. */
  readonly signal?: AbortSignal;
  /** `runHostTurn`: the caller went away; the followed turn keeps running. */
  readonly detachSignal?: AbortSignal;
  /**
   * `runHostTurn`: the turn is in a user's session, whose questionnaires the Host UI answers;
   * it is never looked up, and the turn is never stopped for losing sight of it.
   */
  readonly includePendingQuestion?: false;
}

/** The caller went away without cancelling: the call ends, the turn it followed does not. */
export function detachedOnly(input: Pick<FollowInput, 'signal' | 'detachSignal'>): boolean {
  return input.detachSignal?.aborted === true && input.signal?.aborted !== true;
}

/**
 * The caller went away after its text reached a turn. Not `REQUEST_CANCELLED`: the text was
 * delivered and keeps running, so a caller still listening must not send it again blindly.
 */
export function detachedError(): MiniAppAgentError {
  return outcomeUnknown(
    'Mini App session run was detached after its text was delivered; its turn keeps running in the session',
  );
}

/** The rows a frame commits, from a live commit or a replayed durable message. */
export function committedRows(frame: SessionFrame): readonly unknown[] {
  if (frame.kind === 'durable-message') return [frame.data];
  if (frame.kind !== 'message-committed') return [];
  const rows = readField(frame.data, 'messages');
  return Array.isArray(rows) ? rows : [];
}

/** The live resume iterator; replaced when a stale terminal forces a re-resume. */
export interface FrameSource {
  current: AsyncIterableIterator<SessionFrame>;
  /** A read that lost a race (cancel / timeout); the next read takes its frame. */
  pending?: Promise<IteratorResult<SessionFrame>>;
}

/** Reads the next frame unless `stop` settles first; an unread frame stays for the next read. */
export async function read<TStop extends symbol>(
  source: FrameSource,
  stop: Promise<TStop>,
): Promise<IteratorResult<SessionFrame> | TStop> {
  source.pending ??= source.current.next();
  const result = await Promise.race([source.pending, stop]);
  if (typeof result !== 'symbol') source.pending = undefined;
  return result;
}

export interface FollowedTurn {
  readonly source: FrameSource;
  readonly turnId: string;
  readonly aborted: Promise<typeof ABORTED>;
  /** Before the turn was requested; only questionnaires created since belong to it. */
  readonly startedAtMs: number;
}

/** How long a cancelled run waits for its own terminal so the session is idle afterwards. */
export const ABORT_SETTLE_TIMEOUT_MS = 15_000;

/** Opens the session stream and the abort watch for one run; both are released when it settles. */
export async function withTurnStream(
  options: TurnFollowPorts,
  input: { readonly sessionId: string; readonly signal?: AbortSignal },
  follow: (source: FrameSource, aborted: Promise<typeof ABORTED>) => Promise<RunTurnResult>,
): Promise<RunTurnResult> {
  const source: FrameSource = {
    current: options.stream.resume({ sessionId: input.sessionId, waitForTerminal: true }),
  };
  const aborted = abortPromise(input.signal);
  try {
    return await follow(source, aborted.promise);
  } finally {
    aborted.dispose();
    await source.current.return?.();
  }
}

export async function pendingQuestionOf(
  options: TurnFollowPorts,
  agentName: string,
  sessionId: string,
): Promise<PendingQuestion | undefined> {
  const request = await options.questionnaires.getPending({ agentName, sessionId });
  return request
    ? { requestId: request.id, mode: request.mode ?? 'questionnaire', request }
    : undefined;
}

export async function followOwnedTurn(
  options: TurnFollowPorts,
  input: FollowInput,
  run: FollowedTurn,
): Promise<RunTurnResult> {
  try {
    return await followTurn(options, input, run);
  } catch (error) {
    // A Mini App Agent error here is raised after the turn ended or after its abort was
    // requested; anything else means the dispatched turn is no longer observed, so do not
    // leave it running without a caller. A turn of a user's session is the user's: losing
    // sight of it leaves its outcome unknown, never stops it.
    if (!(error instanceof MiniAppAgentError)) {
      if (input.includePendingQuestion === false) {
        options.logger.warn(
          {
            stage: 'follow-host-turn',
            sessionId: input.sessionId,
            turnId: run.turnId,
            ...errorFields(error),
          },
          'Mini App session run lost sight of its turn',
        );
        throw outcomeUnknown('Mini App session run lost sight of its turn');
      }
      await abortQuietly(options, input.sessionId, run.turnId);
    }
    throw error;
  }
}

export async function abortQuietly(
  options: TurnFollowPorts,
  sessionId: string,
  turnId: string,
  reason = 'miniapp-stream-lost',
): Promise<void> {
  try {
    await options.turns.abort({ sessionId, turnId, reason });
  } catch (error) {
    // Best effort; the original failure is what the caller sees.
    options.logger.warn(
      { stage: 'abort-unobserved-turn', sessionId, turnId, ...errorFields(error) },
      'Mini App Agent could not abort a turn it no longer observes',
    );
  }
}

export function rejectedTurn(): MiniAppAgentError {
  return new MiniAppAgentError('AGENT_UNAVAILABLE', 'Mini App Agent turn was rejected', true);
}

/**
 * A delivery the caller no longer admits. Named `AbortError` so the turn system projects the
 * withdrawn turn as aborted, not failed; the caller sees the refusal itself.
 */
class DeliveryWithdrawnError extends Error {
  override readonly name = 'AbortError';

  constructor(readonly refusal: unknown) {
    super('Mini App Agent delivery was withdrawn');
  }
}

/**
 * The gateway's last check as the TurnService `preDelivery` hook, which runs right before the
 * text reaches a turn, after every await inside the steer / submit; a throw withdraws it.
 * Stays synchronous when `recheckTarget` is absent so `agent.run` never yields before register.
 */
export function preDeliveryCheck(
  beforeDelivery: (() => void) | undefined,
  recheckTarget?: () => Promise<void>,
): {
  readonly preDelivery?: { accept(): void | Promise<void> };
} {
  if (!beforeDelivery && !recheckTarget) return {};
  return {
    preDelivery: {
      accept: () => {
        runBeforeDelivery(beforeDelivery);
        if (!recheckTarget) return;
        return recheckBeforeDelivery(recheckTarget, beforeDelivery);
      },
    },
  };
}

function runBeforeDelivery(beforeDelivery: (() => void) | undefined): void {
  try {
    beforeDelivery?.();
  } catch (error) {
    throw new DeliveryWithdrawnError(error);
  }
}

async function recheckBeforeDelivery(
  recheckTarget: () => Promise<void>,
  beforeDelivery: (() => void) | undefined,
): Promise<void> {
  try {
    await recheckTarget();
  } catch (error) {
    throw new DeliveryWithdrawnError(error);
  }
  runBeforeDelivery(beforeDelivery);
}

/** Runs one steer / submit; a withdrawn delivery rejects with the gateway's refusal itself. */
export async function deliverChecked<T>(deliver: () => Promise<T>): Promise<T> {
  try {
    return await deliver();
  } catch (error) {
    if (error instanceof DeliveryWithdrawnError) throw error.refusal;
    throw error;
  }
}

async function followTurn(
  options: TurnFollowPorts,
  input: FollowInput,
  run: FollowedTurn,
): Promise<RunTurnResult> {
  const { sessionId } = input;
  const { source, turnId } = run;
  const projector = createFrameProjector(sessionId, turnId, input.model);
  for (;;) {
    const next = await read(source, run.aborted);
    if (next === ABORTED) {
      if (detachedOnly(input)) throw detachedError();
      const abort = await options.turns.abort({
        sessionId,
        turnId,
        reason: 'miniapp-cancelled',
      });
      const terminal = await settleAbortedTurn(options, sessionId, source, turnId);
      return finish(input, confirmCancelled(options, { sessionId, turnId, abort, terminal }));
    }
    if (next.done) throw new Error('Session stream ended before the Mini App Agent turn terminal');
    const frame = next.value;
    // Frames without a turnId are session-level; frames of other turns are not this run's.
    if (frame.turnId !== undefined && frame.turnId !== turnId) {
      await resumeAfterStaleTerminal(options, sessionId, source, frame);
      continue;
    }
    if (frame.kind === 'turn-terminal') {
      return settleTerminal(options, input, run, frame.data);
    }
    emit(input.onEvent, projector.project(frame));
  }
}

/**
 * The resume iterator closes on any turn-terminal; a stale one from an earlier turn must not
 * end this run, so continue from its cursor (the ring replays what followed).
 */
export async function resumeAfterStaleTerminal(
  options: TurnFollowPorts,
  sessionId: string,
  source: FrameSource,
  frame: SessionFrame,
): Promise<void> {
  if (frame.kind !== 'turn-terminal' || !frame.cursor) return;
  await source.current.return?.();
  source.current = options.stream.resume({
    sessionId,
    afterCursor: frame.cursor,
    waitForTerminal: true,
  });
}

/** A turn that ended on a questionnaire it raised reports it before `turn.finished`. */
async function settleTerminal(
  options: TurnFollowPorts,
  input: FollowInput,
  run: FollowedTurn,
  data: unknown,
): Promise<RunTurnResult> {
  const { sessionId } = input;
  const { turnId } = run;
  const result = await terminalResult(options, sessionId, turnId, data);
  if (result.status === 'aborted' || input.includePendingQuestion === false) {
    return finish(input, result);
  }
  let question: PendingQuestion | undefined;
  try {
    question = await findPendingQuestion(options, input, run);
  } catch (error) {
    options.logger.warn(
      { stage: 'pending-question-lookup', sessionId, turnId, ...errorFields(error) },
      'Mini App Agent pending questionnaire lookup failed',
    );
    // The turn did end: deliver its terminal, but not as proof that nothing is pending.
    finish(input, result);
    throw outcomeUnknown(
      'The Agent turn ended, but whether a question is pending could not be determined; ' +
        'inspect the session, then continue with run({ sessionId }) or answer',
    );
  }
  if (!question) return finish(input, result);
  emit(input.onEvent, [
    {
      type: 'question.requested',
      sessionId,
      turnId,
      requestId: question.requestId,
      mode: question.mode,
      request: question.request,
    },
  ]);
  return finish(input, { ...result, pendingQuestion: question });
}

/**
 * Only a questionnaire created during this turn is its question; an older one left unanswered
 * is not re-reported.
 */
async function findPendingQuestion(
  options: TurnFollowPorts,
  input: FollowInput,
  run: FollowedTurn,
): Promise<PendingQuestion | undefined> {
  const { sessionId } = input;
  const agentName = (await options.repository.get(sessionId))?.agentName;
  const question = agentName ? await pendingQuestionOf(options, agentName, sessionId) : undefined;
  const createdAt = question?.request.createdAt;
  return createdAt === undefined || createdAt >= run.startedAtMs ? question : undefined;
}

export type TurnFrame = SessionFrame & { readonly turnId: string };

/** Reads until the first turn-scoped frame, or the `stop` symbol; session-level frames have no turn. */
export async function nextTurnFrame<TStop extends symbol>(
  source: FrameSource,
  stop: Promise<TStop>,
): Promise<TurnFrame | TStop> {
  for (;;) {
    const next = await read(source, stop);
    if (typeof next === 'symbol') return next;
    if (next.done) throw new Error('Session stream ended before the Mini App Agent turn started');
    const frame = next.value;
    if (frame.turnId !== undefined) return { ...frame, turnId: frame.turnId };
  }
}

/** The terminal frame a cancelled run saw for its turn; `status` is as the frame carried it. */
interface ObservedTerminal {
  readonly status: string | undefined;
}

/**
 * A cancel is reported `aborted` only when the runtime acknowledged the abort or the turn's
 * own `aborted` terminal was seen. A timeout, an ended stream, or a turn that was no longer
 * running (it may have finished on its own) does not prove the abort.
 */
export function confirmCancelled(
  options: TurnFollowPorts,
  cancel: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly abort?: AbortTurnResult;
    readonly terminal: ObservedTerminal | undefined;
  },
): RunTurnResult {
  const { sessionId, turnId, abort, terminal } = cancel;
  if (abort?.status === 'aborted' || terminal?.status === 'aborted') {
    return { turnId, status: 'aborted' };
  }
  options.logger.warn(
    {
      stage: 'cancel-confirmation',
      sessionId,
      turnId,
      abortStatus: abort?.status ?? 'not-requested',
      terminalStatus: terminal ? (terminal.status ?? 'missing') : 'not-observed',
    },
    'Mini App Agent cancel was not confirmed',
  );
  const observed = terminal?.status;
  throw outcomeUnknown(
    observed === undefined
      ? 'Mini App Agent run was cancelled but the abort was not confirmed'
      : `Mini App Agent run was cancelled but the turn ended on its own first (terminal status: ${observed}); inspect the session before continuing`,
  );
}

export function prepend(
  frame: SessionFrame,
  rest: AsyncIterableIterator<SessionFrame>,
): AsyncIterableIterator<SessionFrame> {
  let head: SessionFrame | undefined = frame;
  const iterator: AsyncIterableIterator<SessionFrame> = {
    [Symbol.asyncIterator]: () => iterator,
    next() {
      if (!head) return rest.next();
      const value = head;
      head = undefined;
      return Promise.resolve({ done: false, value });
    },
    return: () => rest.return?.() ?? Promise.resolve({ done: true, value: undefined }),
  };
  return iterator;
}

/**
 * Waits (bounded) for the aborted turn's own terminal so a follow-up run finds the session
 * idle; undefined when it was not seen (timeout or the stream ended).
 */
export async function settleAbortedTurn(
  options: TurnFollowPorts,
  sessionId: string,
  source: FrameSource,
  turnId: string,
): Promise<ObservedTerminal | undefined> {
  const deadline = timeoutPromise(ABORT_SETTLE_TIMEOUT_MS);
  try {
    for (;;) {
      const next = await read(source, deadline.promise);
      if (next === TIMED_OUT || next.done) return undefined;
      if (next.value.kind === 'turn-terminal' && next.value.turnId === turnId) {
        return { status: readString(next.value.data, 'status') };
      }
      if (next.value.turnId !== turnId) {
        await resumeAfterStaleTerminal(options, sessionId, source, next.value);
      }
    }
  } finally {
    deadline.dispose();
  }
}

export const TIMED_OUT = Symbol('timed-out');

export function timeoutPromise(ms: number): {
  readonly promise: Promise<typeof TIMED_OUT>;
  dispose(): void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return { promise, dispose: () => clearTimeout(timer) };
}

export const ABORTED = Symbol('aborted');

function abortPromise(signal: AbortSignal | undefined): {
  readonly promise: Promise<typeof ABORTED>;
  dispose(): void;
} {
  if (!signal) return { promise: new Promise(() => undefined), dispose: () => undefined };
  let onAbort: () => void = () => undefined;
  const promise = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => resolve(ABORTED);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/**
 * The final event carries the settled result, so it is emitted only once that result exists;
 * a result without a turn (nothing ran) has no `turn.finished`.
 */
export function finish(input: FollowInput, result: RunTurnResult): RunTurnResult {
  if (result.turnId === undefined) return result;
  const reported = { ...result, ...(input.model ? { model: input.model } : {}) };
  emit(input.onEvent, [
    {
      type: 'turn.finished',
      sessionId: input.sessionId,
      turnId: result.turnId,
      status: result.status,
      ...(result.text === undefined ? {} : { text: result.text }),
      ...(result.error ? { error: result.error } : {}),
    },
  ]);
  return reported;
}

export function emit(
  onEvent: ((event: FollowEvent) => void) | undefined,
  events: readonly FollowEvent[],
): void {
  if (!onEvent) return;
  for (const event of events) {
    try {
      onEvent(event);
    } catch {
      // A listener failure must not break the run.
    }
  }
}

async function terminalResult(
  options: TurnFollowPorts,
  sessionId: string,
  turnId: string,
  data: unknown,
): Promise<RunTurnResult> {
  const terminal = readTurnTerminal(data);
  if (!terminal) {
    // Malformed terminal data says nothing about how the turn ended.
    options.logger.warn(
      {
        stage: 'turn-terminal',
        sessionId,
        turnId,
        terminalStatus: readField(data, 'status') ?? null,
      },
      'Mini App Agent turn terminal has no known status',
    );
    throw outcomeUnknown('Mini App Agent turn ended with an unreadable result');
  }
  if (terminal.status !== 'finished') return { turnId, ...terminal };
  const text = finalAssistantText(await options.messages.listTurn(sessionId, turnId));
  return { turnId, status: 'finished', ...(text ? { text } : {}) };
}

export function readString(value: unknown, key: string): string | undefined {
  const field = readField(value, key);
  return typeof field === 'string' ? field : undefined;
}

export function readNumber(value: unknown, key: string): number | undefined {
  const field = readField(value, key);
  return typeof field === 'number' ? field : undefined;
}

export function readField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as Record<string, unknown>)[key];
}

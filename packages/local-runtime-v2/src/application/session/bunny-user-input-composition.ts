import type {
  BunnyInbox,
  BunnyInboxFaultHooks,
  BunnyInboxOutcome,
} from '../../service/bunny-inbox/index.js';
import {
  USER_INPUT_KINDS,
  hearStartedTurns,
  type UserInputInbox,
  type UserInputKind,
  type UserInputSubmission,
} from '../../service/session-system/index.js';
import { ApplicationError, turnAdmissionError } from '../conversation/errors.js';

/** One attempt is a write and a wait of up to this long for the Worker to start (spec 5.3). */
const ATTEMPT_MS = 1_000;
/** Attempts per submission, their starts {@link ATTEMPT_MS} apart (spec 5.3). */
const ATTEMPTS = 4;

/** How the wait for the Worker ended: started at the first or a later attempt, bypassed, or stopped. */
type UserInputTake = 'once' | 'retried' | 'bypassed' | 'stopped';

/** The Worker never started a submission in time: its entry ran it itself (spec 5.3). */
/** @internal Exported only for focused tests. */
export class BunnyUserInputBypassedError extends Error {
  override readonly name = 'BunnyUserInputBypassedError';
  readonly code = 'bunny_user_input_bypassed';
  constructor(
    readonly kind: UserInputKind,
    readonly reason: 'nobody_took_it' | 'write_failed',
  ) {
    super(`Bunny inbox did not start a ${kind} in time (${reason}); its entry ran it itself`);
  }
}

/**
 * What the test fault fails a handed-over entry with (verify S06): a Turn admission error the
 * transports already map, so the submitter's answer shows it as it is.
 */
function entryFault(type: string): Error {
  const message = `Bunny inbox test fault: the ${type} entry fails`;
  const known = turnAdmissionError('policy:turn-abort:pre-admission');
  return known ? new ApplicationError(known.status, known.key, message) : new Error(message);
}

/** The Session was stopped before this input started: it never starts (spec 5). */
function stopError(): Error {
  const message = 'The Session was stopped before this user input started';
  const known = turnAdmissionError('policy:turn-abort:pre-admission');
  return known ? new ApplicationError(known.status, known.key, message) : new Error(message);
}

/** A user input whose writer is gone: it is ended, never run (spec 5.6). */
class BunnyUserInputWriterGoneError extends Error {
  override readonly name = 'BunnyUserInputWriterGoneError';
  constructor() {
    super('The entry that wrote this user input is gone; it is not run again');
  }
}

/** The relay's observability; nothing it does may change what the relay does. */
export interface BunnyUserInputTelemetry {
  /**
   * The entry running for user input it received at `receivedAtMs` started this Turn with it, or
   * queued it to run as this Turn (the first-word wait, spec 8.2): once per Turn and entry.
   */
  startedTurn(turn: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly receivedAtMs: number;
  }): void;
  /** One per submission: how the Worker took it and how long the entry waited for that. */
  taken(kind: UserInputKind, take: UserInputTake, waitedMs: number): void;
  /** A write failed, or the entry ran the input itself. */
  failure(error: unknown): void;
}

export interface BunnyUserInputInboxInput {
  readonly inbox: Pick<BunnyInbox, 'append' | 'find' | 'bypass' | 'register'>;
  /** Whether the Session is a coordinator's main conversation, answered from memory. */
  readonly accepts: (sessionId: string) => boolean;
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  readonly telemetry?: BunnyUserInputTelemetry;
  /** Test faults (verify-archon G3); absent in production builds. */
  readonly fault?: Pick<BunnyInboxFaultHooks, 'failsEntry'>;
  /** @internal Test seams: the attempt budget and the clock. */
  readonly attemptMs?: number;
  readonly attempts?: number;
  readonly nowMs?: () => number;
}

/** The rest of one entry: run at most once, whoever starts it first. */
interface EntryRun {
  /** True once the Worker or the entry started it. */
  started(): boolean;
  /** True when the Worker started it. */
  byWorker(): boolean;
  /** Settles when it starts. */
  readonly starting: Promise<void>;
  /** Starts it if nothing did yet, `before` first; its value or error. */
  start(by?: 'worker', before?: () => void): Promise<unknown>;
  /**
   * The Session was stopped before anything started it: it never runs and hands `error` back
   * instead. False once it started, in which case it ends as usual.
   */
  stop(error: Error): boolean;
  /** True once the Session's stop ended it unstarted. */
  stopped(): boolean;
  /** The Sessions this input targets. */
  readonly sessions: ReadonlySet<string>;
  /** The keys of its rows. */
  readonly keys: readonly string[];
}

/**
 * The user's own input to a coordinator's main conversation, run by the inbox's Worker (spec 5).
 *
 * The entry writes one row per submission and hands over the rest of itself as a function; the
 * Worker runs that function in the Session's order and the entry gets its value or error back as
 * if it ran it itself. A function that throws is not tried again: the error is its answer, and the
 * row ends done. Each attempt writes the rows and waits up to a second for the Worker to start;
 * attempt starts are a second apart, four in all, a failed write counting as one. Once the Worker
 * started, the entry waits for it to finish. When it never started, a row still pending is marked
 * bypassed — a conditional write that loses to a start in the same instant — and the entry runs
 * the function itself. Either way the function runs exactly once. A row whose writer is gone (one
 * left open by an earlier process) is ended without running anything.
 */
export function composeBunnyUserInputInbox(input: BunnyUserInputInboxInput): UserInputInbox {
  const attemptMs = input.attemptMs ?? ATTEMPT_MS;
  const attempts = input.attempts ?? ATTEMPTS;
  const nowMs = input.nowMs ?? (() => Date.now());
  /** The functions entries in this process handed over, by the key of each of their rows. */
  const runs = new Map<string, EntryRun>();

  for (const type of USER_INPUT_KINDS)
    input.inbox.register(type, {
      process: async (events) => {
        const outcomes: BunnyInboxOutcome[] = [];
        for (const event of events) {
          const run = runs.get(event.dedupeKey);
          if (!run) {
            outcomes.push({ kind: 'failed', error: new BunnyUserInputWriterGoneError() });
            continue;
          }
          try {
            await run.start('worker', () => {
              if (input.fault?.failsEntry(event.type)) throw entryFault(event.type);
            });
          } catch {
            // The entry hears the error; the row is done either way (spec 3.6).
          }
          runs.delete(event.dedupeKey);
          outcomes.push({ kind: 'done' });
        }
        return outcomes;
      },
    });

  /** Writes one row; false when it could not be written or is already ended. */
  const write = (submission: UserInputSubmission): boolean => {
    try {
      const event =
        input.inbox.append({
          type: submission.kind,
          producer: 'user',
          targetSessionId: submission.targetSessionId,
          dedupeKey: submission.dedupeKey,
          payload: submission.payload,
        }) ?? input.inbox.find(submission.dedupeKey);
      return event !== undefined;
    } catch (error) {
      report(input, (telemetry) => telemetry.failure(error));
      return false;
    }
  };

  const port: UserInputInbox = {
    accepts: (sessionId) => input.accepts(sessionId),
    stop: (sessionId) => stopSession(input, runs, sessionId),
    async run<T>(submissions: readonly UserInputSubmission[], entry: () => Promise<T>) {
      // An item another entry of this process still runs (a repeat of the same request) already
      // has its row; the rest of a batch each get theirs (spec 2.5). A submission with nothing
      // new goes its own way, as it did before there was an inbox.
      const mine = submissions.filter(
        (submission) =>
          input.accepts(submission.targetSessionId) && !runs.has(submission.dedupeKey),
      );
      if (mine.length === 0) return entry();
      const heard = startedTurns(input, mine, nowMs());
      const run = entryRun(() => hearStartedTurns(heard, entry), mine);
      for (const submission of mine) runs.set(submission.dedupeKey, run);
      try {
        const unwritten = await handOver(input, mine, run, { write, attemptMs, attempts, nowMs });
        // A row never written is never handed out: nothing waits for it.
        release(runs, unwritten, run);
        // Started by the Worker: its run, awaited to its end. Not started: the entry's own, once.
        return (await run.start()) as T;
      } finally {
        // Rows of a run the Worker started are let go as the Worker ends each of them.
        if (!run.byWorker()) release(runs, mine, run);
      }
    },
  };
  return port;
}

/**
 * A Session was stopped: the input still waiting for the Worker never starts, and its submitter
 * hears the stop as one sent to a Turn not yet registered does (spec 5). Its row is never handed
 * out. Input the entry took after the stop runs as always; a Turn already running is the stop's
 * own to end.
 */
function stopSession(
  input: BunnyUserInputInboxInput,
  runs: ReadonlyMap<string, EntryRun>,
  sessionId: string,
): void {
  const stopped = new Set<EntryRun>();
  for (const run of runs.values()) {
    if (!run.sessions.has(sessionId) || stopped.has(run)) continue;
    stopped.add(run);
    if (run.stop(stopError())) neverHandOut(input, run.keys);
  }
}

/**
 * Hears the Turns the entry reports for its submissions' Sessions, each once, as started by input
 * received at `receivedAtMs`: the wait for the Worker counts in the first-word wait (spec 8.2).
 */
function startedTurns(
  input: BunnyUserInputInboxInput,
  mine: readonly UserInputSubmission[],
  receivedAtMs: number,
): (sessionId: string, turnId: string) => void {
  const sessions = new Set(
    mine
      .filter((submission) => !ended(input, submission))
      .map((submission) => submission.targetSessionId),
  );
  const heard = new Set<string>();
  return (sessionId, turnId) => {
    const key = `${sessionId}\0${turnId}`;
    if (!sessions.has(sessionId) || heard.has(key)) return;
    heard.add(key);
    report(input, (telemetry) => telemetry.startedTurn({ sessionId, turnId, receivedAtMs }));
  };
}

/**
 * Writes the submissions and waits for the Worker to start them (spec 5.3); answers the rows it
 * could not write. Each attempt writes the rows not written yet and then waits until the next
 * attempt is due, so attempts start a second apart whether the writes went through or not; once
 * the Worker started, the attempts left still write the rows of the batch that failed, so each item
 * gets its row (spec 2.5). A repeat of a submission whose rows already ended is never started by
 * the Worker: the entry runs it at once, as before there was an inbox.
 */
async function handOver(
  input: BunnyUserInputInboxInput,
  mine: readonly UserInputSubmission[],
  run: EntryRun,
  budget: {
    readonly write: (submission: UserInputSubmission) => boolean;
    readonly attemptMs: number;
    readonly attempts: number;
    readonly nowMs: () => number;
  },
): Promise<readonly UserInputSubmission[]> {
  const startedAtMs = budget.nowMs();
  const unwritten = new Set(mine);
  const state: AttemptState = { written: false, take: undefined };
  // One attempt writes the rows still unwritten; true when every row already ended.
  const attemptOnce = (): boolean => {
    const targets = run.started() ? [...unwritten] : mine;
    if (writeRows(targets, unwritten, budget.write)) state.written = true;
    return !state.take && allEnded(input, mine, unwritten);
  };
  // Stopped while it waited: nothing starts it, not even the entry itself.
  for (let tried = 0; tried < budget.attempts && !run.stopped(); tried += 1) {
    if (attemptOnce()) return [];
    const dueInMs = startedAtMs + (tried + 1) * budget.attemptMs - budget.nowMs();
    await nextAttempt(run, unwritten.size > 0 && tried + 1 < budget.attempts, dueInMs);
    state.take ??= takeAt(run, tried);
    if (state.take && unwritten.size === 0) break;
  }
  finish(input, mine, run, {
    take: state.take,
    written: state.written,
    attempts: budget.attempts,
    startedAtMs,
  });
  return [...unwritten];
}

/** What the attempts so far made of this input. */
interface AttemptState {
  /** A row was written by one of them. */
  written: boolean;
  /** How the Worker took it, once it started. */
  take: UserInputTake | undefined;
}

/** How the Worker took the submission by this attempt, if it started. */
function takeAt(run: EntryRun, tried: number): UserInputTake | undefined {
  if (!run.started()) return undefined;
  return tried === 0 ? 'once' : 'retried';
}

/** Every row is written and already ended: a repeat the Worker never starts. */
function allEnded(
  input: BunnyUserInputInboxInput,
  mine: readonly UserInputSubmission[],
  unwritten: ReadonlySet<UserInputSubmission>,
): boolean {
  return unwritten.size === 0 && mine.every((submission) => ended(input, submission));
}

/** Not started in time: the rows still pending are bypassed. Either way the take is reported. */
function finish(
  input: BunnyUserInputInboxInput,
  mine: readonly UserInputSubmission[],
  run: EntryRun,
  facts: {
    readonly take: UserInputTake | undefined;
    readonly written: boolean;
    readonly attempts: number;
    readonly startedAtMs: number;
  },
): void {
  // A stopped input is never taken and never run by the entry: it was answered while waiting, and
  // its rows are never handed out (the stop did that). Its outcome is reported under its own label,
  // so a wait that ended in a stop is counted apart from a Worker timeout bypass.
  if (run.stopped()) return void settle(input, mine, 'stopped', facts.startedAtMs);
  if (facts.take) return void settle(input, mine, facts.take, facts.startedAtMs);
  bypass(input, mine, facts.attempts, facts.written);
  // A start in the same instant as the bypass won: the Worker runs it and the entry waits.
  settle(input, mine, run.started() ? 'retried' : 'bypassed', facts.startedAtMs);
}

/**
 * Writes the rows; true when one went through. Until the start every attempt writes every row (a
 * written one is found again); after it, only the rows still missing.
 */
function writeRows(
  targets: readonly UserInputSubmission[],
  unwritten: Set<UserInputSubmission>,
  write: (submission: UserInputSubmission) => boolean,
): boolean {
  let any = false;
  for (const submission of targets)
    if (write(submission)) {
      unwritten.delete(submission);
      any = true;
    }
  return any;
}

/** Before the start an attempt waits for it; after, only for the next write of a failed row. */
async function nextAttempt(run: EntryRun, writeAgain: boolean, dueInMs: number): Promise<void> {
  if (!run.started()) await within(run.starting, dueInMs);
  else if (writeAgain) await within(NEVER, dueInMs);
}

/** Settles never: a wait that only its time ends. */
const NEVER = new Promise<void>(() => undefined);

/** Lets go of the rows of a run the entry ran itself. */
function release(
  runs: Map<string, EntryRun>,
  mine: readonly UserInputSubmission[],
  run: EntryRun,
): void {
  for (const submission of mine)
    if (runs.get(submission.dedupeKey) === run) runs.delete(submission.dedupeKey);
}

/** Whether a submission's row is already ended: the Worker will never start it. */
function ended(input: BunnyUserInputInboxInput, submission: UserInputSubmission): boolean {
  try {
    const status = input.inbox.find(submission.dedupeKey)?.status;
    return status !== undefined && status !== 'pending' && status !== 'claimed';
  } catch {
    return false;
  }
}

function entryRun(entry: () => Promise<unknown>, mine: readonly UserInputSubmission[]): EntryRun {
  const sessions = new Set(mine.map((submission) => submission.targetSessionId));
  const keys = mine.map((submission) => submission.dedupeKey);
  let running: Promise<unknown> | undefined;
  let worker = false;
  let stop: Error | undefined;
  let markStarted: () => void = () => undefined;
  const starting = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  return {
    started: () => running !== undefined || stop !== undefined,
    byWorker: () => worker,
    stopped: () => stop !== undefined,
    sessions,
    keys,
    starting,
    stop(error) {
      // Started already: the Worker runs it and the stop leaves it to its end.
      if (running) return false;
      stop = error;
      // The attempts left do not wait: the stop answers the entry now.
      markStarted();
      return true;
    },
    start(by, before) {
      if (stop) return Promise.reject(stop);
      if (!running) {
        worker = by === 'worker';
        running = (async () => {
          before?.();
          return entry();
        })();
        markStarted();
      }
      return running;
    },
  };
}

/** Rows still pending are never handed out afterwards (spec 5.3). */
function neverHandOut(input: BunnyUserInputInboxInput, keys: readonly string[]): void {
  for (const key of keys) {
    try {
      const row = input.inbox.find(key);
      if (row?.status === 'pending') input.inbox.bypass(row.seq);
    } catch (error) {
      report(input, (telemetry) => telemetry.failure(error));
    }
  }
}

/** Not started in time: the rows still pending are never handed out (spec 5.3). */
function bypass(
  input: BunnyUserInputInboxInput,
  mine: readonly UserInputSubmission[],
  attempts: number,
  written: boolean,
): void {
  neverHandOut(
    input,
    mine.map((submission) => submission.dedupeKey),
  );
  input.logger.warn(
    {
      event: 'bunny_user_input_bypassed',
      kinds: [...new Set(mine.map((submission) => submission.kind))],
      sessionIds: [...new Set(mine.map((submission) => submission.targetSessionId))],
      attempts,
    },
    'Bunny inbox did not start a user input in time; its entry ran it itself',
  );
  const error = new BunnyUserInputBypassedError(
    mine[0]!.kind,
    written ? 'nobody_took_it' : 'write_failed',
  );
  report(input, (telemetry) => telemetry.failure(error));
}

function settle(
  input: BunnyUserInputInboxInput,
  mine: readonly UserInputSubmission[],
  take: UserInputTake,
  startedAtMs: number,
): UserInputTake {
  const waitedMs = Math.max(0, (input.nowMs ?? Date.now)() - startedAtMs);
  for (const submission of mine)
    report(input, (telemetry) => telemetry.taken(submission.kind, take, waitedMs));
  return take;
}

function report(
  input: BunnyUserInputInboxInput,
  run: (telemetry: BunnyUserInputTelemetry) => void,
): void {
  if (!input.telemetry) return;
  try {
    run(input.telemetry);
  } catch {
    // Telemetry never changes what the relay does.
  }
}

/** Waits for the promise, at most `ms`. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

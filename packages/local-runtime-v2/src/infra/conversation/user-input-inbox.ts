/**
 * The user's own input as a coordinator's inbox sees it (event-driven phase one, spec 5): a
 * message, a questionnaire answer or an approval result to a coordinator's main conversation is
 * written down first, and the inbox's Worker runs the rest of the entry that received it, in that
 * Session's order, handing back what it answered.
 *
 * A neutral port: the generic entries below never name a coordinator and never read its store. A
 * host without one binds nothing, and every input keeps the path it had before.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** The three inputs that stop at the inbox first (spec 5.1). */
export const USER_INPUT_KINDS = [
  'user_message',
  'questionnaire_answer',
  'approval_result',
] as const;
export type UserInputKind = (typeof USER_INPUT_KINDS)[number];

/** One submission of the user's input, as the entry that received it sees it. */
export interface UserInputSubmission {
  readonly kind: UserInputKind;
  /** The Session that runs the input; whether it belongs to a coordinator's run is the port's to judge. */
  readonly targetSessionId: string;
  /** Unique per submission: a repeat of it writes no second event. */
  readonly dedupeKey: string;
  /** The request as submitted (spec 2.4); never rebuilt from it later. */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** A transport token a chat context carries: never written down with the request. */
const TOKEN_FIELDS: ReadonlySet<string> = new Set(['contextToken']);

/**
 * The request an entry received, every field as submitted (spec 2.4), as plain data: a field that
 * holds no data (a function, a signal) and a chat context's transport token stay out.
 */
export function submittedRequest(request: object): Readonly<Record<string, unknown>> {
  const copied: unknown = JSON.parse(
    JSON.stringify(request, (field, value: unknown) =>
      TOKEN_FIELDS.has(field) ? undefined : value,
    ),
  );
  return typeof copied === 'object' && copied !== null && !Array.isArray(copied)
    ? (copied as Record<string, unknown>)
    : {};
}

/**
 * Where a user input goes before the rest of its entry runs (spec 5.2, 5.3). `run` writes the
 * submissions down and has the inbox's Worker run `entry` in the target Session's order, or runs it
 * itself when the Worker did not start in time; either way `entry` runs exactly once and its value
 * or error comes back unchanged. It throws nothing of its own.
 */
export interface UserInputInbox {
  /**
   * Whether a Session's input goes through the inbox (a coordinator's main conversation),
   * answered at once from memory. Every other Session never waits and never writes (spec 5.2).
   */
  accepts(sessionId: string): boolean;
  run<T>(submissions: readonly UserInputSubmission[], entry: () => Promise<T>): Promise<T>;
  /**
   * The Session was stopped: its input the Worker has not started yet never starts, and its
   * submitter hears the stop, as a Turn submission still starting does. Input submitted later runs.
   */
  stop?(sessionId: string): void;
}

/**
 * Whether the inbox takes a Session's input. A judgement that fails takes nothing: the entry runs
 * as before there was an inbox, so no other Session's input can fail because of it (spec 9.1).
 */
export function acceptsUserInput(inbox: UserInputInbox | undefined, sessionId: string): boolean {
  if (!inbox) return false;
  try {
    return inbox.accepts(sessionId);
  } catch {
    return false;
  }
}

type StartedTurnReport = (sessionId: string, turnId: string) => void;

/** Where the entry running for a user input now reports the Turn that input starts. */
const startedTurns = new AsyncLocalStorage<StartedTurnReport>();

/**
 * Runs an entry for a user input, hearing each Turn it starts with that input or queues it to run
 * as (event-driven spec 8.2). Only what the entry reports before it returns counts: work it leaves
 * running afterwards reports nothing.
 */
export async function hearStartedTurns<T>(
  report: StartedTurnReport,
  entry: () => Promise<T>,
): Promise<T> {
  let open = true;
  try {
    return await startedTurns.run((sessionId, turnId) => {
      if (open) report(sessionId, turnId);
    }, entry);
  } finally {
    open = false;
  }
}

/**
 * The entry running for a user input started a Turn with it, or queued it to run as this Turn
 * (spec 8.2); joining a running Turn is neither. Outside such an entry nothing happens, and a
 * report never changes what the entry does.
 */
export function reportStartedTurn(sessionId: string, turnId: string | undefined): void {
  try {
    if (turnId) startedTurns.getStore()?.(sessionId, turnId);
  } catch {
    // Reporting never changes the entry.
  }
}

/** Tells the inbox a Session was stopped; a stop never fails because of it. */
export function stopUserInput(inbox: UserInputInbox | undefined, sessionId: string): void {
  try {
    inbox?.stop?.(sessionId);
  } catch {
    // The stop itself stands either way.
  }
}

/**
 * Runs the rest of an entry (`entry`) for its submissions: through the inbox when one of them
 * goes to a Session it accepts, else at once, in the same tick, as before there was an inbox. A
 * host without an inbox, or a Session it does not accept, gets no write, no wait and no read.
 */
export function runUserInput<T>(
  inbox: UserInputInbox | undefined,
  submissions: readonly UserInputSubmission[],
  entry: () => Promise<T>,
): Promise<T> {
  const mine = submissions.filter((submission) =>
    acceptsUserInput(inbox, submission.targetSessionId),
  );
  return !inbox || mine.length === 0 ? entry() : inbox.run(mine, entry);
}

/**
 * The Session Queue pauses a foreground Turn can leave behind: `user-stop`
 * when the user stops it or leaves the conversation (`queue-pause-on-abort.ts`
 * records both as `user-stop`), `turn-final-failure` when it finally failed.
 */
export type GoalQueuePauseCause = 'user-stop' | 'turn-final-failure';

/**
 * The Session Queue pause as the committed queue reports it.
 *
 * @internal Part of the stopped-queue port's signature only.
 */
export interface GoalQueuePause {
  readonly cause: string;
  readonly triggerTurnId: string;
  readonly pausedAtMs: number;
}

/** A pause a Goal resume hands back to the queue to end. */
interface GoalEndablePause extends GoalQueuePause {
  readonly cause: GoalQueuePauseCause;
}

/**
 * The committed Session Queue operations a Goal resume needs; absent until
 * Sessions exist. Structural, so the Goal owner borrows the queue without
 * depending on its implementation.
 */
export interface GoalStoppedQueue {
  snapshot(sessionId: string): Promise<{ readonly pause?: GoalQueuePause }>;
  continueQueue(sessionId: string, expectedPause: GoalEndablePause): Promise<unknown>;
}

/**
 * End the Session's Queue pause for a Goal resume.
 *
 * The stop that paused the Goal also paused the Queue whenever work was still
 * pending, and an ordinary FIFO claim fails closed while a pause stands: the
 * resumed Goal's continuation would sit behind it with no Turn, no wait reason
 * and nothing that ever starts it (spec §6). Resuming the Goal is a return to
 * this Session's work, the same decision a confirmed composer send into a
 * paused Queue makes, so it ends the pause.
 *
 * The caller names which causes it may end: an explicit user resume and
 * automatic quota recovery both end a `user-stop` and a `turn-final-failure`
 * pause. The pause is compared against the exact token read here
 * so a newer pause is never cleared by accident, and every other Queue gate
 * (questionnaire, permission, dependencies) stays in force. Ending a failure
 * pause does not replay the failed Turn. Resolves whether a pause was ended.
 */
export function createStoppedQueueContinuation(
  queue: () => GoalStoppedQueue | undefined,
): (sessionId: string, causes: readonly GoalQueuePauseCause[]) => Promise<boolean> {
  return async (sessionId, causes) => {
    const committed = queue();
    if (!committed) return false;
    const pause = (await committed.snapshot(sessionId)).pause;
    const cause = causes.find((candidate) => candidate === pause?.cause);
    if (!pause || !cause) return false;
    await committed.continueQueue(sessionId, {
      cause,
      triggerTurnId: pause.triggerTurnId,
      pausedAtMs: pause.pausedAtMs,
    });
    return true;
  };
}

/** A queued item as far as a Goal needs to recognise its own continuation. */
export interface GoalQueuedItem {
  readonly source: string;
  readonly message: { readonly origin?: unknown };
}

/** The committed Queue a Goal reads after an ordinary Turn finally failed. */
export interface GoalFailedTurnQueue extends GoalStoppedQueue {
  /** The queued items in FIFO order. */
  list(sessionId: string): Promise<readonly GoalQueuedItem[]>;
}

/**
 * End the `turn-final-failure` pause that this one failed Turn left, when the
 * caller finds what it is waiting for among the queued items.
 *
 * The pause must name exactly the failed Turn: a pause some later Turn left,
 * or a `user-stop` one, is never ended here. The exact token read here guards
 * the write, so a pause replaced in the meantime survives. Only the pause
 * ends: FIFO order and every other Queue gate stay as they are, and the failed
 * Turn is not replayed. Resolves whether the pause was ended.
 */
export function createFailedTurnPauseRelease(
  queue: () => GoalFailedTurnQueue | undefined,
): (input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly awaited: (items: readonly GoalQueuedItem[]) => boolean;
}) => Promise<boolean> {
  return async ({ sessionId, turnId, awaited }) => {
    const committed = queue();
    if (!committed) return false;
    const pause = (await committed.snapshot(sessionId)).pause;
    if (pause?.cause !== 'turn-final-failure' || pause.triggerTurnId !== turnId) return false;
    if (!awaited(await committed.list(sessionId))) return false;
    await committed.continueQueue(sessionId, {
      cause: 'turn-final-failure',
      triggerTurnId: pause.triggerTurnId,
      pausedAtMs: pause.pausedAtMs,
    });
    return true;
  };
}

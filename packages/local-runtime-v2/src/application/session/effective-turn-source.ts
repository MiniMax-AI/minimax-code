import type { TurnSystemOwner } from '../../service/turn-system/index.js';
import type {
  MessageSourceRecord,
  SessionSystemOwner,
} from '../../service/session-system/index.js';

/** The message reads this resolver needs. */
type TurnSourceReader = Pick<SessionSystemOwner['repositories']['messages'], 'resolveTurnSource'>;

/**
 * The source a Turn effectively answers in, following a continuation to the Turn it
 * resumed.
 *
 * A `turn-continuation` Turn — a resume after a disconnect, an automatic quota resume —
 * starts a fresh physical Turn id and writes NO user message row of its own. So
 * `messages.resolveTurnSource` can never answer for it: it returns `undefined`, which
 * every caller reads as "a desktop Turn". That is wrong in two directions at once. A
 * completion notice for chat A would be merged into chat B's resumed Turn and answered
 * to B; and an ask_user or permission ask raised inside the resumed Turn would reach no
 * chat at all.
 *
 * The `continuedFromTurnId` that names the original input lives only on the RUNNING
 * Turn's in-process provenance, so that is read first — while the Turn is still active —
 * and the ORIGINAL Turn's durable source is what gets returned. Once the Turn has ended
 * there is no provenance left and the durable row is the only answer, which is correct:
 * a finished continuation has nothing left to route.
 *
 * Only the input a continuation actually selected may name the chat. An unrelated
 * earlier IM Turn of the same Session must never stand in for it.
 */
export function createEffectiveTurnSource(
  inspection: TurnSystemOwner['inspection'],
  messages: TurnSourceReader,
): (sessionId: string, turnId: string) => Promise<MessageSourceRecord | undefined> {
  return async (sessionId, turnId) => {
    // Keyed by Session: only trust the live provenance when it IS this Turn, or a
    // neighbouring Turn's provenance would answer for it.
    const live =
      inspection?.activeTurnId(sessionId) === turnId
        ? inspection.activeTurnProvenance?.(sessionId)
        : undefined;
    const source: MessageSourceRecord | undefined = live
      ? {
          source: live.source,
          ...(live.sourceContext ? { sourceContext: { ...live.sourceContext } } : {}),
        }
      : await messages.resolveTurnSource(sessionId, turnId);
    const continuedFromTurnId = continuedFromTurnIdOf(source);
    if (!continuedFromTurnId) return source;
    // Fall back to the continuation's own record when the original row is unreadable:
    // it names no chat, so the caller keeps its desktop behaviour rather than guessing.
    return (await messages.resolveTurnSource(sessionId, continuedFromTurnId)) ?? source;
  };
}

/** The Turn a continuation resumed, when `source` is one and names it. */
export function continuedFromTurnIdOf(source: MessageSourceRecord | undefined): string | undefined {
  if (source?.source !== 'turn-continuation') return undefined;
  const continuedFromTurnId = source.sourceContext?.['continuedFromTurnId'];
  return typeof continuedFromTurnId === 'string' && continuedFromTurnId
    ? continuedFromTurnId
    : undefined;
}

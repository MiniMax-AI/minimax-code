import type {
  PiBeforeLlmCallAppendMessage,
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import { isBackgroundTaskUserMessage } from '@mavis/agent-core/protocol';
import {
  compactionSummaryKey,
  findLastCompactionSummary,
  projectToolSearchContext,
} from '../../tools/tool-search.js';
import { projectStaticFirstUserMessage } from '../model-hooks/static-first-user-message.js';

type RequestMessage = PiBeforeLlmCallHookInput['messages'][number];

/** @internal Exported for focused tests. */
export const PTC_REMINDER_RESTORE_REASON = 'ptc-reminder-after-compaction';
const PTC_COMPACTION_REMINDER_CUSTOM_TYPE = 'ptc_compaction_reminder';
const PTC_REMINDER_RESTORED_LOG = 'ptc reminder restored after compaction';
/** Compaction seen but nothing inserted; `reason` says why (already_present, does_not_fit). */
const PTC_REMINDER_SKIPPED_LOG = 'ptc reminder restore skipped after compaction';

interface RejectionLatch {
  readonly generation: string;
  readonly capacity: string;
}

interface InitialCompactionSnapshot {
  readonly summaryBefore: RequestMessage | undefined;
  readonly hasUnprefixedExternalUserTail: boolean;
}

const MAX_SESSIONS = 512;
const rejectedBySession = new Map<string, RejectionLatch>();

/**
 * Paired hooks for a PTC Turn:
 * - `beforeCompaction` snapshots the initial-phase canonical history ahead of
 *   compaction so `afterCompaction` knows whether `replaceMessages` actually
 *   produced a new `compactionSummary` on this pass (the only case where
 *   `PiTurnRunner` accepts `placement: 'before-current-user'` instead of
 *   silently deferring it);
 * - `afterCompaction` appends the durable `ptc_compaction_reminder` marker when
 *   the latest compaction window carries no PTC reminder yet.
 */
export interface PtcCompactionReminderHooks {
  readonly beforeCompaction: PiBeforeLlmCallHook;
  readonly afterCompaction: PiBeforeLlmCallHook;
}

/**
 * The request-only context the Session's latest Turn inserts right after the
 * latest compaction summary: the Tool Search context. The PTC post-compaction
 * reminder is persisted as a hidden canonical message, so it is already in
 * `messages` when the shared-prefix checkpoint projects the request.
 */
export function projectTurnRequestContext(
  sessionId: string,
  messages: readonly RequestMessage[],
): readonly RequestMessage[] {
  return projectStaticFirstUserMessage(sessionId, projectToolSearchContext(sessionId, messages));
}

/** Drops the admission latch kept for a disposed Session. */
export function disposePtcCompactionReminderSession(sessionId: string): void {
  rejectedBySession.delete(sessionId);
}

/** What a Turn adds to the restorer beyond the Session and its reminder. */
export interface PtcCompactionReminderOptions {
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'warn'>;
  /**
   * The Session's stored-values block. Read once when restoring after a
   * compaction and persisted on the hidden marker, so later changes to the
   * store never rewrite the prefix inside the same compaction window.
   */
  readonly storedValues?: () => string | undefined;
  /**
   * When true, the PTC declaration itself is already carried by the request-only
   * static first message right after the compaction summary, so a durable marker
   * is needed only when `storedValues` has session-store entries to restore.
   */
  readonly reminderInStaticFirstMessage?: boolean;
}

interface RestorerContext {
  readonly sessionId: string;
  readonly reminder: string;
  readonly canAppend:
    | ((input: PiBeforeLlmCallHookInput, marker: RequestMessage) => boolean)
    | undefined;
  readonly storedValues: (() => string | undefined) | undefined;
  readonly reminderInStaticFirstMessage: boolean;
  readonly readInitialSnapshot: () => InitialCompactionSnapshot | undefined;
  readonly logOnce: (
    input: PiBeforeLlmCallHookInput,
    summary: RequestMessage,
    message: string,
    reason: string,
  ) => void;
}

/**
 * Appends the catalog's PTC reminder as a durable hidden message after
 * compaction replaced the user message that carried it.
 *
 * Persisting one `ptc_compaction_reminder` marker in `messages.jsonl` keeps
 * the post-summary prefix append-only across later iterations, subsequent Turns
 * whose own user message carries a fresh PTC prefix, process restarts, and
 * cross-pod handoffs. Once the current compaction window holds either this
 * marker or a user message carrying the reminder, nothing else is appended
 * until a later compaction starts a new window.
 *
 * A marker `canAppend` rejects once stays out for the rest of the compaction
 * generation while the request capacity stays the same, avoiding prefix
 * alternation near the context limit.
 */
export function createPtcCompactionReminderRestorer(
  sessionId: string,
  reminder: string | undefined,
  canAppend?: (input: PiBeforeLlmCallHookInput, marker: RequestMessage) => boolean,
  options?: PtcCompactionReminderOptions,
): PtcCompactionReminderHooks | undefined {
  const { logger, storedValues } = options ?? {};
  if (!reminder) {
    rejectedBySession.delete(sessionId);
    return undefined;
  }
  let initialSnapshot: InitialCompactionSnapshot | undefined;
  const context: RestorerContext = {
    sessionId,
    reminder,
    canAppend,
    storedValues,
    reminderInStaticFirstMessage: options?.reminderInStaticFirstMessage === true,
    readInitialSnapshot: () => initialSnapshot,
    logOnce: createOnceLogger(logger),
  };
  return {
    beforeCompaction: (input) => {
      try {
        initialSnapshot =
          input.phase === 'initial'
            ? captureInitialSnapshot(input.canonicalMessages, reminder)
            : undefined;
      } catch {
        initialSnapshot = undefined;
      }
      return undefined;
    },
    afterCompaction: (input) => {
      try {
        return restoreAfterCompaction(context, input);
      } catch (error) {
        logRestoreFailure(logger, input, error);
        return undefined;
      }
    },
  };
}

function captureInitialSnapshot(
  canonicalMessages: readonly RequestMessage[],
  reminder: string,
): InitialCompactionSnapshot {
  const summaryIndex = findLastCompactionSummary(canonicalMessages);
  const externalUser = uniqueExternalCurrentUserTail(canonicalMessages);
  return {
    summaryBefore: canonicalMessages[summaryIndex],
    hasUnprefixedExternalUserTail:
      externalUser !== undefined && !carriesUserReminder(externalUser, reminder),
  };
}

function uniqueExternalCurrentUserTail(
  messages: readonly RequestMessage[],
): RequestMessage | undefined {
  const candidate = messages.at(-1);
  if (candidate?.role !== 'user' || isBackgroundTaskUserMessage(candidate)) return undefined;
  return messages.filter((message) => message === candidate).length === 1 ? candidate : undefined;
}

function restoreAfterCompaction(
  context: RestorerContext,
  input: PiBeforeLlmCallHookInput,
): PiBeforeLlmCallHookDecision | undefined {
  const summaryIndex = findLastCompactionSummary(input.messages);
  const summary = input.messages[summaryIndex];
  // No summary in this request: the reminder is still in the user message.
  if (summary === undefined) {
    rejectedBySession.delete(context.sessionId);
    return undefined;
  }
  const afterSummary = input.messages.slice(summaryIndex + 1);
  if (afterSummary.some(isRestoredPtcReminder)) {
    rejectedBySession.delete(context.sessionId);
    return undefined;
  }
  if (
    !context.reminderInStaticFirstMessage &&
    afterSummary.some((message) => carriesUserReminder(message, context.reminder))
  ) {
    context.logOnce(input, summary, PTC_REMINDER_SKIPPED_LOG, 'already_present');
    return undefined;
  }
  return admitAndBuildDecision(context, input, summary);
}

function admitAndBuildDecision(
  context: RestorerContext,
  input: PiBeforeLlmCallHookInput,
  summary: RequestMessage,
): PiBeforeLlmCallHookDecision | undefined {
  const generation = compactionSummaryKey(summary);
  const capacity = requestCapacity(input);
  if (isLatchedRejection(context.sessionId, generation, capacity)) return undefined;
  rejectedBySession.delete(context.sessionId);
  const stored = context.storedValues?.();
  if (context.reminderInStaticFirstMessage && stored === undefined) {
    return undefined;
  }
  const marker = buildReminderMarker(
    context.reminderInStaticFirstMessage ? undefined : context.reminder,
    stored,
  );
  if (context.canAppend && !context.canAppend(input, marker)) {
    rememberRejection(context.sessionId, { generation, capacity });
    context.logOnce(input, summary, PTC_REMINDER_SKIPPED_LOG, 'does_not_fit');
    return undefined;
  }
  context.logOnce(input, summary, PTC_REMINDER_RESTORED_LOG, 'compaction_summary_without_reminder');
  const placeBeforeUser = shouldPlaceBeforeCurrentUser(input, context.readInitialSnapshot());
  return {
    type: 'appendMessage',
    reason: PTC_REMINDER_RESTORE_REASON,
    message: marker,
    ...(placeBeforeUser ? { placement: 'before-current-user' as const } : {}),
  };
}

function shouldPlaceBeforeCurrentUser(
  input: PiBeforeLlmCallHookInput,
  snapshot: InitialCompactionSnapshot | undefined,
): boolean {
  if (input.phase !== 'initial' || !snapshot?.hasUnprefixedExternalUserTail) return false;
  const canonicalSummary =
    input.canonicalMessages[findLastCompactionSummary(input.canonicalMessages)];
  return canonicalSummary !== undefined && canonicalSummary !== snapshot.summaryBefore;
}

function buildReminderMarker(
  reminder: string | undefined,
  stored: string | undefined,
): PiBeforeLlmCallAppendMessage {
  const content = [reminder, stored].filter(Boolean).join('\n\n');
  return {
    role: 'custom',
    customType: PTC_COMPACTION_REMINDER_CUSTOM_TYPE,
    content,
    display: false,
    timestamp: Date.now(),
  };
}

function isLatchedRejection(sessionId: string, generation: string, capacity: string): boolean {
  const rejected = rejectedBySession.get(sessionId);
  return rejected?.generation === generation && rejected.capacity === capacity;
}

function createOnceLogger(logger: Pick<PiTurnRunnerLogger, 'info'> | undefined) {
  const logged = new Set<string>();
  return (
    input: PiBeforeLlmCallHookInput,
    summary: RequestMessage,
    message: string,
    reason: string,
  ) => {
    const key = `${reason}:${compactionSummaryKey(summary)}`;
    if (logged.has(key)) return;
    logged.add(key);
    try {
      logger?.info?.(
        { session_id: input.sessionId, turn_id: input.turnId, phase: input.phase, reason },
        message,
      );
    } catch {
      // A failing logger cannot report itself; the request must not depend on it.
    }
  };
}

function logRestoreFailure(
  logger: Pick<PiTurnRunnerLogger, 'warn'> | undefined,
  input: PiBeforeLlmCallHookInput,
  error: unknown,
): void {
  try {
    logger?.warn?.(
      {
        session_id: input.sessionId,
        turn_id: input.turnId,
        phase: input.phase,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      },
      'ptc reminder restore failed',
    );
  } catch {
    // A failing logger cannot report itself; the request must not depend on it.
  }
}

function rememberRejection(sessionId: string, latch: RejectionLatch): void {
  rejectedBySession.delete(sessionId);
  rejectedBySession.set(sessionId, latch);
  if (rejectedBySession.size > MAX_SESSIONS) {
    const oldest = rejectedBySession.keys().next().value;
    if (oldest !== undefined) rejectedBySession.delete(oldest);
  }
}

function requestCapacity(input: PiBeforeLlmCallHookInput): string {
  return JSON.stringify([
    input.model.provider,
    input.model.id,
    input.model.contextWindow,
    input.maxTokens ?? input.model.maxTokens,
    input.maxSerializedInputBytes ?? null,
  ]);
}

function isRestoredPtcReminder(message: RequestMessage): boolean {
  return (
    message.role === 'custom' &&
    Reflect.get(message, 'customType') === PTC_COMPACTION_REMINDER_CUSTOM_TYPE
  );
}

/** Only real user messages count; a summary quoting the reminder is not the reminder. */
function carriesUserReminder(message: RequestMessage, reminder: string): boolean {
  if (message.role !== 'user') return false;
  const content: unknown = message.content;
  if (typeof content === 'string') return content.includes(reminder);
  if (!Array.isArray(content)) return false;
  return content.some(
    (block: unknown) =>
      typeof block === 'object' &&
      block !== null &&
      Reflect.get(block, 'type') === 'text' &&
      typeof Reflect.get(block, 'text') === 'string' &&
      (Reflect.get(block, 'text') as string).includes(reminder),
  );
}

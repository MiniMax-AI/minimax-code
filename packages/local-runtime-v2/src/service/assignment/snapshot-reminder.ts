import { createHash } from 'node:crypto';
import { BUNNY_AGENT_NAME, FIRST_REPORT_SECTIONS, type OnboardingSection } from '../bunny/index.js';
import { appendMcodeStateLines, wrapSystemReminder } from '../coordinator-text/index.js';
import { isUserMessageId } from '../session-system/shared/user-message-id.js';
import {
  isStateDeltaMessage,
  type TurnStatePrefixFacts,
  type TurnStateLayerInput,
  type TurnStateLayerPort,
  type FrozenTurnPrefixes,
} from '../turn-system/index.js';
import type { AssignmentSnapshotContext } from './contracts.js';
import type { AssignmentSnapshotRender } from './orchestration/snapshot.service.js';
import {
  ASSISTANTS_KEY,
  type DeliveryBaselineUpdates,
} from './state/delivery-baseline.repository.js';
import {
  OptionalReads,
  settleOwed,
  unreadableLine,
  type OptionalInjectionSkip,
  type OptionalRead,
} from './state/unreadable-items.js';
import { TASK_KEY, UNDELIVERED as UNDELIVERED_TASK } from './state/task-delta.js';

/**
 * The trace of what each of Bunny's main-conversation Turns was given and delivered
 * (spec 17.1). Implemented by Bunny's telemetry; recording never changes the Turn.
 */
export interface AssignmentStateTrace {
  injected(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly wakeReasons: readonly string[];
    readonly firstMeeting?: boolean;
    readonly rendered: AssignmentSnapshotRender;
    readonly prefix: TurnStatePrefixFacts;
  }): void;
  steeredPrecheck(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly precheck: unknown;
  }): void;
  /** The messages one append added to history; a replacement of the history is not passed on. */
  committed(sessionId: string, turnId: string, messages: readonly unknown[]): void;
  /** The Sessions of the tasks whose state this Turn's delta block delivered. */
  delivered(sessionId: string, turnId: string, taskSessionIds: readonly string[]): void;
}

export interface AssignmentStateDeliveryOptions {
  readonly externalAssistants?: () => Promise<string>;
  readonly snapshots: {
    render(context: AssignmentSnapshotContext): Promise<AssignmentSnapshotRender>;
  };
  readonly baseline: {
    advance(
      sessionId: string,
      input: {
        readonly updates: DeliveryBaselineUpdates;
        readonly full: boolean;
        readonly preparedAtMs: number;
        readonly nowMs: number;
      },
    ): boolean;
    clear(sessionId: string): void;
  };
  /** Bunny's current main conversation; forks, side chats and archived ones are not. */
  readonly isMainConversation: (sessionId: string) => Promise<boolean>;
  readonly prefixes: FrozenTurnPrefixes;
  readonly nowMs: () => number;
  readonly trace?: AssignmentStateTrace;
  /** Pointers to earlier user words for a steered user message, and the precheck's trace. */
  readonly recallPointers?: (input: {
    readonly sessionId: string;
    readonly userText: string;
    readonly frontContextMessageIds: readonly string[];
    readonly currentMessageIds?: readonly string[];
  }) => { readonly text: string; readonly trace?: unknown };
  readonly onError?: (error: unknown) => void;
  /**
   * The emergency rebuild is in effect (both remote switches on): a part of
   * the Turn that cannot be read is left out on its own (emergency rebuild
   * spec 7, 13.2, 13.3). Absent or false: every part fails or drops as before.
   */
  readonly skipUnreadable?: () => boolean;
  /** Memory could not be read for this Session's last system prompt (spec 7.1). */
  readonly memoryUnreadable?: (sessionId: string) => boolean;
  /** One part left out of a Turn, for its trace and diagnostics record (spec 12.1, 12.4). */
  readonly optionalSkipped?: (skip: OptionalInjectionSkip) => void;
  /**
   * Bunny's onboarding reminder (an `<onboarding>` block). It follows the delta
   * block of the Turn in which the user first writes to Bunny, of a full block
   * while some first use has not happened yet, and of a delta task_report Turn
   * while the first report has not been concluded yet.
   */
  readonly onboarding?: {
    /** The sections for the user's first message to Bunny. */
    readonly firstMessage: readonly OnboardingSection[];
    /** The sections for the first uses that have not happened yet; empty once all have. */
    readonly pendingFirstUses: () => readonly OnboardingSection[];
    /** The reminder holding these sections. */
    readonly render: (sections: readonly OnboardingSection[]) => Promise<string>;
  };
}

/** A delta block waiting for itself and the user message to reach history. */
interface PendingDelivery {
  readonly turnId: string;
  readonly updates: DeliveryBaselineUpdates;
  readonly full: boolean;
  readonly preparedAtMs: number;
  readonly continuation?: boolean;
  deltaWritten: boolean;
}

interface PendingTrace {
  readonly input: TurnStateLayerInput;
  readonly rendered: AssignmentSnapshotRender;
  readonly firstMeeting: boolean;
}

/**
 * Delivers Bunny's state through delta blocks in history (spec 8.6, 9). The
 * port renders the block for Bunny's main conversation only. The history
 * observer advances the delivery baseline once the block and the user message
 * after it are committed, and clears it when a segment rebuild commits. A Turn
 * aborted before its input reached history leaves the baseline as it was.
 */
export function createAssignmentStateDelivery(options: AssignmentStateDeliveryOptions) {
  const pending = new Map<string, PendingDelivery>();
  const traces = new Map<string, PendingTrace>();
  const clear = (sessionId: string): void => {
    pending.delete(sessionId);
    options.baseline.clear(sessionId);
  };
  const skipped = (skip: OptionalInjectionSkip): void => {
    try {
      options.optionalSkipped?.(skip);
    } catch (error) {
      options.onError?.(error);
    }
  };
  const port: TurnStateLayerPort = {
    prefixes: options.prefixes,
    isMainConversation: (sessionId) => options.isMainConversation(sessionId),
    isMemoryUnreadable: (sessionId) =>
      options.skipUnreadable?.() === true && options.memoryUnreadable?.(sessionId) === true,
    prepare: async (input) => {
      if (input.agentName !== BUNNY_AGENT_NAME) return undefined;
      if (!(await options.isMainConversation(input.sessionId))) return undefined;
      const skip = options.skipUnreadable?.() === true;
      const preparedAtMs = options.nowMs();
      const rendered = await options.snapshots.render({
        sessionId: input.sessionId,
        turnId: input.turnId,
        wakeReasons: input.wakeReasons,
        origin: input.origin,
        userText: input.userText,
        frontContextMessageIds: input.frontContextMessageIds,
        ...(input.currentMessageIds ? { currentMessageIds: input.currentMessageIds } : {}),
        ...(skip ? { skipUnreadable: true } : {}),
      });
      const reads = new OptionalReads(skip);
      const reminders = await readReminders(options, input, rendered, reads);
      pending.set(input.sessionId, {
        turnId: input.turnId,
        updates: new Map([...rendered.updates, ...reminders.updates]),
        full: rendered.mode === 'full',
        preparedAtMs,
        ...(input.executionMode === 'continuation' ? { continuation: true } : {}),
        deltaWritten: false,
      });
      traces.set(input.sessionId, { input, rendered, firstMeeting: isFirstUserTurn(input) });
      for (const left of [...(rendered.skipped ?? []), ...reads.skipped()])
        skipped({ sessionId: input.sessionId, turnId: input.turnId, ...left });
      const block = (lines: readonly string[]) =>
        [
          appendMcodeStateLines(rendered.content, [...reads.lines('reminders'), ...lines]),
          ...(reminders.texts.length ? [wrapSystemReminder(reminders.texts)] : []),
        ].join('\n\n');
      // Whether the frozen prompt leaves memory out is known once the prefix is applied.
      const memoryUnreadable = skip && options.memoryUnreadable?.(input.sessionId) === true;
      return {
        content: block([]),
        ...(memoryUnreadable ? { withoutMemory: block([unreadableLine('memory')]) } : {}),
      };
    },
    prefixApplied: (facts: TurnStatePrefixFacts) => {
      if (facts.memoryLeftOut)
        skipped({ sessionId: facts.sessionId, turnId: facts.turnId, item: 'memory', count: 1 });
      const trace = traces.get(facts.sessionId);
      traces.delete(facts.sessionId);
      if (!trace || trace.input.turnId !== facts.turnId) return;
      options.trace?.injected({
        sessionId: facts.sessionId,
        turnId: facts.turnId,
        wakeReasons: trace.input.wakeReasons,
        ...(trace.firstMeeting ? { firstMeeting: true } : {}),
        rendered: trace.rendered,
        prefix: facts,
      });
    },
    ...(options.recallPointers
      ? { steeredRecallPointers: steeredRecallPointers(options.recallPointers, options.trace) }
      : {}),
  };
  return {
    port,
    /** Clears a conversation's baseline: a segment rebuild or a rewind (spec 9.4). */
    clear,
    /** A segment rebuild committed: full state and a fresh prefix next Turn (spec 8.3, 9.4). */
    segmentRebuilt: (sessionId: string): void => {
      clear(sessionId);
      options.prefixes.segmentRebuilt(sessionId);
    },
    observer: {
      observeHistoryCommitted: (input: {
        readonly context: { readonly sessionId: string; readonly turnId: string };
        readonly change: {
          readonly reason: string;
          readonly messages: readonly unknown[];
          readonly operation?: { readonly kind: string };
          readonly metadata?: unknown;
        };
      }): void => {
        const { sessionId, turnId } = input.context;
        if (isSegmentRebuild(input.change)) {
          // Any Session may compact; only a Bunny main conversation has a baseline to clear.
          clear(sessionId);
          options.prefixes.segmentRebuilt(sessionId);
          return;
        }
        // Any other replacement (a stop or a review settling the Turn's tail, a retraction)
        // repeats the whole history: only an append holds what this Turn added.
        if (input.change.reason !== 'messageDelta') return;
        options.trace?.committed(sessionId, turnId, input.change.messages);
        const delivery = pending.get(sessionId);
        if (!delivery || delivery.turnId !== turnId) return;
        if (!advancesOn(delivery, input.change.messages)) return;
        pending.delete(sessionId);
        try {
          options.baseline.advance(sessionId, {
            updates: delivery.updates,
            full: delivery.full,
            preparedAtMs: delivery.preparedAtMs,
            nowMs: options.nowMs(),
          });
          options.trace?.delivered(sessionId, turnId, deliveredTasks(delivery.updates));
        } catch (error) {
          options.onError?.(error);
        }
      },
    },
  };
}

/** Tasks a delta block delivered: their baseline now holds a state, not the "pending" mark. */
function deliveredTasks(updates: DeliveryBaselineUpdates): string[] {
  const sessions: string[] = [];
  for (const [key, state] of updates)
    if (key.startsWith(TASK_KEY) && state !== null && state !== UNDELIVERED_TASK)
      sessions.push(key.slice(TASK_KEY.length));
  return sessions;
}

/**
 * The user wakes this Turn, and no earlier user message is in the conversation:
 * the user is writing to Bunny for the first time. A compaction may rewrite every
 * earlier user message under new IDs, so a compacted conversation never counts.
 */
function isFirstUserTurn(input: TurnStateLayerInput): boolean {
  if (input.compacted || !input.wakeReasons.includes('user')) return false;
  const current = new Set(input.currentMessageIds ?? []);
  return !input.frontContextMessageIds.some((id) => !current.has(id) && isUserMessageId(id));
}

/**
 * The onboarding reminder that follows the delta block. It holds the sections
 * for the user's first message on that Turn, and the sections for the first
 * uses that have not happened yet after a full block. Either part that a Turn
 * could not read while unreadable parts are skipped is owed, and comes on the
 * next Turn it is due again (emergency rebuild spec 7.2).
 */
function resolveOnboardingDue(
  input: TurnStateLayerInput,
  rendered: AssignmentSnapshotRender,
  owed: ReadonlySet<string>,
) {
  const meetingDue =
    isFirstUserTurn(input) || (owed.has('first_meeting') && input.wakeReasons.includes('user'));
  // Full blocks carry all pending first uses (conversation open and post-compaction).
  // Delta task_report turns carry pending first-report sections so the first report
  // receives <first_report> and <closing_offer> without waiting for a full snapshot.
  const firstUseDue = rendered.mode === 'full' || owed.has('first_use');
  const reportDue = !firstUseDue && input.wakeReasons.includes('task_report');
  return {
    meetingDue,
    firstUseDue,
    reportDue,
    anyDue: meetingDue || firstUseDue || reportDue,
    anyFirstUseDue: firstUseDue || reportDue,
  };
}

async function readReminders(
  options: Pick<AssignmentStateDeliveryOptions, 'onError' | 'onboarding' | 'externalAssistants'>,
  input: TurnStateLayerInput,
  rendered: AssignmentSnapshotRender,
  reads: OptionalReads,
): Promise<{ readonly texts: readonly string[]; readonly updates: Map<string, string | null> }> {
  const owed = rendered.owed ?? new Set();
  const due = resolveOnboardingDue(input, rendered, owed);
  const reminder = due.anyDue
    ? await readReminder(options, reads, async () => renderDueOnboarding(options.onboarding, due))
    : undefined;
  const delivered = reminder?.ok === true;
  const updates = new Map<string, string | null>();
  settleOwed(updates, 'first_meeting', {
    due: due.meetingDue,
    delivered,
    owed: owed.has('first_meeting'),
    skip: reads.skip,
  });
  settleOwed(updates, 'first_use', {
    due: due.anyFirstUseDue,
    delivered,
    owed: owed.has('first_use'),
    skip: reads.skip,
  });
  const text = delivered ? reminder.value : undefined;
  const texts = text ? [text] : [];
  const assistants = await assistantReminder(
    options,
    reads,
    rendered.deliveredAssistantsHash,
    updates,
  );
  if (assistants) texts.push(assistants);
  return { texts, updates };
}

async function assistantReminder(
  options: Pick<AssignmentStateDeliveryOptions, 'externalAssistants' | 'onError'>,
  reads: OptionalReads,
  previous: string | undefined,
  updates: Map<string, string | null>,
) {
  if (!options.externalAssistants && !previous) return;
  const result = await readReminder(options, reads, async () => options.externalAssistants?.());
  if (!result.ok) return;
  const list = result.value;
  const hash = list ? createHash('sha256').update(list).digest('hex') : undefined;
  if (hash === previous) return;
  // 最后一个助手移除时也要覆盖历史名单。只有本轮写入历史后才更新摘要。
  updates.set(ASSISTANTS_KEY, hash ?? null);
  return list ?? '<external-assistants></external-assistants>';
}

async function renderDueOnboarding(
  onboarding: AssignmentStateDeliveryOptions['onboarding'],
  due: { readonly meetingDue: boolean; readonly firstUseDue: boolean; readonly reportDue: boolean },
): Promise<string | undefined> {
  if (!onboarding) return undefined;
  let firstUses: readonly OnboardingSection[] = [];
  if (due.firstUseDue) firstUses = onboarding.pendingFirstUses();
  else if (due.reportDue) firstUses = pendingReportSections(onboarding.pendingFirstUses());
  const sections = [...(due.meetingDue ? onboarding.firstMessage : []), ...firstUses];
  return sections.length > 0 ? await onboarding.render(sections) : undefined;
}

const FIRST_REPORT_SECTION_SET: ReadonlySet<OnboardingSection> = new Set(FIRST_REPORT_SECTIONS);

/** Keeps only the report sections when the first report is still pending. */
function pendingReportSections(pending: readonly OnboardingSection[]): OnboardingSection[] {
  if (!pending.includes('first_report')) return [];
  return pending.filter((section) => FIRST_REPORT_SECTION_SET.has(section));
}

/** A reminder is guidance, not state: a failed read leaves the Turn without it. */
async function readReminder(
  options: Pick<AssignmentStateDeliveryOptions, 'onError'>,
  reads: OptionalReads,
  read: () => Promise<string | undefined>,
): Promise<OptionalRead<string | undefined>> {
  try {
    return { ok: true, value: (await read())?.trim() || undefined };
  } catch (error) {
    options.onError?.(error);
    reads.leave('reminders');
    return { ok: false };
  }
}

/** Every committed compaction replaces the history, so it starts a segment (spec 2.2). */
function isSegmentRebuild(change: { readonly operation?: { readonly kind: string } }): boolean {
  return change.operation?.kind === 'compaction';
}

/** True once the delta block and (except on a userless continuation) a user message are in history. */
function advancesOn(delivery: PendingDelivery, messages: readonly unknown[]): boolean {
  for (const message of messages) {
    if (isStateDeltaMessage(message)) {
      delivery.deltaWritten = true;
      if (delivery.continuation) return true;
      continue;
    }
    if (
      delivery.deltaWritten &&
      typeof message === 'object' &&
      message !== null &&
      Reflect.get(message, 'role') === 'user'
    )
      return true;
  }
  return false;
}

/**
 * A user message steered into a busy Turn gets its own recall precheck
 * (spec 15.7); its trace is recorded like the Turn-start one (17.1).
 */
function steeredRecallPointers(
  recall: NonNullable<AssignmentStateDeliveryOptions['recallPointers']>,
  trace: AssignmentStateTrace | undefined,
): NonNullable<TurnStateLayerPort['steeredRecallPointers']> {
  return ({ turnId, ...request }) => {
    const result = recall(request);
    if (result.trace !== undefined)
      trace?.steeredPrecheck({ sessionId: request.sessionId, turnId, precheck: result.trace });
    return result.text;
  };
}

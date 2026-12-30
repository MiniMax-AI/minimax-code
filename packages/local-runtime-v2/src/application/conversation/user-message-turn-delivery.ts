import { parsePluginMentions } from '@mavis/shared/plugin-mention';
import { randomUUID } from 'node:crypto';

import {
  UserMessageCommitAdmissionError,
  UserMessageCommitConflictError,
  isDeterministicUserMessageCommitRejection,
  retryUserMessageCommit,
  writeQueryCollapseView,
  type CommittedUserMessage,
  type QueryCollapseViewState,
  type SessionStreamService,
  type UserMessageAttachment,
  type UserMessageCommitService,
  type UserMessageId,
  type QueueImmediateSendBatch,
} from '../../service/session-system/index.js';
import { CHANNEL_STEER_PRODUCER_ID } from '../../service/channel-system/index.js';
import {
  isUserSteeringProducer,
  resolveGenuineUserQueryText,
  resolveInputWakeReason,
  type ActivateTurnResult,
  type AgentHostSteeringMessage,
  type SubmitTurnSubmission,
} from '../../service/turn-system/index.js';
import {
  sessionClioDirectQueryId,
  sessionClioSteeringQueryId,
} from '../../service/session-clio/index.js';
import { queryCollapseQueryKey } from './query-collapse-identity.js';

const STEERED_USER_MESSAGE_KIND = 'steered_user';

interface UserMessageTurnAdmission {
  readonly requestedTurnId: string;
  readonly executionStart: Promise<void>;
  readonly genuineUserQueryText: string;
  readonly requiresInputReview: boolean;
}

export interface UserMessageTurnDeliveryInput {
  /**
   * Queue owns retryable input until the Host start fence is released. A
   * deterministic Message commit rejection is not retryable: it settles the
   * accepted Turn as failed instead, so the Queue does not hand the same input
   * back to its front.
   */
  readonly propagateDeliveryFailure?: true;
  readonly unstartedFromTurnIds?: readonly string[];
  readonly beforeSubmit?: (turnId: string) => Promise<void>;
  readonly immediateSendBatch?: QueueImmediateSendBatch;
  readonly createdAt?: number;
  readonly sessionId: string;
  readonly input: SubmitTurnSubmission['input'];
  readonly provenance: SubmitTurnSubmission['provenance'];
  readonly requestedTurnId?: string;
  readonly messageKey?: string;
  readonly sourceMessageId?: string;
  readonly clientIntent?: string;
  readonly userMessageId?: UserMessageId;
  readonly hideUserMessage?: boolean;
  readonly displayContent?: string;
  readonly displayAttachments?: readonly UserMessageAttachment[];
  /**
   * Real submission instant of this query. The queue path carries the item's
   * enqueue time; the direct path leaves it unset and delivery stamps its own
   * entry, which is the earliest instant the runtime observes the submission.
   */
  readonly queryOccurredAtMs?: number;
  /** Stable id of the already-admitted Query this delivery consumes, if any. */
  readonly admittedQueryId?: string;
  readonly submit: (input: UserMessageTurnAdmission) => Promise<ActivateTurnResult>;
  readonly onAccepted?: (
    result: Extract<ActivateTurnResult, { readonly accepted: true }>,
  ) => void | Promise<void>;
  readonly beforeStart?: () => void | Promise<void>;
}

export interface ConsumedSteeringMessageInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly message: AgentHostSteeringMessage;
}

/**
 * Durable QA capture seam.
 *
 * Structurally the subset of the Session Clio capture that delivery needs; it is
 * declared here so the conversation layer does not depend on the capture module.
 */
export interface SessionClioDeliveryCapture {
  admitQuery(input: {
    readonly sessionId: string;
    readonly queryId: string;
    readonly genuineUserQueryText: string;
    readonly originalInstructionText: string;
    readonly source: string;
    readonly occurredAtMs: number;
    readonly turnId?: string;
  }): Promise<void>;
  bindTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly queryIds: readonly string[];
  }): Promise<void>;
}

export interface UserMessageTurnDelivery {
  deliver(input: UserMessageTurnDeliveryInput): Promise<ActivateTurnResult>;
  consumeSteering(input: ConsumedSteeringMessageInput): Promise<void>;
}

export interface UserMessageTurnDeliveryServiceOptions {
  readonly messages: Pick<UserMessageCommitService, 'commit'>;
  readonly stream: Pick<SessionStreamService, 'write'>;
  readonly queryCollapse: {
    readonly resolveQueryKey: (
      sessionId: string,
      turnId: string,
      input?: { readonly reuseLatestVisibleQuery: boolean },
    ) => Promise<string>;
    readonly start: (input: {
      readonly sessionId: string;
      readonly queryKey: string;
      readonly currentTurnId: string;
    }) => Promise<QueryCollapseViewState>;
  };
  readonly beforeExecution?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly provenance: SubmitTurnSubmission['provenance'];
  }) => void | Promise<void>;
  /**
   * Durable QA capture, awaited on the real delivery path.
   *
   * This is deliberately not a detached best-effort observer: a Query must be
   * durable before its Turn executes, and an observer that is never drained at
   * shutdown cannot promise that.
   */
  readonly sessionClio?: SessionClioDeliveryCapture;
  readonly makeTurnId?: () => string;
  readonly nowMs?: () => number;
}

/** Commits visible user Messages only after durable Turn acceptance or steer consumption. */
export class UserMessageTurnDeliveryService implements UserMessageTurnDelivery {
  private readonly makeTurnId: () => string;

  constructor(private readonly options: UserMessageTurnDeliveryServiceOptions) {
    this.makeTurnId = options.makeTurnId ?? (() => `turn_${randomUUID()}`);
  }

  deliver(input: UserMessageTurnDeliveryInput): Promise<ActivateTurnResult> {
    return executeDelivery(this.options, {
      ...input,
      requestedTurnId: input.requestedTurnId ?? this.makeTurnId(),
      submittedAtMs: input.queryOccurredAtMs ?? (this.options.nowMs ?? Date.now)(),
    });
  }

  async consumeSteering(input: ConsumedSteeringMessageInput): Promise<void> {
    // Steering binds at actual consumption, before the visible projection gate:
    // a hidden steer that carried no admitted Query is a no-op inside bindTurn,
    // so ordering here cannot invent one.
    await this.options.sessionClio?.bindTurn({
      sessionId: input.sessionId,
      turnId: input.turnId,
      queryIds: [sessionClioSteeringQueryId(input.message)],
    });
    const delivery = input.message.delivery;
    if (!shouldProjectMessage(delivery)) return;
    const attachments = deliveryAttachments(delivery, input.message.message.attachments);
    const queryKey = await resolveQueryKeyForTurn(this.options, input.sessionId, input.turnId);
    // 此处只处理当前 Turn 的追加消息；启动新 Turn 的 task 输入走 deliver()。
    // task 追加、IM 追加（channel-steer）与用户 steer 使用相同的展示标记，
    // 避免被拆成新的对话轮次。只影响展示，不改变 channel-steer 的执行语义。
    const displayAsUserSteer = displaysAsUserSteer(input.message);
    const commit = await commitMessage(this.options, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      queryKey,
      ...(displayAsUserSteer ? { kind: STEERED_USER_MESSAGE_KIND } : {}),
      messageKey:
        input.message.messageKey ??
        `steer:${input.message.producerId}:${input.message.idempotencyKey}`,
      ...(input.message.unconsumedFromTurnIds
        ? { unconsumedFromTurnIds: input.message.unconsumedFromTurnIds }
        : {}),
      ...(input.message.userMessageId ? { userMessageId: input.message.userMessageId } : {}),
      unstartedFromTurnIds: input.message.unstartedFromTurnIds,
      content: projectedMessageContent(delivery, input.message.message.text),
      inputContent: input.message.message.text,
      ...(attachments ? { attachments } : {}),
      ...(input.message.sourceMessageId ? { sourceMessageId: input.message.sourceMessageId } : {}),
      provenance: input.message.provenance,
      ...(input.message.createdAt !== undefined ? { timestamp: input.message.createdAt } : {}),
    });
    projectCommitted(this.options, commit);
  }
}

function displaysAsUserSteer(message: AgentHostSteeringMessage): boolean {
  return (
    isUserSteeringProducer(message.producerId) ||
    message.producerId === CHANNEL_STEER_PRODUCER_ID ||
    message.provenance.source === 'task'
  );
}

type PreparedDeliveryInput = UserMessageTurnDeliveryInput & {
  readonly requestedTurnId: string;
  /**
   * Submission instant. The queue path supplies the item's enqueue time; the
   * direct path is stamped at delivery entry, which is the earliest instant the
   * runtime observes the submission and is before any prompt assembly.
   */
  readonly submittedAtMs: number;
};

async function executeDelivery(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
): Promise<ActivateTurnResult> {
  const start = createStartFence();
  const visibleQuery = shouldProjectMessage(input);
  const genuineUserQueryText = resolveGenuineUserQueryText({
    input: input.input,
    provenance: input.provenance,
    delivery: input,
  });
  let result: ActivateTurnResult | undefined;
  let accepted: Extract<ActivateTurnResult, { readonly accepted: true }> | undefined;
  try {
    await input.beforeSubmit?.(input.requestedTurnId);
    result = await input.submit({
      requestedTurnId: input.requestedTurnId,
      executionStart: start.promise,
      genuineUserQueryText,
      // A completion summary is visible, but its input remains an internal continuation.
      requiresInputReview: visibleQuery && input.provenance.source !== 'background-task',
    });
    if (!result.accepted) {
      if (result.reason !== 'duplicate') {
        await captureSessionClioQuery(options, input, undefined, genuineUserQueryText);
      }
      start.release();
      await repairDuplicateMessage(options, input, result);
      return result;
    }
    accepted = result;
    // Capture before acceptance callbacks or projection can fail. The start
    // fence still prevents the Turn from consuming input until delivery ends.
    await captureSessionClioQuery(options, input, result.turnId, genuineUserQueryText);
    await completeAcceptedDelivery(options, input, result, visibleQuery);
    start.release();
    return result;
  } catch (error) {
    // A submission error is still a genuine unanswered Query, not a duplicate
    // or evidence that a Turn consumed it.
    if (!result) await captureSessionClioQuery(options, input, undefined, genuineUserQueryText);
    if (
      accepted &&
      input.propagateDeliveryFailure &&
      !isDeterministicUserMessageCommitRejection(error)
    ) {
      start.fail(error);
      throw error;
    }
    return handleDeliveryFailure(error, accepted, start);
  }
}

async function repairDuplicateMessage(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  result: Extract<ActivateTurnResult, { readonly accepted: false }>,
): Promise<void> {
  if (result.reason !== 'duplicate' || !shouldProjectMessage(input)) return;
  const stableQueryKey = await resolveQueryKeyForTurn(options, input.sessionId, result.turnId);
  await commitTurnMessages(options, input, result.turnId, stableQueryKey);
}

async function completeAcceptedDelivery(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  result: Extract<ActivateTurnResult, { readonly accepted: true }>,
  visibleQuery: boolean,
): Promise<void> {
  await input.onAccepted?.(result);
  const queryKey = await resolveQueryKey(options, input, visibleQuery);
  if (visibleQuery) {
    await commitTurnMessages(options, input, result.turnId, queryKey);
  }
  await startQueryCollapse(options, input.sessionId, result.turnId, queryKey);
  await input.beforeStart?.();
  await observeBeforeExecution(options, input, result.turnId);
}

/**
 * Records an accepted or failed submission before execution or projection.
 *
 * Queued/steering Queries are already admitted and are only bound on acceptance.
 * A rejected or throwing direct submission remains unbound; sealing preserves
 * it as unanswered without inventing consumption. Duplicate submissions skip
 * this helper entirely.
 */
async function captureSessionClioQuery(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  turnId: string | undefined,
  genuineUserQueryText: string,
): Promise<void> {
  const clio = options.sessionClio;
  if (!clio) return;
  if (input.admittedQueryId) {
    if (turnId) {
      await clio.bindTurn({
        sessionId: input.sessionId,
        turnId,
        queryIds: [input.admittedQueryId],
      });
    }
    return;
  }
  await clio.admitQuery({
    sessionId: input.sessionId,
    queryId: sessionClioDirectQueryId(turnId ?? input.requestedTurnId),
    genuineUserQueryText,
    originalInstructionText: input.input.text,
    source: input.provenance.source,
    occurredAtMs: input.submittedAtMs,
    ...(turnId ? { turnId } : {}),
  });
}

async function startQueryCollapse(
  options: UserMessageTurnDeliveryServiceOptions,
  sessionId: string,
  turnId: string,
  queryKey: string,
): Promise<void> {
  try {
    const state = await options.queryCollapse.start({
      sessionId,
      queryKey,
      currentTurnId: turnId,
    });
    writeQueryCollapseView(options.stream, state);
  } catch {
    // The accepted Turn and durable Message remain valid when the display sidecar is unavailable.
  }
}

async function resolveQueryKey(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  visibleQuery: boolean,
): Promise<string> {
  return resolveQueryKeyForTurn(options, input.sessionId, input.requestedTurnId, {
    reuseLatestVisibleQuery: shouldReuseLatestVisibleQuery(input, visibleQuery),
  });
}

function shouldReuseLatestVisibleQuery(
  input: PreparedDeliveryInput,
  visibleQuery: boolean,
): boolean {
  if (visibleQuery) return false;
  return input.input.origin?.kind !== 'background-task-terminal';
}

async function resolveQueryKeyForTurn(
  options: UserMessageTurnDeliveryServiceOptions,
  sessionId: string,
  turnId: string,
  input?: { readonly reuseLatestVisibleQuery: boolean },
): Promise<string> {
  try {
    return await options.queryCollapse.resolveQueryKey(sessionId, turnId, input);
  } catch {
    return queryCollapseQueryKey(turnId);
  }
}

function handleDeliveryFailure(
  error: unknown,
  accepted: Extract<ActivateTurnResult, { readonly accepted: true }> | undefined,
  start: StartFence,
): ActivateTurnResult {
  if (accepted) {
    start.fail(error);
    return accepted;
  }
  start.release();
  if (error instanceof UserMessageCommitAdmissionError) {
    return { accepted: false, reason: error.reason };
  }
  if (error instanceof UserMessageCommitConflictError) {
    return { accepted: false, reason: 'ingress-conflict' };
  }
  throw error;
}

async function commitTurnMessages(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  turnId: string,
  queryKey: string,
): Promise<void> {
  if (!input.immediateSendBatch) {
    projectCommitted(options, await commitTurnMessage(options, input, turnId, queryKey));
    return;
  }
  for (const member of input.immediateSendBatch.members) {
    if (!shouldProjectMessage(member.message)) continue;
    const commit = await commitMessage(options, {
      sessionId: input.sessionId,
      turnId,
      queryKey,
      unstartedFromTurnIds: [
        ...(input.unstartedFromTurnIds ?? []),
        ...(member.unstartedFromTurnIds ?? []),
      ],
      messageKey: member.messageKey,
      userMessageId: member.userMessageId,
      content: projectedMessageContent(member.message, member.message.content),
      inputContent: member.message.content,
      timestamp: member.createdAt,
      ...(member.unconsumedFromTurnIds
        ? { unconsumedFromTurnIds: member.unconsumedFromTurnIds }
        : {}),
      attachments:
        member.message.displayAttachments ??
        member.message.attachments.map((attachment) => ({ ...attachment })),
      ...(member.sourceMessageId ? { sourceMessageId: member.sourceMessageId } : {}),
      provenance: member.provenance,
    });
    projectCommitted(options, commit);
  }
}

async function commitTurnMessage(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  turnId: string,
  queryKey?: string,
): Promise<CommittedUserMessage> {
  const attachments = deliveryAttachments(input, input.input.attachments);
  return commitMessage(options, {
    sessionId: input.sessionId,
    turnId,
    unstartedFromTurnIds: input.unstartedFromTurnIds,
    messageKey: input.messageKey ?? `turn:${turnId}`,
    ...(input.userMessageId ? { userMessageId: input.userMessageId } : {}),
    content: projectedMessageContent(input, input.input.text),
    inputContent: input.input.text,
    ...(queryKey ? { queryKey } : {}),
    ...(attachments ? { attachments } : {}),
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
    provenance: input.provenance,
    ...(input.createdAt !== undefined ? { timestamp: input.createdAt } : {}),
  });
}

function commitMessage(
  options: UserMessageTurnDeliveryServiceOptions,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly messageKey: string;
    readonly userMessageId?: UserMessageId;
    readonly content: string;
    readonly inputContent: string;
    readonly timestamp?: number;
    readonly unconsumedFromTurnIds?: readonly string[];
    readonly unstartedFromTurnIds?: readonly string[];
    readonly kind?: string;
    readonly queryKey?: string;
    readonly attachments?: readonly UserMessageAttachment[];
    readonly sourceMessageId?: string;
    readonly provenance: SubmitTurnSubmission['provenance'];
    readonly clientIntent?: string;
  },
): Promise<CommittedUserMessage> {
  const context = sourceContext(input.provenance);
  // History repair reads the original input from editContent when the display row differs.
  const editContent =
    input.inputContent !== input.content &&
    (resolveInputWakeReason(input) === 'task_report' ||
      parsePluginMentions(input.inputContent).length > 0)
      ? { editContent: input.inputContent }
      : {};
  return retryUserMessageCommit(() =>
    options.messages.commit({
      sessionId: input.sessionId,
      turnId: input.turnId,
      unstartedFromTurnIds: input.unstartedFromTurnIds,
      messageKey: input.messageKey,
      ...(input.userMessageId ? { userMessageId: input.userMessageId } : {}),
      content: input.content,
      ...editContent,
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
      ...(input.unconsumedFromTurnIds
        ? { unconsumedFromTurnIds: input.unconsumedFromTurnIds }
        : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.queryKey ? { queryKey: input.queryKey } : {}),
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      source:
        input.clientIntent === 'cloud-handoff' ? 'cloud_session_handoff' : input.provenance.source,
      ...(context ? { sourceContext: context } : {}),
    }),
  );
}

export function shouldProjectMessage(
  input:
    | {
        readonly hideUserMessage?: boolean;
        readonly displayContent?: string;
        readonly displayAttachments?: readonly Readonly<Record<string, unknown>>[];
      }
    | undefined,
): boolean {
  if (!input) return true;
  return input.hideUserMessage !== true || hasDisplayContent(input);
}

export function projectedMessageContent(
  input: { readonly displayContent?: string } | undefined,
  fallback: string,
): string {
  return hasDisplayContent(input) ? input.displayContent : fallback;
}

function hasDisplayContent(
  input: { readonly displayContent?: string } | undefined,
): input is { readonly displayContent: string } {
  return typeof input?.displayContent === 'string' && input.displayContent.length > 0;
}

function deliveryAttachments(
  delivery: { readonly displayAttachments?: readonly UserMessageAttachment[] } | undefined,
  execution: SubmitTurnSubmission['input']['attachments'],
): readonly UserMessageAttachment[] | undefined {
  const attachments = delivery?.displayAttachments ?? execution;
  return attachments?.map((attachment) => ({ ...attachment }));
}

function sourceContext(
  provenance: SubmitTurnSubmission['provenance'],
): Readonly<Record<string, unknown>> | undefined {
  const context = provenance.sourceContext;
  if (!context) return undefined;
  const { channelContext: nested, ...outer } = context;
  return nested && typeof nested === 'object' && !Array.isArray(nested)
    ? { ...outer, ...(nested as Readonly<Record<string, unknown>>) }
    : { ...context };
}

function projectCommitted(
  options: UserMessageTurnDeliveryServiceOptions,
  commit: CommittedUserMessage,
): void {
  publish(options, commit);
}

function publish(
  options: UserMessageTurnDeliveryServiceOptions,
  commit: CommittedUserMessage,
): void {
  try {
    options.stream.write({
      identity: `message:${commit.message.msg_id}`,
      sessionId: commit.sessionId,
      turnId: commit.turnId,
      kind: 'message-committed',
      data: { messages: [commit.message] },
    });
  } catch {
    // Durable Message commit is authoritative; resume replays it if live publication fails.
  }
}

async function observeBeforeExecution(
  options: UserMessageTurnDeliveryServiceOptions,
  input: PreparedDeliveryInput,
  turnId: string,
): Promise<void> {
  try {
    await options.beforeExecution?.({
      sessionId: input.sessionId,
      turnId,
      provenance: input.provenance,
    });
  } catch {
    // Product feedback such as Channel typing must not fail an accepted Turn.
  }
}

interface StartFence {
  readonly promise: Promise<void>;
  release(): void;
  fail(error: unknown): void;
}

function createStartFence(): StartFence {
  let resolveStart: (() => void) | undefined;
  let rejectStart: ((error: unknown) => void) | undefined;
  let settled = false;
  return {
    promise: new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    }),
    release: () => {
      if (settled) return;
      settled = true;
      resolveStart?.();
    },
    fail: (error) => {
      if (settled) return;
      settled = true;
      rejectStart?.(error);
    },
  };
}

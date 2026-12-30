import {
  toPiUserMessage,
  type RunTurnInput,
  type SteeringPollContext,
  type UserMessageInput,
} from '@mavis/agent-core/pi-turn-runner';
import type { ToolExecutionContext } from '@mavis/agent-core/tools';
import type { PluginHookCoordinator } from '@mavis/plugin-hooks';
import {
  emitLocalPluginHookWarnings,
  renderPluginHookRejectionReminder,
} from '../assembly/local-turn-plugin-hooks.js';
import type { AgentExecutionSnapshot } from '../preparation/contracts.js';
import { createWakeLineMessage, resolveInputWakeReason } from '../preparation/turn-wake-reasons.js';
import { createRecallPointersMessage } from './turn-state-layer/state-delta-message.js';
import { isHandedBackOnClose, isUserSteeringProducer } from '../runner/contracts.js';
import type { AgentHostSteeringMessage, LocalTurnExecutionInput } from '../runner/contracts.js';
import { AgentHostTurnCloseError } from '../runner/turn-close-error.js';
import type {
  LocalRuntimeTurnExecutorOptions,
  LocalRuntimeTurnRunnerInput,
  PreparedSteeringUserMessage,
} from './contracts.js';
import { joinUserPrompt } from './prompt.js';

type PiAgentMessage = NonNullable<RunTurnInput['history']>[number];
const MAX_PLUGIN_STOP_CONTINUATIONS = 8;

type ReconcileSteeringFn = (
  message: AgentHostSteeringMessage,
) => AgentHostSteeringMessage | undefined | Promise<AgentHostSteeringMessage | undefined>;

async function reconcileSteeringBatchClaim(
  claim: AgentHostSteeringMessage,
  batchMembers: readonly AgentHostSteeringMessage[],
  reconcile: ReconcileSteeringFn,
): Promise<AgentHostSteeringMessage | undefined> {
  const nextMembers: AgentHostSteeringMessage[] = [];
  for (const member of batchMembers) {
    const reconciled = await reconcile(member);
    if (reconciled) nextMembers.push(reconciled);
  }
  if (nextMembers.length === 0) return undefined;
  const unchanged =
    nextMembers.length === batchMembers.length &&
    nextMembers.every((member, index) => member === batchMembers[index]);
  return unchanged ? claim : { ...claim, batchMembers: nextMembers };
}

async function drainReconciledSteeringClaims(
  control: LocalTurnExecutionInput['control'],
  reconcile?: ReconcileSteeringFn,
): Promise<readonly AgentHostSteeringMessage[]> {
  const rawClaims = await control.drainSteering();
  if (!reconcile || rawClaims.length === 0) return rawClaims;
  const claims: AgentHostSteeringMessage[] = [];
  const supersededClaims: AgentHostSteeringMessage[] = [];
  try {
    for (const claim of rawClaims) {
      const reconciled = claim.batchMembers
        ? await reconcileSteeringBatchClaim(claim, claim.batchMembers, reconcile)
        : await reconcile(claim);
      if (reconciled) claims.push(reconciled);
      else supersededClaims.push(claim);
    }
  } catch (error) {
    await control.restoreSteering(rawClaims);
    throw error;
  }
  if (supersededClaims.length > 0) await control.ackSteering(supersededClaims);
  return claims;
}

/**
 * Wait for the Turn's own background shell only at a natural exit with
 * nothing else to run; never once the Turn's work is closed.
 */
export function waitsForChildBash(
  context: SteeringPollContext | undefined,
  messageCount: number,
  continuation: Pick<LocalRuntimeTurnRunnerInput, 'shouldStopAfterSteering'>,
): boolean {
  return (
    context?.boundary === 'exit' &&
    context.workClosed !== true &&
    messageCount === 0 &&
    !continuation.shouldStopAfterSteering?.()
  );
}

// Match the queue's batch rule: the last explicit choice wins. Desktop model
// selections are usually stored on the session instead of sent with the text.
function desktopSteeringModel(messages: readonly AgentHostSteeringMessage[]) {
  let desktop = false;
  let selection: AgentHostSteeringMessage['requeueModel'];
  for (const message of messages) {
    if (!isUserSteeringProducer(message.producerId) || message.producerId === 'miniapp-steer')
      continue;
    desktop = true;
    selection = message.requeueModel ?? message.message.model ?? selection;
  }
  return desktop ? { selection } : undefined;
}

export function createContinuationControl(
  input: Pick<
    LocalTurnExecutionInput,
    | 'lease'
    | 'control'
    | 'registerCanonicalUserMessageIds'
    | 'pluginHooks'
    | 'session'
    | 'steeringModelChanged'
  >,
  prepare: (input: AgentHostSteeringMessage) => Promise<PreparedSteeringUserMessage>,
  onConsumed: LocalRuntimeTurnExecutorOptions<
    AgentExecutionSnapshot,
    ToolExecutionContext
  >['onSteeringConsumed'],
  options: {
    readonly coordinator: PluginHookCoordinator;
    readonly replyToSteeringThroughSendToUser?: boolean;
    /**
     * A trusted coordinator Bunny Turn: a steered user message is preceded by a
     * hidden `<wake reasons="user" />` line in history so Bunny answers it first.
     */
    readonly wakeLineBeforeUserSteering?: boolean;
    /**
     * Bunny's main conversation: hidden pointers to earlier user words that a
     * steered user message may refer to (spec 15.7); empty when there are none.
     */
    readonly recallPointers?: RecallPointers;
    readonly onAcceptedInput?: (item: AgentHostSteeringMessage | undefined) => void;
    readonly reconcileSteering?: (
      message: AgentHostSteeringMessage,
    ) => AgentHostSteeringMessage | undefined | Promise<AgentHostSteeringMessage | undefined>;
  },
): Pick<
  LocalRuntimeTurnRunnerInput,
  'getSteeringMessages' | 'shouldStopAfterSteering' | 'tryBeginClose'
> {
  const { control } = input;
  const { coordinator } = options;
  // Only Bunny's main conversation answers steering through send_to_user and
  // needs the reminder; elsewhere a steered message stays a plain user message.
  const replyReminder = options.replyToSteeringThroughSendToUser
    ? "First use send_to_user to respond naturally to the user's pending messages (including any earlier unanswered one in this turn unless superseded), then continue any work that still applies."
    : undefined;
  const hookFollowUps: PiAgentMessage[] = [];
  const pluginStopState: PluginStopState = { coordinator, active: false, continuationCount: 0 };
  let stopAfterSteering = false;
  return {
    getSteeringMessages: async (context) => {
      const claims = await drainReconciledSteeringClaims(control, options.reconcileSteering);
      const messages = claims.flatMap((message) => message.batchMembers ?? [message]);
      // Exit-boundary rule (immediate-send-steering Decision v2): user
      // steering never extends a finished answer. It stays unconsumed so the
      // close that follows an empty poll requeues it as a fresh query, while
      // non-user producers keep injecting into the current turn.
      let deferUserProducers = context?.boundary === 'exit';
      const prepared: PiAgentMessage[] = [];
      const replyTargets: ReturnType<typeof toPiUserMessage>[] = [];
      let batched = context?.resendBatch === true;
      const batchId = snapshotBatchId(messages, input.lease.turnId);
      const prepareAccepted = (message: AgentHostSteeringMessage, additionalContext?: string) =>
        prepareAcceptedPluginSteeringMessage(message, prepare, additionalContext);
      const acceptedUserMessageIds: Array<{
        id: NonNullable<(typeof messages)[number]['userMessageId']>;
        batchId?: string;
      }> = [];
      const consumed = new Set<number>();
      // Deferred entries, a stopping prompt, and every item after it remain
      // unconsumed. Restore them in one FIFO claim ahead of newer arrivals.
      const restoreUnconsumed = async (): Promise<void> => {
        const accepted = new Set(messages.filter((_, index) => consumed.has(index)));
        const unconsumed = claims.filter(
          (claim) => !(claim.batchMembers ?? [claim]).every((message) => accepted.has(message)),
        );
        if (unconsumed.length > 0) await control.restoreSteering(unconsumed);
      };
      const wakeLines = createWakeLineWriter(
        options.wakeLineBeforeUserSteering === true,
        options.recallPointers,
      );
      /**
       * One drained message of this poll. Resolves `true` when a Plugin Hook
       * stopped the Turn, which is where the old loop `break`ed; `false` is the
       * old `continue` and the ordinary path. Every branch, its order and its
       * side effects are unchanged — this only gives them their own frame.
       */
      const consumeOne = async (
        index: number,
        message: (typeof messages)[number],
      ): Promise<boolean> => {
        if (
          deferUserProducers &&
          isHandedBackOnClose(message.producerId, context?.workClosed === true)
        ) {
          return false;
        }
        const result = await preparePluginSteeringMessage(
          input,
          message,
          prepareAccepted,
          coordinator,
        );
        if (result.kind === 'stop') {
          stopAfterSteering = true;
          consumed.clear();
          prepared.length = 0;
          replyTargets.length = 0;
          acceptedUserMessageIds.length = 0;
          // The visible runtime warning explains why this turn stopped.
          return true;
        }
        consumed.add(index);
        const fromUser = !result.hookDenied && isUserSteer(message);
        prepared.push(...wakeLines.before(message, fromUser));
        let memberBatchId: string | undefined;
        if (result.userBatchMember) {
          memberBatchId = batchId;
          batched = true;
        }
        const preparedMessage = markBatchMessage(result.message, memberBatchId, message.createdAt);
        prepared.push(preparedMessage);
        if (fromUser) {
          replyTargets.push(preparedMessage);
        }
        if (result.acceptedUserMessageId) {
          acceptedUserMessageIds.push({
            id: result.acceptedUserMessageId,
            batchId: memberBatchId,
          });
        }
        return false;
      };
      /** Report every consumed message in index order, once, after the pass. */
      const reportConsumed = async (): Promise<void> => {
        for (const index of consumed) {
          await onConsumed?.({
            sessionId: input.lease.sessionId,
            turnId: input.lease.turnId,
            message: messages[index]!,
          });
        }
      };
      try {
        // A different provider needs fresh credentials, tools and history preparation.
        // Hand the original claims back through the normal exit path, after tool results.
        if (!deferUserProducers && input.steeringModelChanged) {
          const desktop = desktopSteeringModel(messages);
          if (desktop && (await input.steeringModelChanged(desktop.selection))) {
            deferUserProducers = true;
            // Non-user messages still need the running Turn to consume them.
            stopAfterSteering = messages.every((message) =>
              isUserSteeringProducer(message.producerId),
            );
          }
        }
        for (const [index, message] of messages.entries()) {
          if (await consumeOne(index, message)) break;
        }
        await reportConsumed();
      } catch (error) {
        consumed.clear();
        await restoreUnconsumed();
        throw error;
      }
      await restoreUnconsumed();
      registerBatchIdentities(input, acceptedUserMessageIds);
      notifyReplyInput(options.onAcceptedInput, consumed, messages, acceptedUserMessageIds);
      const accepted = new Set(messages.filter((_, index) => consumed.has(index)));
      const completeClaims = claims.filter((claim) =>
        (claim.batchMembers ?? [claim]).every((message) => accepted.has(message)),
      );
      if (completeClaims.length > 0) await control.ackSteering(completeClaims);
      if (replyReminder) appendSteeringReplyReminder(replyTargets, batched, replyReminder);
      return [...hookFollowUps.splice(0), ...prepared];
    },
    shouldStopAfterSteering: () => stopAfterSteering,
    tryBeginClose: async (closeContext) => {
      const closeOptions = {
        ...(closeContext.workClosed === true ? { workClosed: true } : {}),
        ...(closeContext.final === true ? { final: true } : {}),
      };
      const result = await control.tryBeginClose(
        Object.keys(closeOptions).length > 0 ? closeOptions : undefined,
      );
      if (result.closed) {
        // A final close follows a refused request: a Stop hook asking to
        // continue could not be honored, so the Turn just ends.
        if (input.pluginHooks?.length && closeContext.final !== true) {
          return finishPluginStopAndTrack(input, hookFollowUps, closeContext, pluginStopState);
        }
        coordinator.completeTurn(input.lease.sessionId);
        return true;
      }
      if (result.reason === 'steer-pending') return false;
      throw new AgentHostTurnCloseError(
        result.reason,
        result.reason === 'aborted' ? result.abortReason : undefined,
      );
    },
  };
}

/**
 * Hidden `<wake reasons="user" />` lines for one steering poll: one before each
 * run of adjacent user messages, none for input a Plugin Hook replaced. The
 * user's own message stays byte-identical.
 */
/** Pointers for a steered user message, given its words and its own message IDs. */
type RecallPointers = (steered: {
  readonly userText: string;
  readonly currentMessageIds: readonly string[];
}) => string;

function isUserSteer(message: AgentHostSteeringMessage): boolean {
  return (
    resolveInputWakeReason({ provenance: message.provenance, origin: message.message.origin }) ===
    'user'
  );
}

function createWakeLineWriter(enabled: boolean, recallPointers?: RecallPointers) {
  let previousUserSteer = false;
  return {
    before(message: AgentHostSteeringMessage, fromUser: boolean): PiAgentMessage[] {
      const userSteer = enabled && fromUser;
      const first = userSteer && !previousUserSteer;
      previousUserSteer = userSteer;
      const timestamp = message.createdAt ?? Date.now();
      const pointers = fromUser
        ? recallPointersOf(recallPointers, {
            userText: message.genuineUserQueryText,
            currentMessageIds: message.userMessageId ? [message.userMessageId] : [],
          })
        : '';
      return [
        ...(first ? [createWakeLineMessage(['user'], timestamp)] : []),
        ...(pointers ? [createRecallPointersMessage(pointers, timestamp) as PiAgentMessage] : []),
      ];
    },
  };
}

/** A failed lookup never holds up the steered message. */
function recallPointersOf(
  recallPointers: RecallPointers | undefined,
  steered: Parameters<RecallPointers>[0],
): string {
  if (!recallPointers || !steered.userText.trim()) return '';
  try {
    return recallPointers(steered);
  } catch {
    return '';
  }
}

interface PluginStopState {
  readonly coordinator: PluginHookCoordinator;
  active: boolean;
  continuationCount: number;
}

async function finishPluginStopAndTrack(
  input: Pick<LocalTurnExecutionInput, 'lease' | 'control' | 'pluginHooks' | 'session'>,
  hookFollowUps: PiAgentMessage[],
  closeContext: { readonly lastAssistantMessage?: string },
  state: PluginStopState,
): Promise<boolean> {
  const closed = await finishPluginStop(
    input,
    hookFollowUps,
    {
      stopHookActive: state.active,
      stopContinuationCount: state.continuationCount,
      ...(closeContext.lastAssistantMessage
        ? { lastAssistantMessage: closeContext.lastAssistantMessage }
        : {}),
    },
    state.coordinator,
  );
  if (!closed) {
    state.active = true;
    state.continuationCount += 1;
  }
  return closed;
}

async function preparePluginSteeringMessage(
  input: Pick<
    LocalTurnExecutionInput,
    | 'lease'
    | 'control'
    | 'pluginHooks'
    | 'pluginHookRuntimeContext'
    | 'pluginHookEventReporter'
    | 'session'
  >,
  message: AgentHostSteeringMessage,
  prepareAccepted: (
    message: AgentHostSteeringMessage,
    additionalContext?: string,
  ) => Promise<ReturnType<typeof toPiUserMessage>>,
  coordinator: PluginHookCoordinator,
): Promise<
  | { readonly kind: 'stop' }
  | {
      readonly kind: 'continue';
      readonly message: ReturnType<typeof toPiUserMessage>;
      readonly userBatchMember: boolean;
      /** A Plugin Hook replaced the message with its rejection reminder. */
      readonly hookDenied?: true;
      readonly acceptedUserMessageId?: NonNullable<AgentHostSteeringMessage['userMessageId']>;
    }
> {
  const hookResult = input.pluginHooks?.length
    ? await coordinator.runEvent(
        input.pluginHooks,
        {
          event: 'UserPromptSubmit',
          sessionId: input.lease.sessionId,
          turnId: input.lease.turnId,
          cwd: input.session.workspaceDir,
          ...input.pluginHookRuntimeContext,
          payload: { prompt: message.message.text, source: 'steer' },
        },
        input.lease.signal,
      )
    : undefined;
  if (hookResult) {
    await emitLocalPluginHookWarnings({
      reporter: input.pluginHookEventReporter,
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      event: 'UserPromptSubmit',
      result: hookResult,
      ...(hookResult.decision.continue === false
        ? {
            message:
              hookResult.decision.stopReason ??
              hookResult.decision.reason ??
              'Queued prompt stopped by Plugin Hook.',
          }
        : {}),
    });
  }
  if (hookResult?.decision.continue === false) {
    return { kind: 'stop' };
  }
  if (hookResult?.decision.decision === 'deny') {
    return {
      kind: 'continue',
      message: toPiUserMessage({
        text: renderPluginHookRejectionReminder(hookResult.decision.reason),
      }),
      userBatchMember: false,
      hookDenied: true,
      acceptedUserMessageId: undefined,
    };
  }
  const piMessage = await prepareAccepted(message, hookResult?.decision.additionalContext);
  return {
    kind: 'continue',
    message: piMessage,
    userBatchMember: isUserSteeringProducer(message.producerId),
    acceptedUserMessageId: message.userMessageId,
  };
}

async function prepareAcceptedPluginSteeringMessage(
  message: AgentHostSteeringMessage,
  prepare: (input: AgentHostSteeringMessage) => Promise<PreparedSteeringUserMessage>,
  additionalContext: string | undefined,
): Promise<ReturnType<typeof toPiUserMessage>> {
  const prepared = await prepare(message);
  const userMessage = appendPluginHookContext(
    withGenuineQueryProvenance(prepared.userMessage, prepared.genuineUserQueryText),
    additionalContext,
  );
  return toPiUserMessage(userMessage);
}

/** Pi sends a batch together; unbatched messages may each start their own model request. */
function appendSteeringReplyReminder(
  users: ReturnType<typeof toPiUserMessage>[],
  batched: boolean,
  reminder: string,
): void {
  for (const user of batched ? users.slice(-1) : users) {
    // toPiUserMessage creates this text block before any attachments.
    const text = user.content[0];
    if (typeof text !== 'string' && text?.type === 'text') {
      text.text += `\n\n<system-reminder>${reminder}</system-reminder>`;
    }
  }
}

function appendPluginHookContext(
  message: UserMessageInput,
  additionalContext: string | undefined,
): UserMessageInput {
  if (!additionalContext) return message;
  return {
    ...message,
    text: `${message.text}\n\n<plugin-hook-context>\n${additionalContext}\n</plugin-hook-context>`,
  };
}

async function finishPluginStop(
  input: Pick<
    LocalTurnExecutionInput,
    | 'lease'
    | 'control'
    | 'pluginHooks'
    | 'pluginHookRuntimeContext'
    | 'pluginHookEventReporter'
    | 'session'
  >,
  hookFollowUps: PiAgentMessage[],
  context: {
    readonly stopHookActive: boolean;
    readonly stopContinuationCount: number;
    readonly lastAssistantMessage?: string;
  },
  coordinator: PluginHookCoordinator,
): Promise<boolean> {
  const result = await coordinator.finishTurn({
    handlers: input.pluginHooks ?? [],
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    cwd: input.session.workspaceDir,
    ...input.pluginHookRuntimeContext,
    stopHookActive: context.stopHookActive,
    ...(context.lastAssistantMessage ? { lastAssistantMessage: context.lastAssistantMessage } : {}),
    signal: input.lease.signal,
  });
  await emitLocalPluginHookWarnings({
    reporter: input.pluginHookEventReporter,
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    event: input.session.parentSessionId ? 'SubagentStop' : 'Stop',
    result,
  });
  const decision = result.decision;
  if (decision.continue === false) {
    coordinator.completeTurn(input.lease.sessionId);
    return true;
  }
  if (decision.continuePrompt) {
    // The Stop hook runs after the close was won, so continuing must reopen
    // the Turn first; otherwise every tool call in the continuation is
    // refused at the closed tool-result seam.
    if (
      context.stopContinuationCount >= MAX_PLUGIN_STOP_CONTINUATIONS ||
      !(await input.control.cancelClose())
    ) {
      coordinator.completeTurn(input.lease.sessionId);
      return true;
    }
    hookFollowUps.push(toPiUserMessage({ text: decision.continuePrompt }));
    return false;
  }
  coordinator.completeTurn(input.lease.sessionId);
  return true;
}

function markBatchMessage(
  message: ReturnType<typeof toPiUserMessage>,
  batchId: string | undefined,
  timestamp: number | undefined,
): ReturnType<typeof toPiUserMessage> {
  return {
    ...message,
    ...(batchId ? { hostMetadata: { immediateSendBatchId: batchId } } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function snapshotBatchId(
  messages: readonly AgentHostSteeringMessage[],
  turnId: string,
): string | undefined {
  const first = messages.find((message) => isUserSteeringProducer(message.producerId));
  return first ? `${turnId}:${first.producerId}:${first.idempotencyKey}` : undefined;
}

function registerBatchIdentities(
  input: Pick<LocalTurnExecutionInput, 'registerCanonicalUserMessageIds'>,
  identities: readonly {
    id: NonNullable<AgentHostSteeringMessage['userMessageId']>;
    batchId?: string;
  }[],
): void {
  for (const identity of identities) {
    if (identity.batchId) input.registerCanonicalUserMessageIds([identity.id], identity.batchId);
    else input.registerCanonicalUserMessageIds([identity.id]);
  }
}

export function prepareInitialImmediateSendBatch(
  input: LocalTurnExecutionInput,
  preparedBatch: {
    readonly messages: readonly UserMessageInput[] | undefined;
    readonly genuineUserQueryTexts: readonly string[] | undefined;
  },
  ordinary: UserMessageInput,
  prefix: string,
): UserMessageInput[] {
  const batch = input.request.immediateSendBatch;
  if (!batch) return [ordinary];
  const { messages: preparedMessages, genuineUserQueryTexts: preparedGenuineUserQueryTexts } =
    preparedBatch;
  if (!preparedMessages || preparedMessages.length !== batch.members.length) {
    throw new TypeError('Initial batch preparation is incomplete.');
  }
  if (
    preparedGenuineUserQueryTexts !== undefined &&
    preparedGenuineUserQueryTexts.length !== batch.members.length
  ) {
    throw new TypeError('Initial batch genuine-user provenance is incomplete.');
  }
  return batch.members.map((member, index) => {
    const prepared = preparedMessages[index]!;
    return withGenuineQueryProvenance(
      {
        ...prepared,
        text: index === 0 ? joinUserPrompt(prefix, '', '', prepared.text) : prepared.text,
        timestamp: member.createdAt,
        hostMetadata: { ...prepared.hostMetadata, immediateSendBatchId: batch.id },
      },
      preparedGenuineUserQueryTexts?.[index] ?? member.genuineUserQueryText,
    );
  });
}

export function withGenuineQueryProvenance(
  input: UserMessageInput,
  genuineUserQueryText: string,
): UserMessageInput {
  const startOffset = locateGenuineQuery(input.text, genuineUserQueryText);
  if (startOffset !== undefined) {
    return {
      ...input,
      canonicalTextRange: { startOffset, endOffset: startOffset + genuineUserQueryText.length },
    };
  }
  return {
    ...input,
    canonicalTextRange: { startOffset: input.text.length, endOffset: input.text.length },
    genuineUserQueryText,
  };
}

/**
 * The assembled text appends reminders and, for a peer message, wraps the body
 * in an envelope, so the original query is no longer a suffix. A trailing
 * match still wins, which keeps a reminder that repeats the query from moving
 * the range; otherwise the single interior occurrence is used. Repeated
 * occurrences stay unresolved and fall back to the stored query text. An
 * empty query always matches at the end, as it did before the envelope.
 */
function locateGenuineQuery(text: string, query: string): number | undefined {
  const trailing = text.length - query.length;
  if (trailing >= 0 && text.slice(trailing) === query) return trailing;
  const first = text.indexOf(query);
  if (first < 0 || text.indexOf(query, first + 1) >= 0) return undefined;
  return first;
}

/** Pending child Bash keeps the Turn active, so user input must not be deferred to a future Turn. */
export async function resolveChildBashSteeringContext(
  context: SteeringPollContext | undefined,
  childBash: { hasPending(): Promise<boolean> } | undefined,
): Promise<SteeringPollContext | undefined> {
  if (context?.boundary === 'exit' && !context.workClosed && (await childBash?.hasPending())) {
    return { boundary: 'mid-turn' };
  }
  return context;
}

function notifyReplyInput(
  notify: ((item: AgentHostSteeringMessage | undefined) => void) | undefined,
  consumed: ReadonlySet<number>,
  messages: readonly AgentHostSteeringMessage[],
  accepted: readonly { id: string }[],
) {
  if (!notify || !consumed.size) return;
  const [index] = consumed;
  notify(consumed.size === 1 && accepted.length === 1 ? messages[index!] : undefined);
}

/** The Turn's user steering as seen by `interruptOnSteer` tools; absent without a probe. */
export function userSteeringToolContext(
  control: LocalTurnExecutionInput['control'],
): Pick<ToolExecutionContext, 'userSteering'> {
  const { hasPendingUserSteering, steeringSignal } = control;
  if (!hasPendingUserSteering) return {};
  return {
    userSteering: {
      pending: () => hasPendingUserSteering(),
      changed: () => steeringSignal?.(),
    },
  };
}

export function preparePlainSteering(
  input: AgentHostSteeringMessage,
): Promise<PreparedSteeringUserMessage> {
  return Promise.resolve({
    userMessage: { text: input.message.text },
    genuineUserQueryText: input.genuineUserQueryText,
  });
}

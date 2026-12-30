import { toUserModelSelection } from './model-selection.js';
import type {
  AbortSessionReq,
  AbortSessionResp,
  CancelPromptSuggestionReq,
  CancelPromptSuggestionResp,
  ContinueTurnReq,
  EnqueueMessageReq,
  EnqueueMessageResp,
  GetPromptSuggestionReq,
  GetPromptSuggestionResp,
  ModelSelectionInput,
  RequestCompactionReq,
  RequestCompactionResp,
  InspectTurnContinuationReq,
  InspectTurnContinuationResp,
  ResumeSessionReq,
  SendMessageReq,
  SteerSessionReq,
  SteerSessionResp,
  SessionStreamErrorBody,
  SessionStreamFrameView,
} from '@mavis/protocol/local';
import { TurnContinuationState as TurnContinuationStateView } from '@mavis/protocol/local';
import type { ProcessLocalContext, ProcessLocalStreamResult } from '@mavis/conversation-contract';
import type { ConversationSteerInput, ConversationSteerResult } from '@mavis/conversation-contract';
import { isServerOwnedTurnId } from '@mavis/shared/turn-identity';

import {
  isSameSessionAgentName,
  QueueServiceError,
  reportStartedTurn,
  stopUserInput,
  type CommittedQueueCapability,
  type ResumeSessionInput,
  type SessionFrame,
  type SessionStatus,
  type UserInputInbox,
  type UserMessageAttachment,
} from '../../service/session-system/index.js';
import type {
  AgentHostInputAttachment,
  AgentHostUserInput,
  RequestCompactionResult,
  TurnOutputContract,
  TurnService,
  TurnSystemOwner,
} from '../../service/turn-system/index.js';
import {
  BunnyContextResetError,
  DEFAULT_RETRY_CONTINUATION_PROMPT,
} from '../../service/turn-system/index.js';
import {
  AttachmentRegistrationError,
  attachmentRegistrationResponse,
  materializeLocalAttachmentInputs,
  type LocalAttachmentRegistrationPort,
} from './attachment-registration.js';
import type {
  DirectSendDelivery,
  DirectSendInput,
  DirectSendResult,
} from './direct-send-delivery.js';
import {
  buildSessionAbortInput,
  prepareAbortSession,
  type TurnContinuationDelivery,
} from './turn-continuation-delivery.js';
import { ApplicationError } from './errors.js';
import { toGenUiInputFacts, type GenUiAdmissionFacts } from './gen-ui-input.js';
import {
  compactionRejectionError,
  sessionNotFound,
  submissionApplicationError,
} from './turn-rejection-errors.js';
import {
  queuedDedupeKey,
  queuedSendDedupeKey,
  runUserMessage,
  userMessageDedupeKey,
} from './user-input-relay.js';
import { outputContractField } from './output-contract.js';
import type { QueueSteerWorkflow } from './queue-steer-workflow.js';
import { queueServiceApplicationError } from './queue-service-error.js';
import { countApplicationMetric, type ApplicationMetricsClient } from '../session/metrics.js';
import {
  mapV2TurnStreamResult,
  openV2SessionStream,
  type SessionStreamWireOptions,
} from './session-stream-delivery.js';
import { openUndeliveredSideMessageAction } from './undelivered-side-message-send.js';
import type { UndeliveredSideMessages } from './undelivered-side-messages.js';
class WorkspaceInitialSnapshotGateError extends Error {}
const WORKSPACE_INITIAL_SNAPSHOT_FAILED = 'WORKSPACE_INITIAL_SNAPSHOT_FAILED';
const WORKSPACE_INITIAL_SNAPSHOT_FAILED_MESSAGE = 'Workspace snapshot failed';

export interface ConversationSendMessageRequest extends SendMessageReq, GenUiAdmissionFacts {
  /** Readable projection supplied by the process-local composer; content retains transport identity. */
  readonly displayContent?: string;
  /** Process-local caller's Unix-ms deadline; its cancellation owner still enforces it. */
  readonly executionDeadlineAtMs?: number;
  /** Process-local opt-in; emits metadata only, never provider payloads. */
  readonly executionDiagnostics?: boolean;
  /** Provider-neutral native JSON response format for one Turn. */
  readonly outputFormat?: TurnOutputContract;
  /** @deprecated Use outputFormat with type json_schema for new process-local callers. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
}
export interface ConversationSendOptions {
  readonly pausedQueueAction?: 'keep' | 'clear';
}
export interface ConversationApplicationOptions {
  readonly directSend: DirectSendDelivery;
  readonly continuation: TurnContinuationDelivery;
  readonly turn: Pick<
    TurnService,
    | 'submit'
    | 'abort'
    | 'requestCompaction'
    | 'dispatchSessionQueue'
    | 'dispatchQueue'
    | 'inspectContinuation'
    | 'promptSuggestion'
  >;
  readonly queue: Pick<CommittedQueueCapability, 'clearUserManageable' | 'snapshot'>;
  readonly sideChats: {
    relation(sessionId: string): { readonly mainSessionId: string } | undefined;
  };
  readonly stream: {
    resume(input: ResumeSessionInput): AsyncIterableIterator<SessionFrame>;
  };
  readonly sessionReader: {
    find(sessionId: string): Promise<
      | {
          readonly agentName: string;
          readonly status: SessionStatus;
        }
      | undefined
    >;
  };
  readonly attachmentRegistration: LocalAttachmentRegistrationPort;
  readonly threadGoal: {
    pauseActiveForAbort(sessionId: string): Promise<void>;
  };
  readonly steer: (input: ConversationSteerInput) => Promise<ConversationSteerResult>;
  readonly queueSteer: Pick<QueueSteerWorkflow, 'execute'>;
  readonly undeliveredMessages?: UndeliveredSideMessages;
  readonly turnInspection?: NonNullable<TurnSystemOwner['inspection']>;
  /**
   * The user submitted a message to this Session. Called for every accepted
   * submission, including one that only joined the Queue: a paused Queue starts
   * no Turn, so the Turn-started signal alone would miss it.
   */
  readonly noteUserMessageAccepted?: (sessionId: string) => Promise<void>;
  /**
   * Where a user's message to a coordinator's main conversation goes before the rest of its entry
   * runs (event-driven spec 5): read at each submission, so a host that binds it later is
   * honoured. Absent, every submission takes the path it always took.
   */
  readonly userInputInbox?: () => UserInputInbox | undefined;
  readonly metrics?: ApplicationMetricsClient;
}

/** Owns the conversation use cases migrated from SessionController. */
export class ConversationApplication {
  constructor(private readonly options: ConversationApplicationOptions) {}

  getActiveTurn(sessionId: string) {
    return this.options.turnInspection?.activeTurn(sessionId) ?? Promise.resolve(undefined);
  }

  steer(input: ConversationSteerInput): Promise<ConversationSteerResult> {
    // Typing into a running Turn from the command line or an editor is the user's own input too
    // (spec 5.1): the same hand-over as the desktop send, keyed by the steer's own identity. The
    // Runtime's own producers steer through the ingress, never through this entry.
    return this.userMessage(
      input.sessionId,
      `user_message:${input.sessionId}:steer:${input.idempotencyKey}`,
      input,
      async () => {
        const result = await this.options.steer(input);
        // Started a Turn with the message, or queued it to run as one; joining one is neither.
        if (result.mode === 'activated' || result.mode === 'queued')
          reportStartedTurn(input.sessionId, result.turnId);
        return result;
      },
    );
  }

  steerSession(_ctx: ProcessLocalContext, req: SteerSessionReq): Promise<SteerSessionResp> {
    // Sending a queued message now is the user's own input reaching the Session (spec 5.1).
    return this.userMessage(req.id, queuedSendDedupeKey(req), req, async () => {
      const result = await this.options.queueSteer.execute({
        sessionId: req.id,
        ...(req.queueItemId ? { queueItemId: req.queueItemId } : {}),
      });
      return { success: true, queueItemId: result.queueItemId, turnId: result.turnId };
    });
  }

  sendMessage(
    ctx: ProcessLocalContext,
    req: ConversationSendMessageRequest,
    options: ConversationSendOptions = {},
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>> {
    const send = () => this.sendMessageNow(ctx, req, options);
    // Discarding an undelivered message sends nothing: a control action, not input.
    if (requireNonEmpty(req.discardMessageId)) return send();
    return this.userMessage(req.id, userMessageDedupeKey(req), req, send);
  }

  private async sendMessageNow(
    ctx: ProcessLocalContext,
    req: ConversationSendMessageRequest,
    options: ConversationSendOptions,
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>> {
    const gateError = await this.sendMessageGateError(req, options);
    if (gateError) return gateError;
    const { undeliveredMessages, directSend } = this.options;
    const action = await openUndeliveredSideMessageAction(req, undeliveredMessages, directSend);
    if (action) return action;
    let prepared: PreparedDirectSendInput;
    try {
      prepared = await toDirectSendInput(req, this.options.attachmentRegistration);
    } catch (error) {
      const mapped = sendMessagePreparationError(error);
      if (mapped) {
        return streamOpenError(mapped.status, mapped.key, mapped.message);
      }
      throw error;
    }
    const submission = prepared.submission && {
      ...prepared.submission,
      provenance: remoteControlProvenance(ctx, prepared.submission.provenance),
    };
    if (!submission) {
      await prepared.discardCreated();
      return streamOpenError(
        400,
        'local_message_content_required',
        'Local message content or attachments are required.',
      );
    }
    try {
      const result = await this.options.directSend.open({
        ...submission,
        ...(options.pausedQueueAction ? { resumePausedQueue: true } : {}),
      });
      await this.afterDirectSend(req.id, result, prepared);
      return mapV2TurnStreamResult(result, streamWireOptions(req));
    } catch (error) {
      await prepared.discardCreated();
      if (error instanceof WorkspaceInitialSnapshotGateError) {
        return streamOpenError(
          500,
          WORKSPACE_INITIAL_SNAPSHOT_FAILED,
          WORKSPACE_INITIAL_SNAPSHOT_FAILED_MESSAGE,
        );
      }
      throw error;
    }
  }

  private async sendMessageGateError(
    req: ConversationSendMessageRequest,
    options: ConversationSendOptions,
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody> | undefined> {
    const deadlineError = executionDeadlineAdmissionError(req, options);
    if (deadlineError) {
      return streamOpenError(deadlineError.status, deadlineError.key, deadlineError.message);
    }
    if (options.pausedQueueAction === 'clear' || req.clientIntent === 'paused-queue-clear') {
      try {
        await this.options.queue.clearUserManageable(req.id);
      } catch (error) {
        if (error instanceof QueueServiceError) {
          const mapped = queueServiceApplicationError(error);
          return streamOpenError(mapped.status, mapped.key, mapped.message);
        }
        throw error;
      }
    }
    if (req.turnId && isServerOwnedTurnId(req.turnId)) {
      return streamOpenError(
        400,
        'local_turn_id_reserved',
        'The requested Turn identity is reserved for an internal workflow.',
      );
    }
    return this.reviewGateError(req);
  }

  /**
   * Slash Review admission check. v1 enforced it in `routes/sessions.ts` before
   * the turn was admitted; the Agent owner cutover retired that route, so it
   * lives here now.
   */
  private reviewGateError(
    req: SendMessageReq,
  ): ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody> | undefined {
    const error = reviewAdmissionError(req);
    return error ? streamOpenError(error.status, error.key, error.message) : undefined;
  }

  async resumeSession(
    _ctx: ProcessLocalContext,
    req: ResumeSessionReq,
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>> {
    return this.withSessionLifecycle('resume', async () => {
      const activeSide = this.options.sideChats.relation(req.id) !== undefined;
      const session = await this.options.sessionReader.find(req.id);
      if (!session) {
        return streamOpenError(404, 'local_session_not_found', `Session not found: ${req.id}`);
      }
      const frames = this.options.stream.resume({
        sessionId: req.id,
        ...resumeAnchors(req, activeSide),
        waitForTerminal: activeSide
          ? async (lastTerminalTurnId) => {
              const pending = await this.options.queue.snapshot(req.id);
              const current = await this.options.sessionReader.find(req.id);
              if (!current) return false;
              if (
                shouldWaitForTerminal(
                  req.drainQueued === true ||
                    req.continuePausedQueue === true ||
                    (pending.pendingCount > 0 && !pending.pause),
                  current.status,
                )
              )
                return true;
              // Admission precedes Session started, but terminal projection also
              // precedes lease release. Only wait for a Turn whose terminal was
              // not already captured at the subscription's replay boundary.
              const activeTurn = await this.getActiveTurn(req.id);
              return activeTurn !== undefined && activeTurn.turnId !== lastTerminalTurnId;
            }
          : shouldWaitForTerminal(
              req.drainQueued === true || req.continuePausedQueue === true,
              session.status,
            ),
      });
      try {
        if (req.continuePausedQueue) {
          const result = await this.options.turn.dispatchSessionQueue(req.id);
          if (result.status !== 'started') throw queueContinueApplicationError(result, req.id);
        } else if (req.drainQueued) {
          await this.options.turn.dispatchQueue(req.id);
        }
      } catch (error) {
        await frames.return?.();
        throw error;
      }
      return openV2SessionStream(frames, streamWireOptions(req));
    });
  }

  async inspectTurnContinuation(
    _ctx: ProcessLocalContext,
    req: InspectTurnContinuationReq,
  ): Promise<InspectTurnContinuationResp> {
    if (!(await this.options.sessionReader.find(req.id))) throw sessionNotFound(req.id);
    const result = await this.options.turn.inspectContinuation(req.id);
    return { state: turnContinuationStateView(result.state) };
  }

  async continueTurn(
    ctx: ProcessLocalContext,
    req: ContinueTurnReq,
  ): Promise<ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody>> {
    if (!(await this.options.sessionReader.find(req.id))) {
      return streamOpenError(404, 'local_session_not_found', `Session not found: ${req.id}`);
    }
    return mapV2TurnStreamResult(
      await this.options.continuation.open(
        req.id,
        ...(fromRemoteControl(ctx) ? [{ remoteControl: true }] : []),
      ),
      streamWireOptions(req),
    );
  }

  /**
   * Cancels the optional next-message suggestion for one exact settled Turn.
   * It never aborts the main agent Turn, and a stale Turn id cannot cancel a
   * newer Turn of the same Session.
   */
  async cancelPromptSuggestion(
    _ctx: ProcessLocalContext,
    req: CancelPromptSuggestionReq,
  ): Promise<CancelPromptSuggestionResp> {
    const turnId = req.turnId.trim();
    if (!turnId)
      throw new ApplicationError(
        400,
        'local_prompt_suggestion_turn_required',
        `turn_id is required to cancel a prompt suggestion: ${req.id}`,
      );
    // The tombstone is recorded even when nothing is in flight, so a cancel that
    // beats its own schedule still blocks that late schedule.
    return { cancelled: this.options.turn.promptSuggestion?.cancel(req.id, turnId) === true };
  }

  /**
   * Restores the optional next-message suggestion for one exact settled Turn.
   * This is a pure read of an existing result: it issues no model request and
   * spends no quota. An empty suggestion is a normal response, not an error, so
   * the status explains every case where nothing is returned.
   */
  async getPromptSuggestion(
    _ctx: ProcessLocalContext,
    req: GetPromptSuggestionReq,
  ): Promise<GetPromptSuggestionResp> {
    const turnId = req.turnId.trim();
    if (!turnId)
      throw new ApplicationError(
        400,
        'local_prompt_suggestion_turn_required',
        `turn_id is required to read a prompt suggestion: ${req.id}`,
      );
    if (!(await this.options.sessionReader.find(req.id))) throw sessionNotFound(req.id);
    const result = this.options.turn.promptSuggestion?.read(req.id, turnId);
    // Absent suggestion is expressed by omission, so the wire shape never
    // implies an available suggestion the runtime refused to return.
    return {
      status: result?.status ?? 'absent',
      ...(result?.suggestion
        ? {
            suggestion: result.suggestion,
            promptVersion: result.promptVersion,
            generatedAt: result.generatedAt,
            elapsedMs: result.elapsedMs,
            usage: result.usage
              ? {
                  inputTokens: result.usage.inputTokens,
                  outputTokens: result.usage.outputTokens,
                }
              : undefined,
          }
        : {}),
    };
  }

  async abortSession(_ctx: ProcessLocalContext, req: AbortSessionReq): Promise<AbortSessionResp> {
    const prepared = prepareAbortSession(req);
    // A user stop lands when its Goal pause has run: the Goal is paused and the
    // stop cascade owns the background work, even while the Turn still closes.
    let stopLanded = false;
    const result = await this.withSessionLifecycle('abort', async () => {
      if (!(await this.options.sessionReader.find(req.id))) throw sessionNotFound(req.id);
      if ((await this.getActiveTurn(req.id))?.ownedByOtherRuntime) {
        // Only the Runtime holding the lease can stop this Turn. Leaving the
        // Session is a no-op here; an explicit stop must not report success or
        // pause a Goal that the other Runtime is still driving. Archiving differs
        // on purpose (SessionLifecycleApplication.pauseActiveGoalForArchive): it
        // ends the Session for the user, so it pauses the Goal whoever runs it.
        if (prepared.abortSource === 'session_leave') return { status: 'not-running' as const };
        throw turnOwnedByOtherRuntimeError();
      }
      // A stop of the Session that names no Turn also reaches the user's input still waiting for the
      // inbox Worker: it never starts, as with a Turn submission stopped before it begins (spec 5).
      if (!req.turnId) stopUserInput(this.options.userInputInbox?.(), req.id);
      return this.options.turn.abort(
        buildSessionAbortInput({
          req,
          prepared,
          onAcceptedGoalPause: async () => {
            await this.pauseActiveGoalForAbort(req.id);
            stopLanded = true;
          },
        }),
      );
    });
    if (
      result.status === 'aborted' ||
      result.status === 'released' ||
      result.status === 'not-running' ||
      // The Turn keeps closing after the wait; the stop itself has landed, and
      // the Turn's terminal event reports the close (see CONTEXT.md, 正在停止).
      (result.status === 'abort-timeout' && stopLanded)
    ) {
      return { success: true };
    }
    const timeout = result.status === 'abort-timeout';
    throw new ApplicationError(
      409,
      timeout ? 'local_turn_abort_timeout' : 'local_turn_not_active',
      timeout ? 'Abort was signalled but the Turn is still closing' : 'Turn is not active',
    );
  }

  private async pauseActiveGoalForAbort(sessionId: string): Promise<void> {
    try {
      await this.options.threadGoal.pauseActiveForAbort(sessionId);
    } catch {
      // Turn abort is authoritative; Goal pause remains a best-effort side effect.
    }
  }

  /**
   * A side message that only joined the Queue is accepted too, and starts no Turn
   * that could report the user came back. Attachments the send did not keep are
   * released here as well.
   */
  private async afterDirectSend(
    sessionId: string,
    result: DirectSendResult,
    prepared: PreparedDirectSendInput,
  ): Promise<void> {
    if (result.accepted) await this.noteUserMessageAccepted(sessionId);
    if (!keepsCreatedAttachments(result)) await prepared.discardCreated();
  }

  /**
   * A message the user submitted means the user is attending this Session again,
   * so a pending Token Plan auto-resume plan must not outlive it. Best effort:
   * the submitted message is authoritative either way.
   */
  private async noteUserMessageAccepted(sessionId: string): Promise<void> {
    try {
      await this.options.noteUserMessageAccepted?.(sessionId);
    } catch {
      // The submission stands; dropping a pending plan is a side effect.
    }
  }

  /**
   * The rest of an entry for the user's message (event-driven spec 5): a coordinator's main
   * conversation has its inbox's Worker run it in that Session's order; every other Session, or a
   * host without an inbox, runs it at once. Its answer or error comes back unchanged.
   */
  private userMessage<T>(
    sessionId: string,
    dedupeKey: string,
    request: object,
    entry: () => Promise<T>,
  ): Promise<T> {
    return runUserMessage(
      this.options.userInputInbox?.(),
      { sessionId, dedupeKey, request },
      entry,
    );
  }

  enqueueMessage(ctx: ProcessLocalContext, req: EnqueueMessageReq): Promise<EnqueueMessageResp> {
    return this.userMessage(req.id, queuedDedupeKey(req), req, () =>
      this.enqueueMessageNow(ctx, req),
    );
  }

  private async enqueueMessageNow(
    ctx: ProcessLocalContext,
    req: EnqueueMessageReq & GenUiAdmissionFacts,
  ): Promise<EnqueueMessageResp> {
    const reviewError = reviewAdmissionError(req);
    if (reviewError) throw reviewError;
    let result;
    let discardCreated = async (): Promise<void> => undefined;
    try {
      const input = await toEnqueueMessageInput(req, this.options.attachmentRegistration);
      discardCreated = input.discardCreated;
      result = await this.options.turn.submit({
        sessionId: input.sessionId,
        allowQueue: true,
        input: input.input,
        provenance: remoteControlProvenance(ctx, enqueueMessageProvenance(req)),
        ...enqueueSubmissionMetadata(input),
      });
    } catch (error) {
      await discardCreated();
      throw enqueueApplicationError(error);
    }
    if (!result.accepted) {
      await discardCreated();
      throw submissionApplicationError(result.reason, req.id);
    }
    if (result.mode !== 'queued') {
      throw new Error('Queue-enabled submit returned a non-queued result');
    }
    if (!result.queue.replayed) reportStartedTurn(req.id, result.turnId);
    // A Queue entry starts no Turn, so nothing else tells the Runtime the user
    // is attending this Session again.
    await this.noteUserMessageAccepted(req.id);
    return { itemId: result.queue.itemId, status: 'queued', position: result.queue.position };
  }

  async requestCompaction(
    _ctx: ProcessLocalContext,
    req: RequestCompactionReq,
  ): Promise<RequestCompactionResp> {
    return this.countBuiltinCommand('compact', async () => {
      validateCompactionName(req);
      await validateCompactionSession(req, this.options.sessionReader);
      const result = await this.options.turn.requestCompaction({
        sessionId: req.id,
        ...(req.reason ? { reason: req.reason } : {}),
        ...(req.customInstructions ? { customInstructions: req.customInstructions } : {}),
      });
      return compactionResponse(result, req.id);
    });
  }

  private async withSessionLifecycle<T>(
    action: 'resume' | 'abort',
    run: () => T | Promise<T>,
  ): Promise<T> {
    try {
      const result = await run();
      countApplicationMetric(this.options.metrics, 'session_lifecycle_total', {
        action,
        status: lifecycleSucceeded(result) ? 'ok' : 'error',
      });
      return result;
    } catch (error) {
      countApplicationMetric(this.options.metrics, 'session_lifecycle_total', {
        action,
        status: 'error',
      });
      throw error;
    }
  }

  private async countBuiltinCommand<T>(
    command: 'compact',
    operation: () => Promise<T>,
  ): Promise<T> {
    countApplicationMetric(this.options.metrics, 'builtin_command_total', {
      command,
      status: 'started',
    });
    try {
      const result = await operation();
      countApplicationMetric(this.options.metrics, 'builtin_command_total', {
        command,
        status: 'succeeded',
      });
      return result;
    } catch (error) {
      countApplicationMetric(this.options.metrics, 'builtin_command_total', {
        command,
        status: 'failed',
      });
      throw error;
    }
  }
}

function queueContinueApplicationError(
  result: Exclude<
    Awaited<ReturnType<TurnService['dispatchSessionQueue']>>,
    { readonly status: 'started' }
  >,
  sessionId: string,
): ApplicationError {
  if (result.status === 'rejected') return compactionRejectionError(result.reason, sessionId);
  if (result.status === 'not-claimed') {
    return new ApplicationError(
      409,
      'local_queue_continue_not_claimed',
      'The paused Queue head is no longer available',
    );
  }
  return new ApplicationError(
    409,
    'local_queue_continue_not_ready',
    'The paused Queue head could not be started',
  );
}

function resumeAnchors(
  req: ResumeSessionReq,
  activeSide: boolean,
): Pick<ResumeSessionInput, 'afterMsgId' | 'afterCursor' | 'replayFromStart'> {
  return {
    ...(req.afterMsgId ? { afterMsgId: req.afterMsgId } : {}),
    ...(req.afterCursor ? { afterCursor: req.afterCursor } : {}),
    ...(activeSide && !req.afterMsgId && !req.afterCursor ? { replayFromStart: true } : {}),
  };
}

function shouldWaitForTerminal(drainQueued: boolean | undefined, status: SessionStatus): boolean {
  return drainQueued === true || status === 'started';
}

function turnContinuationStateView(
  state: Awaited<ReturnType<TurnService['inspectContinuation']>>['state'],
) {
  switch (state) {
    case 'available':
      return TurnContinuationStateView.Available;
    case 'running':
      return TurnContinuationStateView.Running;
    case 'waiting-for-user':
      return TurnContinuationStateView.WaitingForUser;
    default:
      return TurnContinuationStateView.Unavailable;
  }
}

export function createConversationApplication(
  options: ConversationApplicationOptions,
): ConversationApplication {
  return new ConversationApplication(options);
}

function requireNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim().length === 0 ? undefined : value;
}

/** Admissions and recorded undelivered rows keep attachments; a duplicate reuses the original's. */
function keepsCreatedAttachments(result: DirectSendResult): boolean {
  if (!result.accepted) return 'undelivered' in result && result.undelivered !== undefined;
  return !('outcome' in result && result.outcome === 'duplicate');
}

export async function toDirectSendInput(
  req: ConversationSendMessageRequest,
  registration: LocalAttachmentRegistrationPort,
): Promise<PreparedDirectSendInput> {
  const executionOptions = directExecutionOptions(req);
  const materialized = await materializeLocalAttachmentInputs(registration, {
    sessionId: req.id,
    ...(req.turnId ? { turnId: req.turnId } : {}),
    attachments: req.attachments,
  });
  const attachments = materialized.executionAttachments;
  const clientIntent = normalizedRetryClientIntent(
    req.clientIntent,
    req.content,
    attachments.length > 0,
  );
  const retryContinuation = clientIntent === 'retry-continuation';
  const text = directSendText(req.content, retryContinuation, attachments.length > 0);
  if (text === undefined) {
    return { submission: undefined, discardCreated: materialized.discardCreated };
  }
  return {
    submission: {
      sessionId: req.id,
      input: toAgentHostUserInput(req, text, attachments),
      ...executionOptions,
      provenance: messageProvenance(req),
      ...(req.displayContent !== undefined ? { displayContent: req.displayContent } : {}),
      ...(materialized.displayAttachments.length > 0
        ? { displayAttachments: materialized.displayAttachments }
        : {}),
      ...(req.turnId ? { requestedTurnId: req.turnId } : {}),
      ...(clientIntent ? { clientIntent } : {}),
      ...(retryContinuation ? { hideUserMessage: true } : {}),
    },
    discardCreated: materialized.discardCreated,
  };
}

function directExecutionOptions(req: ConversationSendMessageRequest) {
  const outputContract = outputContractField(req);
  const deadlineError = executionDeadlineAdmissionError(req);
  if (deadlineError) throw deadlineError;
  const executionDeadlineAtMs = req.executionDeadlineAtMs;
  return {
    ...outputContract,
    ...(executionDeadlineAtMs !== undefined ? { executionDeadlineAtMs } : {}),
  };
}

function executionDeadlineAdmissionError(
  req: Pick<ConversationSendMessageRequest, 'executionDeadlineAtMs' | 'clientIntent'>,
  options: ConversationSendOptions = {},
): ApplicationError | undefined {
  const deadline = req.executionDeadlineAtMs;
  if (deadline === undefined) return undefined;
  if (!Number.isSafeInteger(deadline) || deadline <= 0) {
    return new ApplicationError(
      400,
      'local_execution_deadline_invalid',
      'executionDeadlineAtMs must be a positive safe integer in Unix milliseconds.',
    );
  }
  if (
    options.pausedQueueAction !== undefined ||
    ['paused-queue-clear', 'paused-queue-keep', 'composer-steer'].includes(req.clientIntent ?? '')
  ) {
    return new ApplicationError(
      400,
      'local_turn_invalid_input',
      'Execution deadlines require an immediate Turn without steering or paused Queue intents.',
    );
  }
  return undefined;
}

function messageProvenance(
  req: Pick<
    ConversationSendMessageRequest,
    'id' | 'reviewRequest' | 'clientIntent' | 'executionDiagnostics'
  >,
): DirectSendInput['provenance'] {
  if (req.clientIntent === 'cloud-handoff') {
    return {
      source: 'api',
      routingFingerprint: `cloud_handoff:${req.id}`,
      sourceContext: { cloudHandoff: { trigger: 'slash' } },
    };
  }
  if (!req.reviewRequest) {
    return {
      source: 'api',
      routingFingerprint: `api:${req.id}`,
      ...(req.executionDiagnostics === true
        ? { sourceContext: { executionDiagnostics: true } }
        : {}),
    };
  }
  return {
    source: 'code_review',
    routingFingerprint: `code_review:${req.id}`,
    sourceContext: {
      ...(req.executionDiagnostics === true ? { executionDiagnostics: true } : {}),
      review: {
        trigger: 'slash',
        scope: 'local_changes',
      },
    },
  };
}

/**
 * Marks a message a paired phone sent over Remote Control (the bridge sets this header, see
 * http/app.ts): nobody at this computer answers questions such as the background desktop card.
 */
function fromRemoteControl(ctx: ProcessLocalContext): boolean {
  return (ctx as { readonly fromRemoteControl?: boolean }).fromRemoteControl === true;
}

function remoteControlProvenance(
  ctx: ProcessLocalContext,
  provenance: DirectSendInput['provenance'],
): DirectSendInput['provenance'] {
  if (!fromRemoteControl(ctx)) return provenance;
  return {
    ...provenance,
    sourceContext: { ...provenance.sourceContext, remoteControl: true },
  };
}

function enqueueMessageProvenance(req: EnqueueMessageReq): DirectSendInput['provenance'] {
  if (req.reviewRequest || req.clientIntent === 'cloud-handoff') return messageProvenance(req);
  return {
    source: 'api',
    routingFingerprint: `api:${req.id}:${req.clientRequestId ?? 'queue'}`,
  };
}

interface PreparedDirectSendInput {
  readonly submission: DirectSendInput | undefined;
  readonly discardCreated: () => Promise<void>;
}

function directSendText(
  content: string | undefined,
  retryContinuation: boolean,
  hasAttachments: boolean,
): string | undefined {
  const text = content ?? '';
  if (text.trim().length > 0 || hasAttachments) return text;
  return retryContinuation ? DEFAULT_RETRY_CONTINUATION_PROMPT : undefined;
}

function normalizedRetryClientIntent(
  clientIntent: string | undefined,
  content: string | undefined,
  hasAttachments: boolean,
): string | undefined {
  if (clientIntent !== 'retry-continuation') return clientIntent;
  return content?.trim() || hasAttachments ? 'retry-message' : clientIntent;
}

function toAgentHostUserInput(
  req: ConversationSendMessageRequest,
  text: string,
  attachments: readonly AgentHostInputAttachment[],
) {
  return {
    text,
    ...(req.computerUse ? { computerUse: structuredClone(req.computerUse) } : {}),
    ...toGenUiInputFacts(req.genUi, req),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(req.model ? { model: toUserModelSelection(req.model) } : {}),
    ...(req.computerUse ? { computerUse: { enable: req.computerUse.enable } } : {}),
  };
}

interface ConversationEnqueueInput {
  readonly sessionId: string;
  readonly input: {
    readonly text: string;
    readonly attachments?: readonly AgentHostInputAttachment[];
    readonly model?: ModelSelectionInput;
    readonly computerUse?: { readonly enable: boolean };
    readonly genUi?: AgentHostUserInput['genUi'];
  };
  readonly displayAttachments?: readonly UserMessageAttachment[];
  readonly clientRequestId?: string;
  readonly expiresAt?: number;
  readonly clientIntent?: string;
  readonly discardCreated: () => Promise<void>;
}

function enqueueSubmissionMetadata(input: ConversationEnqueueInput) {
  return {
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    delivery: {
      ...(input.displayAttachments ? { displayAttachments: input.displayAttachments } : {}),
    },
  };
}

function toComputerUseInput(
  computerUse: EnqueueMessageReq['computerUse'],
): { readonly computerUse: { readonly enable: boolean } } | undefined {
  return computerUse ? { computerUse: { enable: computerUse.enable } } : undefined;
}

async function toEnqueueMessageInput(
  req: EnqueueMessageReq & GenUiAdmissionFacts,
  registration: LocalAttachmentRegistrationPort,
): Promise<ConversationEnqueueInput> {
  const content = req.content ?? '';
  validateReservedQueueIdentity(req);
  const materialized = await materializeLocalAttachmentInputs(registration, {
    sessionId: req.id,
    attachments: req.attachments,
  });
  const attachments = materialized.executionAttachments;
  if (content.trim().length === 0 && attachments.length === 0) {
    throw new ApplicationError(400, 'local_queue_invalid', 'Queue message is invalid');
  }
  return {
    sessionId: req.id,
    input: {
      text: content,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(req.model ? { model: toUserModelSelection(req.model) } : {}),
      ...toComputerUseInput(req.computerUse),
      ...toGenUiInputFacts(req.genUi, req),
    },
    ...(materialized.displayAttachments.length > 0
      ? { displayAttachments: materialized.displayAttachments }
      : {}),
    ...(req.clientRequestId ? { clientRequestId: req.clientRequestId } : {}),
    ...(req.expiresAt !== undefined ? { expiresAt: req.expiresAt } : {}),
    ...(req.clientIntent ? { clientIntent: req.clientIntent } : {}),
    discardCreated: materialized.discardCreated,
  };
}

function validateReservedQueueIdentity(req: EnqueueMessageReq): void {
  if (req.clientRequestId && isServerOwnedTurnId(req.clientRequestId)) {
    throw new ApplicationError(
      400,
      'local_client_request_id_reserved',
      'The Queue request identity is reserved for an internal workflow.',
    );
  }
}

function validateCompactionName(req: RequestCompactionReq): void {
  if (!requireNonEmpty(req.name)) {
    throw new ApplicationError(400, 'VALIDATION_ERROR', 'name is required');
  }
}

async function validateCompactionSession(
  req: RequestCompactionReq,
  sessionReader: ConversationApplicationOptions['sessionReader'],
): Promise<void> {
  const session = await sessionReader.find(req.id);
  if (!session) throw sessionNotFound(req.id);
  // The caller-supplied Agent name is a page identity, never the owner of
  // record. A main-owned primary Session is still the same Agent as mavis.
  if (!isSameSessionAgentName(session.agentName, req.name)) {
    throw new ApplicationError(403, 'FORBIDDEN', 'sessionId does not belong to this agent');
  }
}

function compactionResponse(
  result: RequestCompactionResult,
  sessionId: string,
): RequestCompactionResp {
  if (!result.accepted) throw compactionRejectionError(result.reason, sessionId);
  const outcome = result.outcome;
  if (outcome.status === 'completed') {
    return {
      success: true,
      sessionId,
      compactionId: outcome.compactionId,
      messagesBefore: outcome.messagesBefore,
      messagesAfter: outcome.messagesAfter,
      tokensBefore: outcome.tokensBefore,
      tokensAfter: outcome.tokensAfter,
    };
  }
  if (outcome.status === 'unchanged') {
    throw new ApplicationError(400, 'NOTHING_TO_COMPACT', 'Nothing to compact');
  }
  if (outcome.status === 'failed') {
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    // Bunny context reset spec 5.4: a file that could not be written has its own prompt.
    if (
      outcome.error instanceof BunnyContextResetError &&
      outcome.error.category === 'write_failed'
    ) {
      throw new ApplicationError(500, 'local_bunny_reset_write_failed', message);
    }
    throw new ApplicationError(500, 'local_compaction_failed', message);
  }
  throw new ApplicationError(
    409,
    'local_compaction_aborted',
    outcome.reason ?? 'Compaction aborted',
  );
}

function lifecycleSucceeded(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true;
  if ('status' in result) return result.status === 'aborted' || result.status === 'released';
  return true;
}

/** Reuses the existing busy key so every client already recognizes it. */
function turnOwnedByOtherRuntimeError(): ApplicationError {
  return new ApplicationError(
    409,
    'local_session_busy',
    'Session is running in another MCode process. Stop it from that process.',
  );
}

function enqueueApplicationError(error: unknown): unknown {
  if (error instanceof QueueServiceError) return queueServiceApplicationError(error);
  if (error instanceof AttachmentRegistrationError) {
    const mapped = attachmentRegistrationResponse(error);
    return new ApplicationError(mapped.status, mapped.key, mapped.message);
  }
  return error;
}

function sendMessagePreparationError(error: unknown): ApplicationError | undefined {
  if (error instanceof ApplicationError) return error;
  if (!(error instanceof AttachmentRegistrationError)) return undefined;
  const mapped = attachmentRegistrationResponse(error);
  return new ApplicationError(mapped.status, mapped.key, mapped.message);
}

function streamOpenError(
  status: number,
  key: string,
  message: string,
): ProcessLocalStreamResult<SessionStreamFrameView, SessionStreamErrorBody> {
  return { ok: false, status, body: { sseErrorCode: 0, code: status, key, message } };
}

/** Wire options of a stream opened by this request; each stream keeps its own budget. */
function streamWireOptions(
  req: Pick<SendMessageReq | ResumeSessionReq | ContinueTurnReq, 'toolResultInlineBytes'>,
): SessionStreamWireOptions {
  return req.toolResultInlineBytes === undefined
    ? {}
    : { toolResultInlineBytes: req.toolResultInlineBytes };
}

/**
 * The conversation's create-time app mode does not gate Review: the client offers `/review`
 * by the current global mode, and the Review child Session always runs in coding mode.
 */
export function reviewAdmissionError(
  req: Pick<SendMessageReq, 'reviewRequest'>,
): ApplicationError | undefined {
  if (!req.reviewRequest) return undefined;
  if (req.reviewRequest.scope !== 'local_changes') {
    return new ApplicationError(
      400,
      'local_review_scope_unsupported',
      'Only reviewRequest.scope="local_changes" is supported.',
    );
  }
  return undefined;
}

import type { GlobalEventInput } from '@mavis/shared/global-events';

import {
  createUserMessageId,
  QueueServiceError,
  type DisplayMessageRecord,
  type MessageRepository,
  type SessionStreamService,
} from '../../service/session-system/index.js';
import type {
  QueueSubmissionRejectionDelivery,
  SubmitTurnSubmission,
} from '../../service/turn-system/index.js';

const INPUT_REJECTED_KIND = 'input_rejected';
const USER_MESSAGE_PREFIX = 'msg-user-v1-';
const ERROR_MESSAGE_PREFIX = 'msg-assistant-rejected-v1-';

export interface ChannelModelInvalidDisplayTextInput {
  readonly agentName: string;
  readonly model?: { readonly providerId: string; readonly modelId: string };
  readonly modelSource?: 'agent' | 'runtime-default';
}

interface QueueSubmissionRejectionSession {
  readonly sessionKind: string;
  readonly agentName: string;
}

interface PreparedQueueSubmissionRejection {
  readonly ids: { readonly userMessageId: string; readonly errorMessageId: string };
  readonly displayError: string;
  readonly timestamp: number;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
  readonly inputContent: string;
  readonly attachments: readonly Readonly<Record<string, unknown>>[];
}

interface PrepareQueueSubmissionRejectionInput {
  readonly submission: SubmitTurnSubmission;
  readonly userMessageId: string;
  readonly error: QueueServiceError;
  readonly nowMs: () => number;
}

export interface QueueSubmissionRejectionDeliveryOptions {
  readonly messages: Pick<MessageRepository, 'get' | 'commitQueueSubmissionRejection'>;
  readonly sessions: {
    get(sessionId: string): Promise<QueueSubmissionRejectionSession | undefined>;
  };
  readonly stream: Pick<SessionStreamService, 'write'>;
  readonly publish?: (event: GlobalEventInput<'session.queue.updated'>) => void;
  readonly formatModelInvalid: (input: ChannelModelInvalidDisplayTextInput) => string;
  readonly onModelRejected?: (input: {
    readonly sessionId: string;
    readonly clientRequestId?: string;
    readonly dedupeKey?: string;
    readonly error: QueueServiceError;
  }) => void;
  readonly onDisplayWriteFailure?: (input: {
    readonly sessionId: string;
    readonly clientRequestId?: string;
    readonly dedupeKey?: string;
    readonly error: unknown;
  }) => void;
  readonly nowMs?: () => number;
}

/**
 * Persists a rejected inbound channel input as display-only history. It never
 * creates a Queue item, Turn, canonical history entry, or Session status edge.
 */
export function createQueueSubmissionRejectionDelivery(
  options: QueueSubmissionRejectionDeliveryOptions,
): QueueSubmissionRejectionDelivery {
  const nowMs = options.nowMs ?? Date.now;
  return {
    find: async (submission) => {
      const ids = rejectionMessageIds(submission, submission.userMessageId);
      if (!ids || !(await readChannelSession(options, submission.sessionId))) return undefined;
      const error = await options.messages.get(submission.sessionId, ids.errorMessageId);
      return error ? rejectedModelError(error) : undefined;
    },
    record: async ({ submission, userMessageId, error }) => {
      const prepared = await prepareQueueSubmissionRejection(options, {
        submission,
        userMessageId,
        error,
        nowMs,
      });
      if (!prepared) return;
      reportModelRejected(options, submission, error);
      const result = await commitQueueSubmissionRejection(options, submission, error, prepared);
      if (!result.created) return;
      publishMessages(options, submission.sessionId, prepared.ids.errorMessageId, result.messages);
      publishAdmissionRejected(options, submission, prepared.displayError);
    },
  };
}

async function prepareQueueSubmissionRejection(
  options: QueueSubmissionRejectionDeliveryOptions,
  input: PrepareQueueSubmissionRejectionInput,
): Promise<PreparedQueueSubmissionRejection | undefined> {
  const { submission, userMessageId, error, nowMs } = input;
  if (error.reason !== 'model-invalid') return undefined;
  const session = await readChannelSession(options, submission.sessionId);
  if (!session) return undefined;
  const ids = rejectionMessageIds(submission, userMessageId);
  if (!ids) return undefined;
  const sourceContext = flattenedSourceContext(submission);
  return {
    ids,
    displayError: options.formatModelInvalid({
      agentName: session.agentName,
      ...(error.model ? { model: error.model } : {}),
      ...(error.modelSource ? { modelSource: error.modelSource } : {}),
    }),
    timestamp: Math.floor(nowMs()),
    ...(sourceContext ? { sourceContext } : {}),
    inputContent: submission.delivery?.displayContent ?? submission.input.text,
    attachments: displayAttachments(submission),
  };
}

async function commitQueueSubmissionRejection(
  options: QueueSubmissionRejectionDeliveryOptions,
  submission: SubmitTurnSubmission,
  error: QueueServiceError,
  prepared: PreparedQueueSubmissionRejection,
) {
  try {
    return await options.messages.commitQueueSubmissionRejection({
      sessionId: submission.sessionId,
      user: {
        source: submission.provenance.source,
        ...(prepared.sourceContext ? { sourceContext: prepared.sourceContext } : {}),
        message: {
          msg_id: prepared.ids.userMessageId,
          role: 'user',
          msg_type: 1,
          msg_content: prepared.inputContent,
          timestamp: prepared.timestamp,
          kind: INPUT_REJECTED_KIND,
          ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
        },
      },
      error: {
        source: 'error',
        message: {
          msg_id: prepared.ids.errorMessageId,
          role: 'assistant',
          msg_type: 1,
          msg_content: prepared.displayError,
          timestamp: prepared.timestamp,
          kind: INPUT_REJECTED_KIND,
          finish_reason: 'error',
          raw_json: JSON.stringify(
            rejectedErrorPayload(
              submission,
              error,
              prepared.ids.userMessageId,
              prepared.displayError,
            ),
          ),
        },
      },
    });
  } catch (writeError) {
    reportDisplayWriteFailure(options, submission, writeError);
    return { created: false, messages: [] };
  }
}

function rejectionMessageIds(
  submission: SubmitTurnSubmission,
  fallbackUserMessageId?: string,
): { readonly userMessageId: string; readonly errorMessageId: string } | undefined {
  const key = stableSubmissionKey(submission);
  const userMessageId = key
    ? createUserMessageId({
        sessionId: submission.sessionId,
        messageKey: `queue-submission-rejected:${key}`,
      })
    : fallbackUserMessageId;
  if (!userMessageId?.startsWith(USER_MESSAGE_PREFIX)) return undefined;
  return {
    userMessageId,
    errorMessageId: `${ERROR_MESSAGE_PREFIX}${userMessageId.slice(USER_MESSAGE_PREFIX.length)}`,
  };
}

function stableSubmissionKey(submission: SubmitTurnSubmission): string | undefined {
  const dedupeKey = nonEmpty(submission.dedupeKey);
  if (dedupeKey) return `dedupeKey=${dedupeKey}`;
  const clientRequestId = nonEmpty(submission.clientRequestId);
  return clientRequestId ? `clientRequestId=${clientRequestId}` : undefined;
}

function rejectedModelError(message: DisplayMessageRecord): QueueServiceError | undefined {
  const payload = readRejectedModelPayload(message);
  if (!payload) return undefined;
  const text = rejectedModelErrorText(payload, message);
  if (!text) return undefined;
  return new QueueServiceError('model-invalid', text, rejectedModelErrorDetails(payload));
}

function readRejectedModelPayload(
  message: DisplayMessageRecord,
): Readonly<Record<string, unknown>> | undefined {
  if (!isRejectedAssistantMessage(message)) return undefined;
  const payload = parseRecord(message.raw_json ?? message.rawJson);
  return payload?.code === 'model-invalid' ? payload : undefined;
}

function isRejectedAssistantMessage(message: DisplayMessageRecord): boolean {
  return message.kind === INPUT_REJECTED_KIND && message.role === 'assistant';
}

function rejectedModelErrorText(
  payload: Readonly<Record<string, unknown>>,
  message: DisplayMessageRecord,
): string | undefined {
  const text = nonEmpty(payload.message);
  return text ?? nonEmpty(message.msg_content);
}

function rejectedModelErrorDetails(
  payload: Readonly<Record<string, unknown>>,
): Pick<QueueServiceError, 'model' | 'modelSource'> {
  const model = readModel(payload.model);
  const modelSource = readModelSource(payload.modelSource);
  return {
    ...(model ? { model } : {}),
    ...(modelSource ? { modelSource } : {}),
  };
}

function readModelSource(value: unknown): 'agent' | 'runtime-default' | undefined {
  return value === 'agent' || value === 'runtime-default' ? value : undefined;
}

function readModel(
  value: unknown,
): { readonly providerId: string; readonly modelId: string } | undefined {
  const model = asRecord(value);
  const providerId = nonEmpty(model?.providerId);
  const modelId = nonEmpty(model?.modelId);
  return providerId && modelId ? { providerId, modelId } : undefined;
}

function rejectedErrorPayload(
  submission: SubmitTurnSubmission,
  error: QueueServiceError,
  userMessageId: string,
  displayError: string,
): Readonly<Record<string, unknown>> {
  return {
    code: 'model-invalid',
    message: displayError,
    rejectedInputMessageId: userMessageId,
    ...(error.model ? { model: error.model } : {}),
    ...(error.modelSource ? { modelSource: error.modelSource } : {}),
    ...(nonEmpty(submission.clientRequestId)
      ? { clientRequestId: submission.clientRequestId }
      : {}),
    ...(nonEmpty(submission.dedupeKey) ? { dedupeKey: submission.dedupeKey } : {}),
  };
}

function displayAttachments(
  submission: SubmitTurnSubmission,
): readonly Readonly<Record<string, unknown>>[] {
  const attachments = submission.delivery?.displayAttachments ?? submission.input.attachments;
  return attachments?.map((attachment) => ({ ...attachment })) ?? [];
}

function flattenedSourceContext(
  submission: SubmitTurnSubmission,
): Readonly<Record<string, unknown>> | undefined {
  const context = submission.provenance.sourceContext;
  if (!context) return undefined;
  const nested = context.channelContext;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return { ...context };
  const outer: Record<string, unknown> = { ...context };
  delete outer.channelContext;
  return { ...outer, ...(nested as Readonly<Record<string, unknown>>) };
}

function reportModelRejected(
  options: QueueSubmissionRejectionDeliveryOptions,
  submission: SubmitTurnSubmission,
  error: QueueServiceError,
): void {
  try {
    options.onModelRejected?.({
      sessionId: submission.sessionId,
      ...rejectionCorrelation(submission),
      error,
    });
  } catch {
    // Error reporting cannot obscure the stable model-invalid admission result.
  }
}

function reportDisplayWriteFailure(
  options: QueueSubmissionRejectionDeliveryOptions,
  submission: SubmitTurnSubmission,
  error: unknown,
): void {
  try {
    options.onDisplayWriteFailure?.({
      sessionId: submission.sessionId,
      ...rejectionCorrelation(submission),
      error,
    });
  } catch {
    // The original model rejection must remain visible to the inbound adapter.
  }
}

function rejectionCorrelation(
  submission: SubmitTurnSubmission,
): Pick<SubmitTurnSubmission, 'clientRequestId' | 'dedupeKey'> {
  return {
    ...(nonEmpty(submission.clientRequestId)
      ? { clientRequestId: submission.clientRequestId }
      : {}),
    ...(nonEmpty(submission.dedupeKey) ? { dedupeKey: submission.dedupeKey } : {}),
  };
}

function publishMessages(
  options: QueueSubmissionRejectionDeliveryOptions,
  sessionId: string,
  errorMessageId: string,
  messages: readonly DisplayMessageRecord[],
): void {
  try {
    options.stream.write({
      identity: `queue-submission-rejection:${errorMessageId}`,
      sessionId,
      kind: 'message-committed',
      data: { messages },
    });
  } catch {
    // The durable rows are replayed by Session stream resume and GetMessages.
  }
}

function publishAdmissionRejected(
  options: QueueSubmissionRejectionDeliveryOptions,
  submission: SubmitTurnSubmission,
  error: string,
): void {
  try {
    options.publish?.({
      type: 'session.queue.updated',
      payload: {
        sessionId: submission.sessionId,
        status: 'admission-rejected',
        reason: 'admission-rejected',
        source: submission.provenance.source,
        ...(nonEmpty(submission.clientRequestId)
          ? { clientRequestId: submission.clientRequestId }
          : {}),
        errorSource: 'model-invalid',
        error,
      },
    });
  } catch {
    // Global event delivery is observational; the durable display rows win.
  }
}

async function readChannelSession(
  options: QueueSubmissionRejectionDeliveryOptions,
  sessionId: string,
): Promise<QueueSubmissionRejectionSession | undefined> {
  const session = await options.sessions.get(sessionId);
  return session?.sessionKind === 'channel' ? session : undefined;
}

function parseRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

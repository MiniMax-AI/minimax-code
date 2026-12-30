import { isOrdinaryQuestionnaireResponseOrigin } from '@mavis/shared/questionnaire';
import { digestSafetyInput } from '../../content-safety/index.js';
import type {
  AgentCompactionInput,
  AgentHostExecutionRequest,
  AgentHostUserInput,
} from '@mavis/harness';
import type { DirectTurnSubmission, QueueTurnSubmission } from '../contracts.js';
import type { AdmitTurnInput } from '../persistence/contracts.js';
import type { TurnExecutionService, TurnExecutionSubmission } from './contracts.js';
import {
  isUserAuthoredSource,
  isUserAuthoredTurnSource,
  resolveGenuineUserQueryText,
} from './message-query-authorship.js';

export function digestTurnInput(input: unknown, clientIntent?: string): string {
  const identity = clientIntent === undefined ? input : { input, clientIntent };
  return digestSafetyInput(identity);
}

export function admissionInput(
  input: TurnExecutionSubmission,
  values: {
    readonly turnId: string;
    readonly candidateCreatedAtMs: number;
    readonly bypassPriorityFence?: boolean;
    readonly bypassSessionMutation?: boolean;
  },
): AdmitTurnInput {
  const base = admissionBase(input, values);
  if (isQueueSubmission(input)) {
    return {
      ...base,
      priority: queueAdmissionPriority(input, values.candidateCreatedAtMs),
      queueIngress: input.ingress,
      ...(input.ingress.clientRequestId ? { clientRequestId: input.ingress.clientRequestId } : {}),
      ...(input.ingress.clientRequestId && input.ingress.receiptAliases?.length
        ? { receiptAliases: input.ingress.receiptAliases }
        : {}),
    };
  }
  return {
    ...base,
    priority: directAdmissionPriority(input, values.candidateCreatedAtMs),
    ...(input.resume ? { userInputResume: input.resume } : {}),
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    ...(input.clientRequestId && input.receiptAliases?.length
      ? { receiptAliases: input.receiptAliases }
      : {}),
  };
}

function admissionBase(
  input: TurnExecutionSubmission,
  values: {
    readonly turnId: string;
    readonly candidateCreatedAtMs: number;
    readonly bypassPriorityFence?: boolean;
    readonly bypassSessionMutation?: boolean;
  },
) {
  const foreground = isForegroundTurn(input);
  const provenance = isQueueSubmission(input) ? input.ingress.provenance : input.provenance;
  const continuedFromTurnId = continuationOriginOf(provenance);
  return {
    sessionId: input.sessionId,
    turnId: values.turnId,
    busyReason: 'turn' as const,
    inputDigest: digestTurnInput(input.input, input.clientIntent),
    inputMetadata: {
      ...metadata(input.input),
      source: provenance.source,
      ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
    },
    candidateCreatedAtMs: values.candidateCreatedAtMs,
    ...genuineUserAdmission(input),
    ...(foreground ? { foreground: true as const } : {}),
    ...(consumesQueuePause(input, foreground) ? { consumeQueuePause: true as const } : {}),
    ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
    ...(values.bypassPriorityFence ? { bypassPriorityFence: true as const } : {}),
    ...(values.bypassSessionMutation ? { bypassSessionMutation: true as const } : {}),
  };
}

const CONTINUATION_CHAIN_SOURCES = new Set([
  'turn-continuation',
  'background-task',
  'questionnaire',
]);

function readContinuedFromTurnId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const origin = (value as Readonly<Record<string, unknown>>)['continuedFromTurnId'];
  return typeof origin === 'string' && origin.length > 0 ? origin : undefined;
}

function continuationOriginOf(provenance: {
  readonly source: string;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
}): string | undefined {
  const nested = provenance.sourceContext?.['origin'];
  const isRequeuedQuestionnaire =
    provenance.source === 'api' && isOrdinaryQuestionnaireResponseOrigin(nested);
  if (!CONTINUATION_CHAIN_SOURCES.has(provenance.source) && !isRequeuedQuestionnaire) {
    return undefined;
  }
  const direct = provenance.sourceContext?.['continuedFromTurnId'];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  return readContinuedFromTurnId(nested);
}

function queueAdmissionPriority(
  input: QueueTurnSubmission,
  candidateCreatedAtMs: number,
): AdmitTurnInput['priority'] {
  if (input.queueSelection === 'exact') {
    return { kind: 'selected-queue-item', queueClaimId: input.ingress.claimId };
  }
  // An exact claim already bypasses queue order, so the yield only has to reach
  // the two fenced selections.
  const yielded =
    input.yieldedQueueItemIds && input.yieldedQueueItemIds.length > 0
      ? { yieldedQueueItemIds: input.yieldedQueueItemIds }
      : {};
  if (input.queueSelection === 'continued-fifo') {
    return { kind: 'continued-queue-head', queueClaimId: input.ingress.claimId, ...yielded };
  }
  return { kind: 'fifo', candidateCreatedAtMs, queueClaimId: input.ingress.claimId, ...yielded };
}

/** @internal Exported for focused queue priority-fence tests. */
export function resolveDirectSourceAdmissionPriority(
  source: string | undefined,
  candidateCreatedAtMs: number,
): AdmitTurnInput['priority'] {
  if (source === 'background-task') {
    return { kind: 'background-task-delivery', candidateCreatedAtMs };
  }
  return { kind: 'fifo', candidateCreatedAtMs };
}

function directAdmissionPriority(
  input: DirectTurnSubmission,
  candidateCreatedAtMs: number,
): AdmitTurnInput['priority'] {
  if (input.admissionPriority) return input.admissionPriority;
  if (isPausedQueueSend(input.clientIntent)) return { kind: 'paused-queue-send' };
  return resolveDirectSourceAdmissionPriority(
    submissionProvenance(input).source,
    candidateCreatedAtMs,
  );
}

function consumesQueuePause(input: TurnExecutionSubmission, foreground: boolean): boolean {
  if (isQueueSubmission(input)) return input.queueSelection === 'continued-fifo';
  return (
    foreground &&
    input.clientIntent !== 'retry-continuation' &&
    input.clientIntent !== 'cloud-handoff'
  );
}

function isForegroundTurn(input: TurnExecutionSubmission): boolean {
  if (!isQueueSubmission(input)) {
    if (input.executionMode === 'continuation') return true;
    if (input.resume) return false;
    if (isPausedQueueSend(input.clientIntent)) return true;
  }
  return isUserAuthoredTurnSource(submissionProvenance(input).source);
}

function isPausedQueueSend(clientIntent: string | undefined): boolean {
  return clientIntent === 'paused-queue-keep' || clientIntent === 'paused-queue-clear';
}

function genuineUserAdmission(
  input: TurnExecutionSubmission,
): Pick<AdmitTurnInput, 'genuineUserMessage'> {
  return isGenuineUserMessage(input) ? { genuineUserMessage: true } : {};
}

function isGenuineUserMessage(input: TurnExecutionSubmission): boolean {
  if (input.genuineUserQueryText.length > 0) return true;
  if (!input.input.attachments?.length) return false;
  const source = isQueueSubmission(input)
    ? input.ingress.provenance.source
    : input.provenance.source;
  return isUserAuthoredSource(source);
}

export function compactionAdmission(
  input: Parameters<TurnExecutionService['requestCompaction']>[0],
  turnId: string,
  candidateCreatedAtMs: number,
): AdmitTurnInput {
  return {
    sessionId: input.sessionId,
    turnId,
    busyReason: 'compaction',
    inputDigest: digestTurnInput({
      text: input.reason ?? '',
      origin: input.customInstructions ?? '',
    }),
    inputMetadata: { attachmentCount: 0, hasContent: Boolean(input.reason) },
    candidateCreatedAtMs,
    priority: { kind: 'fifo', candidateCreatedAtMs },
  };
}

export function compactionInput(
  lease: AgentCompactionInput['lease'],
  input: Parameters<TurnExecutionService['requestCompaction']>[0],
): AgentCompactionInput {
  return {
    lease,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.customInstructions ? { customInstructions: input.customInstructions } : {}),
  };
}

// 自动出队和手动“立即发送”都会产生新回执，原请求号是该队列项的唯一别名。
function originalQueueRequest(input: TurnExecutionSubmission): string | undefined {
  if (isQueueSubmission(input)) return input.ingress.receiptAliases?.[0];
  if (input.admissionPriority?.kind === 'selected-queue-item') return input.receiptAliases?.[0];
  return undefined;
}

export function hostRequest(input: TurnExecutionSubmission): AgentHostExecutionRequest {
  const queuedClientRequestId = originalQueueRequest(input);
  const common = {
    ...commonHostRequest(input),
    ...(queuedClientRequestId ? { queuedClientRequestId } : {}),
  };
  if (isQueueSubmission(input)) {
    const userMessageId = queueUserMessageId(input);
    return {
      ...common,
      provenance: input.ingress.provenance,
      queueItemIds: [input.ingress.itemId],
      ...(input.ingress.clientRequestId ? { clientRequestId: input.ingress.clientRequestId } : {}),
      ...(userMessageId ? { userMessageId } : {}),
    };
  }
  return {
    ...common,
    provenance: input.provenance,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    ...(input.userMessageId ? { userMessageId: input.userMessageId } : {}),
    ...(input.executionMode ? { executionMode: input.executionMode } : {}),
    ...(input.continuationAfterFailedTurn ? { continuationAfterFailedTurn: true } : {}),
  };
}

function commonHostRequest(input: TurnExecutionSubmission) {
  return {
    input: input.input,
    ...(!isQueueSubmission(input) && input.outputContract
      ? { outputContract: input.outputContract }
      : {}),
    ...(!isQueueSubmission(input) && input.executionDeadlineAtMs !== undefined
      ? { executionDeadlineAtMs: input.executionDeadlineAtMs }
      : {}),
    ...(input.immediateSendBatch
      ? {
          immediateSendBatch: {
            id: input.immediateSendBatch.id,
            members: input.immediateSendBatch.members.map((member, index, all) => ({
              input: {
                text: member.message.content,
                attachments: member.message.attachments,
                ...(member.message.quotedMessage
                  ? { quotedMessage: member.message.quotedMessage }
                  : {}),
                ...(index === all.length - 1 && input.input.genUi
                  ? { genUi: input.input.genUi }
                  : {}),
              },
              genuineUserQueryText: resolveGenuineUserQueryText({
                input: { text: member.message.content },
                provenance: member.provenance,
                delivery: {
                  hideUserMessage: member.message.hideUserMessage,
                  displayContent: member.message.displayContent,
                },
              }),
              userMessageId: member.userMessageId,
              messageKey: member.messageKey,
              createdAt: member.createdAt,
              provenance: member.provenance,
            })),
          },
        }
      : {}),
    genuineUserQueryText: input.genuineUserQueryText,
    ...(input.inputSafetyDecision ? { inputSafetyDecision: input.inputSafetyDecision } : {}),
    ...(input.requiresInputReview ? { requiresInputReview: true as const } : {}),
    ...(input.clientIntent ? { clientIntent: input.clientIntent } : {}),
  };
}

function queueUserMessageId(input: QueueTurnSubmission) {
  if (
    input.userMessageId &&
    input.ingress.userMessageId &&
    input.userMessageId !== input.ingress.userMessageId
  ) {
    throw new Error('Queue user message identity changed before AgentHost execution');
  }
  return input.userMessageId ?? input.ingress.userMessageId;
}

export function isQueueSubmission(input: TurnExecutionSubmission): input is QueueTurnSubmission {
  return 'ingress' in input;
}

export function submissionProvenance(input: TurnExecutionSubmission) {
  return isQueueSubmission(input) ? input.ingress.provenance : input.provenance;
}

function metadata(input: AgentHostUserInput) {
  return {
    attachmentCount: input.attachments?.length ?? 0,
    hasContent: input.text.length > 0,
  };
}

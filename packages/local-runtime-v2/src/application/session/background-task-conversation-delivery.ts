import { settleInBackground } from '../../service/plugin-system/index.js';
import {
  backgroundTaskDeliveryRetrySuffix,
  backgroundTaskNotificationReceiptAlias,
  buildBackgroundTaskDeliveryPrompt,
  parseBackgroundTaskDeliveryPromptTasks,
  type BackgroundTaskDeliveryPromptEntry,
} from '../../service/background-task/index.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  ConversationTurnRejectedError,
  type RuntimeConversation,
  type ConversationSteerInput,
} from '@mavis/conversation-contract';

import type { BackgroundTaskHost } from '@mavis/agent-tools/desktop';
import type { AgentHostSteeringMessage } from '@mavis/harness';
import type { BackgroundTask } from '@mavis/background-task/local';
import type { AssignmentOriginChannel } from '../../service/session-system/index.js';

const BACKGROUND_TASK_DELIVERY_PRODUCER = 'background-task-delivery';

/**
 * Drops or trims an active-Turn `<background-task-finished>` notice when one or
 * more of its tasks already entered the model's committed context in this Turn.
 * Uses only the trusted task previews carried by the notice itself, with no
 * evictable side cache.
 */
export function reconcileBackgroundTaskNotice(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly message: AgentHostSteeringMessage;
  readonly seenTaskIds: ReadonlySet<string>;
}): AgentHostSteeringMessage | undefined {
  const { message, seenTaskIds } = input;
  if (seenTaskIds.size === 0 || !isBackgroundNoticeMessage(message)) return message;

  const promptTasks = parseBackgroundTaskDeliveryPromptTasks(message.message.text);
  if (promptTasks) {
    return trimBackgroundNoticeEntries(message, promptTasks, seenTaskIds);
  }

  const originIds = readBackgroundTerminalTaskIds(message);
  if (!originIds || originIds.length === 0) return message;
  return originIds.every((id) => seenTaskIds.has(id)) ? undefined : message;
}

function isBackgroundNoticeMessage(message: AgentHostSteeringMessage): boolean {
  return (
    message.producerId === BACKGROUND_TASK_DELIVERY_PRODUCER ||
    readBackgroundTerminalTaskIds(message) !== undefined
  );
}

function trimBackgroundNoticeEntries(
  message: AgentHostSteeringMessage,
  tasks: readonly BackgroundTaskDeliveryPromptEntry[],
  seenTaskIds: ReadonlySet<string>,
): AgentHostSteeringMessage | undefined {
  const remaining = tasks.filter((task) => !seenTaskIds.has(task.taskId));
  if (remaining.length === tasks.length) return message;
  if (remaining.length === 0) return undefined;

  const remainingIds = remaining.map((task) => task.taskId);
  const remainingIdSet = new Set(remainingIds);
  const nextInputOrigin = updateInputOriginTaskIds(message.message.origin, remainingIds);
  const nextProvenance = updateProvenanceOriginTasks(
    message.provenance,
    remainingIds,
    remainingIdSet,
  );
  return {
    ...message,
    message: {
      ...message.message,
      text: buildBackgroundTaskDeliveryPrompt(remaining),
      ...(nextInputOrigin ? { origin: nextInputOrigin } : {}),
    },
    provenance: nextProvenance,
  };
}

function readBackgroundTerminalTaskIds(
  message: AgentHostSteeringMessage,
): readonly string[] | undefined {
  const origin =
    asRecord(message.message.origin) ??
    asRecord(asRecord(message.provenance.sourceContext)?.origin);
  if (origin?.kind !== 'background-task-terminal' || !Array.isArray(origin.taskIds)) {
    return undefined;
  }
  const ids = origin.taskIds.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  return ids.length > 0 ? ids : undefined;
}

function updateInputOriginTaskIds(
  origin: AgentHostSteeringMessage['message']['origin'],
  remainingIds: readonly string[],
): AgentHostSteeringMessage['message']['origin'] {
  if (!origin || origin.kind !== 'background-task-terminal') return origin;
  return {
    ...origin,
    taskIds: [...remainingIds],
  };
}

function updateProvenanceOriginTasks(
  provenance: AgentHostSteeringMessage['provenance'],
  remainingIds: readonly string[],
  remainingIdSet: ReadonlySet<string>,
): AgentHostSteeringMessage['provenance'] {
  const sourceContext = asRecord(provenance.sourceContext);
  const origin = asRecord(sourceContext?.origin);
  if (!sourceContext || origin?.kind !== 'background-task-terminal') return provenance;
  const filteredDisplayTasks = Array.isArray(origin.tasks)
    ? origin.tasks.filter((entry) => {
        const taskId = asRecord(entry)?.taskId;
        return typeof taskId === 'string' && remainingIdSet.has(taskId);
      })
    : undefined;
  const nextOrigin: Record<string, unknown> = {
    ...origin,
    taskIds: [...remainingIds],
  };
  if (filteredDisplayTasks !== undefined) {
    if (filteredDisplayTasks.length > 0) nextOrigin.tasks = filteredDisplayTasks;
    else delete nextOrigin.tasks;
  }
  return {
    ...provenance,
    sourceContext: {
      ...sourceContext,
      origin: nextOrigin,
    },
  };
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

export async function startConversationBackgroundTaskDeliveryTurn(input: {
  host: BackgroundTaskHost;
  conversation: RuntimeConversation;
  ownerSessionId: string;
  tasks: readonly BackgroundTask[];
  batchTaskIds: readonly string[];
  observedTerminalCount: number;
  /** The IM chat the tasks were started from; the wake's final reply is also sent there. */
  replyChannel?: AssignmentOriginChannel;
  /** Retry attempt counter after an activated delivery Turn fails mid-execution. */
  deliveryAttempt?: number;
  /** Notifies the scheduler when an activated delivery Turn fails asynchronously. */
  onActivatedTurnFailed?: (error: unknown) => void;
  /**
   * Final admission check, run against the exact Turn the delivery would land
   * in. Async because deciding may need to read that Turn's persisted source.
   */
  holdAtAdmission?: (admission: {
    readonly mode: 'activated' | 'steered';
    readonly turnId: string;
  }) => 'busy' | 'skipped' | undefined | Promise<'busy' | 'skipped' | undefined>;
}): Promise<'delivered' | 'busy' | 'skipped' | 'failed'> {
  let held: 'busy' | 'skipped' | undefined;
  try {
    const steered = await input.conversation.ingress.steer(
      buildSteerRequest(input, (decision) => {
        held = decision;
      }),
    );
    // Delivery only needs the admission ACK; the owner Turn keeps running.
    if (steered.mode === 'activated') {
      observeActivatedDeliveryTurn(
        input.host,
        input.ownerSessionId,
        steered,
        input.onActivatedTurnFailed,
      );
    }
    return held ?? 'delivered';
  } catch (error) {
    if (held) return held;
    return classifyDeliveryError(input.host, input.ownerSessionId, input.batchTaskIds, error);
  }
}

function buildSteerRequest(
  input: Parameters<typeof startConversationBackgroundTaskDeliveryTurn>[0],
  onHeld: (decision: 'busy' | 'skipped') => void,
): ConversationSteerInput {
  const { holdAtAdmission } = input;
  const base = buildBackgroundTaskDeliveryInput({
    ownerSessionId: input.ownerSessionId,
    tasks: input.tasks,
    batchTaskIds: input.batchTaskIds,
    observedTerminalCount: input.observedTerminalCount,
    requestedTurnId: `turn_task_delivery_${randomUUID()}`,
    ...(input.replyChannel ? { replyChannel: input.replyChannel } : {}),
    ...(input.deliveryAttempt ? { deliveryAttempt: input.deliveryAttempt } : {}),
  });
  if (!holdAtAdmission) return base;
  return {
    ...base,
    preDelivery: {
      accept: async (admission) => {
        const decision = await holdAtAdmission(admission);
        if (decision) {
          onHeld(decision);
          throw new BackgroundDeliveryWithheldError(decision);
        }
      },
    },
  };
}

function observeActivatedDeliveryTurn(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  steered: { readonly turnId: string; readonly completion: Promise<unknown> },
  onActivatedTurnFailed?: (error: unknown) => void,
): void {
  settleInBackground(
    (async () => {
      try {
        const settled = await steered.completion;
        if (
          settled &&
          typeof settled === 'object' &&
          (settled as { readonly status?: unknown }).status === 'failed'
        ) {
          // AgentHost settles a failed Turn with the error itself (`{ status, error }`); the
          // production `toTurnResult` seam settles it with `{ status, error: string, errorCode }`.
          // Forwarding an error that keeps both keeps the retry policy able to tell a deterministic
          // model-configuration refusal from a transient failure, which a generic message hides.
          const failure = (settled as { readonly error?: unknown }).error;
          const message = (settled as { readonly errorMessage?: unknown }).errorMessage;
          const errorCode = (settled as { readonly errorCode?: unknown }).errorCode;
          const detail = settledFailureDetail(failure, message);
          host.matrixLogger?.warn(
            { sessionId: ownerSessionId, turnId: steered.turnId },
            `Background task delivery Turn failed: ${detail}`,
          );
          onActivatedTurnFailed?.(settledFailureError(failure, errorCode, detail));
        }
      } catch (error) {
        host.matrixLogger?.warn(
          { sessionId: ownerSessionId, turnId: steered.turnId },
          `Background task delivery Turn failed: ${String(error)}`,
        );
        if ((error as { readonly name?: string } | null)?.name !== 'AbortError') {
          onActivatedTurnFailed?.(error);
        }
      }
    })(),
  );
}

/** What the warning states: the producer's own message, else the settled error, else the generic line. */
function settledFailureDetail(failure: unknown, message: unknown): string {
  if (typeof message === 'string') return message;
  if (failure instanceof Error) return failure.message;
  // `toTurnResult` flattens a failed Turn into `{ status: 'failed', error: string }`.
  if (typeof failure === 'string' && failure.trim().length > 0) return failure;
  return 'Activated background delivery turn settled as failed';
}

/** The route code a flattened settlement still states, when it is a usable non-empty string. */
function readSettledErrorCode(errorCode: unknown): string | undefined {
  if (typeof errorCode !== 'string') return undefined;
  return errorCode.trim().length > 0 ? errorCode : undefined;
}

/** Adds the route code an error does not carry yet, keeping the error's own identity. */
function withSettledErrorCode(error: object, code: string | undefined, detail: string): unknown {
  if (code === undefined || Reflect.get(error, 'code') !== undefined) return error;
  try {
    return Object.assign(error, { code });
  } catch {
    // A frozen error keeps its identity through `cause`, which the guard walks.
    return Object.assign(new Error(error instanceof Error ? error.message : detail), {
      cause: error,
      code,
    });
  }
}

/**
 * The error the retry policy reads. A flattened settlement (`error: string`) is rebuilt as an
 * Error carrying the route code, so a `ModelRouteAvailabilityError` that lost its shape at the
 * `toTurnResult` seam is still recognized downstream; an object error keeps its own identity and
 * only gains a code it lacks.
 */
function settledFailureError(failure: unknown, errorCode: unknown, detail: string): unknown {
  const code = readSettledErrorCode(errorCode);
  if (typeof failure === 'string') {
    // A flattened `ConversationTurnResult` keeps the refusal as text only.
    const error = new Error(failure.trim().length > 0 ? failure : detail);
    return withSettledErrorCode(error, code, detail);
  }
  if (failure === null || failure === undefined || typeof failure !== 'object') {
    return failure ?? new Error(detail);
  }
  return withSettledErrorCode(failure, code, detail);
}

function classifyDeliveryError(
  host: BackgroundTaskHost,
  ownerSessionId: string,
  batchTaskIds: readonly string[],
  error: unknown,
): 'busy' | 'failed' {
  if (error instanceof ConversationTurnRejectedError) return 'busy';
  try {
    host.matrixLogger?.warn(
      { sessionId: ownerSessionId, turnId: batchDeliveryIdentity(batchTaskIds) },
      `Local background task delivery failed for ${batchTaskIds.join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } catch {
    // Diagnostic failures must not change the transport result or abandon retries.
  }
  return 'failed';
}

class BackgroundDeliveryWithheldError extends Error {
  override readonly name = 'AbortError';

  constructor(readonly result: 'busy' | 'skipped') {
    super('Background task delivery was withheld at final admission');
  }
}

export function buildBackgroundTaskDeliveryInput(input: {
  ownerSessionId: string;
  tasks: readonly BackgroundTask[];
  batchTaskIds: readonly string[];
  observedTerminalCount: number;
  requestedTurnId: string;
  replyChannel?: AssignmentOriginChannel;
  deliveryAttempt?: number;
}): ConversationSteerInput {
  const displayTasks = input.tasks
    .filter((task) => task.kind === 'bash')
    .map((task) => ({
      taskId: task.taskId,
      name: task.description?.trim() || task.taskId,
      status: task.status,
    }));
  const idempotencyKey = `${batchDeliveryIdentity(input.batchTaskIds)}${backgroundTaskDeliveryRetrySuffix(input.deliveryAttempt)}`;
  const continuedFromTurnId = backgroundTaskOriginTurnId(input.tasks);
  return {
    sessionId: input.ownerSessionId,
    source: 'background-task',
    requestedTurnId: input.requestedTurnId,
    producerId: BACKGROUND_TASK_DELIVERY_PRODUCER,
    idempotencyKey,
    receiptAliases: input.tasks.map((task) =>
      backgroundTaskNotificationReceiptAlias(task.taskId, input.deliveryAttempt),
    ),
    ...(displayTasks.length
      ? {
          activationDisplayContent: displayTasks
            .map((task) => `Background task “${task.name}”: ${task.status}.`)
            .join('\n'),
        }
      : {}),
    message: {
      content: buildBackgroundTaskDeliveryPrompt(input.tasks),
      attachments: [],
      hideUserMessage: true,
      origin: {
        kind: 'background-task-terminal',
        taskIds: input.tasks.map((task) => task.taskId),
        observedTerminalCount: input.observedTerminalCount,
        ...(displayTasks.length ? { tasks: displayTasks } : {}),
        // Read back by the final-reply observer from the Turn's source; AgentHost drops it.
        ...(input.replyChannel ? { replyChannel: input.replyChannel } : {}),
        ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
      },
    },
  };
}

function taskOriginTurnId(task: BackgroundTask): string | undefined {
  const continued = task.metadata?.['continuedFromTurnId'];
  if (typeof continued === 'string' && continued.length > 0) return continued;
  const parent = task.metadata?.['parentTurnId'];
  return typeof parent === 'string' && parent.length > 0 ? parent : undefined;
}

/**
 * Attributes a delivery batch only when every task in the batch shares the same
 * origin turn. Mixed-origin batches stay unattributed so a Bunny-dispatched task
 * is never silently closed as a user round.
 */
function backgroundTaskOriginTurnId(tasks: readonly BackgroundTask[]): string | undefined {
  let sharedOrigin: string | undefined;
  for (const task of tasks) {
    const origin = taskOriginTurnId(task);
    if (!origin) return undefined;
    if (sharedOrigin === undefined) {
      sharedOrigin = origin;
    } else if (sharedOrigin !== origin) {
      return undefined;
    }
  }
  return sharedOrigin;
}

function batchDeliveryIdentity(taskIds: readonly string[]): string {
  if (taskIds.length === 1 && taskIds[0]) return taskIds[0];
  const digest = createHash('sha256')
    .update(JSON.stringify([...taskIds].sort()))
    .digest('hex');
  return `background-task-batch:${digest}`;
}

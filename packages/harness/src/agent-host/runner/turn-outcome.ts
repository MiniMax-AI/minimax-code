import { readMiniAppSuggestionResult } from '@mavis/shared/miniapp-suggestion';
import {
  MsgType,
  RespDataType,
  Role,
  ToolCallStatus,
} from '@mavis/agent-core/protocol/agent-message';
import { RuntimeEventStatus, RuntimeEventType, type IRuntimeEvent } from '@mavis/protocol';
import {
  BYOK_UPSTREAM_ERROR_SOURCE,
  parseByokErrorAttribution,
} from '@mavis/shared/byok-error-attribution';

import type { LocalRuntimeTurnRuntimeOutcome } from '../execution/executor.js';

export function deriveLocalTurnRuntimeOutcome(
  events: readonly IRuntimeEvent[],
): LocalRuntimeTurnRuntimeOutcome {
  const state: MutableOutcome = {
    status: 'unknown',
    waitingForUser: false,
  };
  events.forEach((event) => updateOutcome(state, event));

  return {
    status: state.status,
    ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
    ...(typeof state.errorCode === 'number' ? { errorCode: state.errorCode } : {}),
    ...(state.errorSource ? { errorSource: state.errorSource } : {}),
    ...(state.errorDetail ? { errorDetail: state.errorDetail } : {}),
    ...(state.errorProviderId ? { errorProviderId: state.errorProviderId } : {}),
    ...(state.messageId ? { messageId: state.messageId } : {}),
    ...(state.miniAppSuggestionMessageId
      ? { miniAppSuggestionMessageId: state.miniAppSuggestionMessageId }
      : {}),
    ...(state.replyMessageId ? { replyMessageId: state.replyMessageId } : {}),
    ...(state.waitingForUser ? { waitingForUser: true } : {}),
  };
}

interface MutableOutcome {
  status: LocalRuntimeTurnRuntimeOutcome['status'];
  errorMessage?: string;
  errorCode?: number;
  errorSource?: string;
  errorDetail?: string;
  errorProviderId?: string;
  messageId?: string;
  replyMessageId?: string;
  miniAppSuggestionMessageId?: string;
  waitingForUser: boolean;
  /** Assistant msg_id that carried the latest waiting-for-user tool result. */
  waitingForUserMessageId?: string;
}

/**
 * waitingForUser reflects only the tail of the turn: it is set by a finished
 * waiting ask_user result and cleared once a different assistant message
 * produces further output (text, thinking, or tool calls). Repeated frames of
 * the waiting message itself, user-role frames, and frames without msg_id
 * never clear it.
 */
function updateWaitingForUser(
  state: MutableOutcome,
  message: StreamMessageFields | undefined,
  eventMessageId: string | undefined,
): void {
  if (Array.isArray(message?.tool_calls) && message.tool_calls.some(isWaitingForUserCall)) {
    state.waitingForUser = true;
    state.waitingForUserMessageId = eventMessageId ?? state.waitingForUserMessageId;
    return;
  }
  if (!state.waitingForUser || eventMessageId === undefined) return;
  if (eventMessageId === state.waitingForUserMessageId) return;
  if (!hasAssistantOutput(message)) return;
  state.waitingForUser = false;
  state.waitingForUserMessageId = undefined;
}

function readParsedAgentMessage(parsed: ReturnType<typeof parseStreamResponse>) {
  if (parsed?.type === RespDataType.AgentMessage) return parsed.agent_message;
  if (parsed?.type === RespDataType.AgentMessageChunk) return parsed.agent_message_chunk;
  return undefined;
}

function hasAssistantOutput(message: StreamMessageFields | undefined): boolean {
  if (!message || message.role === Role.User) return false;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true;
  return isNonEmptyString(message.msg_content) || isNonEmptyString(message.thinking_content);
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function updateOutcome(state: MutableOutcome, event: IRuntimeEvent): void {
  if (event.type === RuntimeEventType.STREAM_RESP) {
    updateStreamOutcome(state, readParsedAgentMessage(parseStreamResponse(event)));
    return;
  }
  if (event.type !== RuntimeEventType.SESSION_STATUS) return;
  const terminalStatus = event.payload?.status;
  if (terminalStatus === RuntimeEventStatus.COMPLETED) {
    applyCompletedOutcome(state);
    return;
  }
  if (!isAbnormalTerminalStatus(terminalStatus)) return;
  applyAbnormalOutcome(state, event, terminalStatus);
}

function updateStreamOutcome(state: MutableOutcome, message?: StreamMessageFields): void {
  if (!message) return;
  const eventMessageId = typeof message.msg_id === 'string' ? message.msg_id : undefined;
  if (message.role === Role.Assistant)
    updateMiniAppSuggestionSource(state, eventMessageId, message.tool_calls);
  state.messageId = eventMessageId ?? state.messageId;
  state.replyMessageId = readReplyMessageId(message) ?? state.replyMessageId;
  updateWaitingForUser(state, message, eventMessageId);
}

function updateMiniAppSuggestionSource(
  state: MutableOutcome,
  eventMessageId: string | undefined,
  calls: unknown,
): void {
  if (eventMessageId && Array.isArray(calls) && calls.length) {
    const last = calls.at(-1);
    if (
      last?.tool_name === 'wrap_up' &&
      last.tool_call_status === ToolCallStatus.Finished &&
      readMiniAppSuggestionResult(last.tool_call_result_data)
    ) {
      state.miniAppSuggestionMessageId = eventMessageId;
    } else if (eventMessageId === state.miniAppSuggestionMessageId) {
      state.miniAppSuggestionMessageId = undefined;
    }
  }
}

function applyCompletedOutcome(state: MutableOutcome): void {
  state.status = 'completed';
  state.errorMessage = undefined;
  state.errorCode = undefined;
  state.errorSource = undefined;
  state.errorDetail = undefined;
  state.errorProviderId = undefined;
}

function applyAbnormalOutcome(
  state: MutableOutcome,
  event: IRuntimeEvent,
  terminalStatus: RuntimeEventStatus.ABORTED | RuntimeEventStatus.FAILED,
): void {
  state.status = terminalStatus === RuntimeEventStatus.ABORTED ? 'aborted' : 'failed';
  const rawMessage =
    event.payload?.error?.message ??
    event.payload?.stop_reason?.message ??
    (state.status === 'failed' ? 'Local runtime turn failed' : undefined);
  const normalized = normalizeError(rawMessage, readRuntimeErrorCode(event));
  state.errorMessage = normalized.errorMessage;
  state.errorCode = normalized.errorCode;
  state.errorSource = normalized.errorSource;
  state.errorDetail = normalized.errorDetail;
  state.errorProviderId = normalized.errorProviderId;
}

function isAbnormalTerminalStatus(
  status: unknown,
): status is RuntimeEventStatus.ABORTED | RuntimeEventStatus.FAILED {
  return status === RuntimeEventStatus.ABORTED || status === RuntimeEventStatus.FAILED;
}

function normalizeError(
  rawMessage: string | undefined,
  rawErrorCode: number | undefined,
): Omit<LocalRuntimeTurnRuntimeOutcome, 'status' | 'messageId' | 'waitingForUser'> {
  const attributed = parseByokErrorAttribution(rawMessage);
  if (attributed) {
    return {
      errorMessage: attributed.message,
      errorCode: attributed.errorCode ?? rawErrorCode ?? 50_000,
      errorSource: BYOK_UPSTREAM_ERROR_SOURCE,
      errorDetail: attributed.errorDetail,
      errorProviderId: attributed.errorProviderId,
    };
  }
  return {
    ...(rawMessage ? { errorMessage: rawMessage } : {}),
    ...(typeof rawErrorCode === 'number' ? { errorCode: rawErrorCode } : {}),
  };
}

function readRuntimeErrorCode(event: IRuntimeEvent): number | undefined {
  const code = event.payload?.error?.code;
  return typeof code === 'number' ? code : undefined;
}

/** msg_id of an assistant frame with visible text; see `replyMessageId`. */
function readReplyMessageId(message: StreamMessageFields | undefined): string | undefined {
  if (
    !message ||
    message.role !== Role.Assistant ||
    message.msg_type === MsgType.SystemEvent ||
    !isNonEmptyString(message.msg_content) ||
    typeof message.msg_id !== 'string' ||
    !message.msg_id
  )
    return undefined;
  return message.msg_id;
}

function isWaitingForUserCall(call: unknown): boolean {
  if (!call || typeof call !== 'object') return false;
  const record = call as {
    readonly tool_name?: unknown;
    readonly tool_call_status?: unknown;
    readonly tool_call_result_data?: unknown;
  };
  if (record.tool_call_status !== ToolCallStatus.Finished) return false;
  const result = parseToolCallResult(record.tool_call_result_data);
  if (result?.details?.waiting_for_user === true) return true;
  // Decision v3: a suppressed ask_user resolves inline and keeps the turn
  // running; only an explicit false opts out of the legacy fallback below.
  if (result?.details?.waiting_for_user === false) return false;
  if (record.tool_name === 'ask_user' && result?.terminate === true) return true;
  return record.tool_name === 'ask_user';
}

function parseToolCallResult(value: unknown):
  | {
      readonly terminate?: unknown;
      readonly details?: { readonly waiting_for_user?: unknown };
    }
  | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value) as ReturnType<typeof parseToolCallResult>;
  } catch {
    return undefined;
  }
}

interface StreamMessageFields {
  readonly msg_id?: unknown;
  readonly msg_type?: unknown;
  readonly role?: unknown;
  readonly msg_content?: unknown;
  readonly thinking_content?: unknown;
  readonly tool_calls?: unknown;
}

function parseStreamResponse(event: IRuntimeEvent):
  | {
      readonly type?: unknown;
      readonly agent_message?: StreamMessageFields;
      readonly agent_message_chunk?: StreamMessageFields;
    }
  | undefined {
  const raw = event.payload?.stream_resp;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as ReturnType<typeof parseStreamResponse>;
  } catch {
    return undefined;
  }
}

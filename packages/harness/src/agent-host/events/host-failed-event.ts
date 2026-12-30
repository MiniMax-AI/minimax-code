import {
  RUNTIME_EVENT_SCHEMA,
  RuntimeEventStatus,
  RuntimeEventType,
  RuntimeStopReasonType,
  type RuntimeEvent,
  type RuntimeProtocolError,
} from '@mavis/agent-core/protocol';

import type { AgentEventContext } from './contracts.js';

/**
 * `protocolError` 由宿主注入：解析阶段的错默认没有错误码，会话投影读不到，
 * 账号封控是例外（本地判定和服务端拒绝要落在同一个 40321 上）。
 * AgentHost 不认识产品错误码，识别放在宿主侧。
 */
export function buildHostFailedEvent(
  context: AgentEventContext,
  error: unknown,
  protocolErrorBuilder?: (error: unknown, message: string) => RuntimeProtocolError | undefined,
): RuntimeEvent {
  const message = formatUnknownError(error);
  const protocolError = protocolErrorBuilder?.(error, message);
  return {
    schema: RUNTIME_EVENT_SCHEMA,
    event_id: `agent-host-failed:${context.turnId}`,
    session_id: context.sessionId,
    turn_id: context.turnId,
    type: RuntimeEventType.SESSION_STATUS,
    payload: {
      status: RuntimeEventStatus.FAILED,
      stop_reason: {
        type: RuntimeStopReasonType.ERROR,
        message,
      },
      ...(protocolError ? { error: protocolError } : {}),
    },
  };
}

const CANONICAL_HISTORY_MISSING_MARKER = 'CANONICAL_HISTORY_MISSING';

function isCanonicalHistoryMissingError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (
      current.name === 'CanonicalHistoryTargetMissingError' ||
      Reflect.get(current, 'code') === CANONICAL_HISTORY_MISSING_MARKER
    ) {
      return true;
    }
    current = Reflect.get(current, 'cause');
  }
  return false;
}

function formatUnknownError(error: unknown): string {
  try {
    if (isCanonicalHistoryMissingError(error)) {
      return CANONICAL_HISTORY_MISSING_MARKER;
    }
    const message =
      error instanceof Error
        ? nonEmptyFailureMessage(error.message)
        : formatPrimitiveFailure(error);
    return isInternalHistoryFailure(message)
      ? 'Conversation history could not be safely updated. Please retry.'
      : message;
  } catch {
    return 'Unknown AgentHost failure.';
  }
}

function isInternalHistoryFailure(message: string): boolean {
  return /(?:canonical history|turn history mutation|retracted turn|history retraction|history settlement)/iu.test(
    message,
  );
}

function formatPrimitiveFailure(error: unknown): string {
  if (typeof error === 'string') return nonEmptyFailureMessage(error);
  if (
    typeof error === 'number' ||
    typeof error === 'bigint' ||
    typeof error === 'boolean' ||
    typeof error === 'symbol'
  ) {
    return String(error);
  }
  return 'Unknown AgentHost failure.';
}

function nonEmptyFailureMessage(message: unknown): string {
  return typeof message === 'string' && message ? message : 'Unknown AgentHost failure.';
}

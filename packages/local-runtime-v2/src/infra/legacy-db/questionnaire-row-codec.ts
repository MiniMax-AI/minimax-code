import type {
  AskQuestionnaireReplyPayload,
  AskQuestionnaireRequest,
  AskQuestionnaireResponseMode,
  AskQuestionnaireStatus,
} from '@mavis/shared/questionnaire';

import { logger } from '../logging/logger.js';
import type { LocalMessageChannelContext } from '../conversation/input-contracts.js';
import type { QuestionnaireRequestRecord } from './questionnaire-contracts.js';

export interface QuestionnaireRequestRow {
  request_id?: string;
  session_id?: string;
  agent_name?: string | null;
  msg_id?: string | null;
  origin_channel_context_json?: string | null;
  request_json?: string;
  status?: string;
  created_at?: number;
  answered_at?: number | null;
  reply_payload?: string | null;
  injected_at?: number | null;
  dismissed_at?: number | null;
  response_mode?: string | null;
}

export const QUESTIONNAIRE_ROW_SELECT = `
  request_id, session_id, agent_name, msg_id, origin_channel_context_json, request_json,
  status, created_at, answered_at, reply_payload, injected_at, dismissed_at, response_mode
`;

export const QUALIFIED_QUESTIONNAIRE_ROW_SELECT = `
  qr.request_id, qr.session_id, qr.agent_name, qr.msg_id, qr.origin_channel_context_json,
  qr.request_json,
  qr.status, qr.created_at, qr.answered_at, qr.reply_payload, qr.injected_at,
  qr.dismissed_at, qr.response_mode
`;

function toQuestionnaireRequestRecord(row: QuestionnaireRequestRow): QuestionnaireRequestRecord {
  const requestId = requireString(row.request_id, 'request_id');
  const sessionId = requireString(row.session_id, 'session_id');
  const request = readQuestionnaireRequest(row, requestId);
  const replyPayload = readReplyPayload(row.reply_payload);

  const originChannelContext = parseQuestionnaireOriginChannelContext(
    row.origin_channel_context_json,
  );
  const responseMode = parseResponseMode(row.response_mode, requestId);
  return {
    requestId,
    sessionId,
    ...(row.agent_name ? { agentName: row.agent_name } : {}),
    ...(row.msg_id ? { msgId: row.msg_id } : {}),
    ...(originChannelContext ? { originChannelContext } : {}),
    request,
    ...(responseMode ? { responseMode } : {}),
    status: isValidStatus(row.status) ? row.status : 'pending',
    createdAt: Number(row.created_at ?? 0),
    ...readLifecycleFields(row, replyPayload),
  };
}

function readLifecycleFields(
  row: QuestionnaireRequestRow,
  replyPayload: AskQuestionnaireReplyPayload | undefined,
): Pick<QuestionnaireRequestRecord, 'answeredAt' | 'replyPayload' | 'injectedAt' | 'dismissedAt'> {
  return {
    ...(typeof row.answered_at === 'number' ? { answeredAt: row.answered_at } : {}),
    ...(replyPayload ? { replyPayload } : {}),
    ...(typeof row.injected_at === 'number' ? { injectedAt: row.injected_at } : {}),
    ...(typeof row.dismissed_at === 'number' ? { dismissedAt: row.dismissed_at } : {}),
  };
}

function readQuestionnaireRequest(
  row: QuestionnaireRequestRow,
  requestId: string,
): AskQuestionnaireRequest {
  try {
    return JSON.parse(requireString(row.request_json, 'request_json')) as AskQuestionnaireRequest;
  } catch {
    return {
      schemaVersion: 2,
      id: requestId,
      presentation: { replaceComposer: true, showProgress: true, allowBackNavigation: true },
      steps: [],
      status: 'expired',
      createdAt: Number(row.created_at ?? 0),
    };
  }
}

function readReplyPayload(
  raw: string | null | undefined,
): AskQuestionnaireReplyPayload | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as AskQuestionnaireReplyPayload;
  } catch {
    return undefined;
  }
}

function hasRequiredChannelFields(
  value: Partial<LocalMessageChannelContext>,
): value is LocalMessageChannelContext {
  return (
    typeof value.platform === 'string' &&
    typeof value.chatType === 'string' &&
    typeof value.chatId === 'string' &&
    typeof value.senderId === 'string' &&
    typeof value.clientName === 'string'
  );
}

/**
 * The chat the questionnaire was asked in. Every field is read back from the
 * stored JSON with the same string check, including the optional
 * `targetAgentId` (the runtime target identity captured at channel admission):
 * a late answer must return with the full original context, so nothing that
 * was persisted may be dropped on read.
 */
export function parseQuestionnaireOriginChannelContext(
  raw: string | null | undefined,
): LocalMessageChannelContext | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<LocalMessageChannelContext> | null;
    if (!value) return undefined;
    if (!hasRequiredChannelFields(value)) {
      return undefined;
    }
    const threadId = optionalChannelString(value.threadId);
    const sourceMessageId = optionalChannelString(value.sourceMessageId);
    const contextToken = optionalChannelString(value.contextToken);
    const targetAgentId = optionalChannelString(value.targetAgentId);
    return {
      platform: value.platform,
      chatType: value.chatType,
      chatId: value.chatId,
      senderId: value.senderId,
      clientName: value.clientName,
      ...(threadId ? { threadId } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      ...(contextToken ? { contextToken } : {}),
      ...(targetAgentId ? { targetAgentId } : {}),
    };
  } catch {
    return undefined;
  }
}

function optionalChannelString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The column is written only by the runtime, so an unknown value means a
 * newer or corrupted row. Treat it as legacy: the legacy lifecycle is the
 * conservative one (it keeps every gate), and it is what older builds did.
 */
function parseResponseMode(
  value: unknown,
  requestId: string,
): AskQuestionnaireResponseMode | undefined {
  if (value === 'sync' || value === 'async') return value;
  if (value !== null && value !== undefined) {
    logger.warn(
      { requestId, rawResponseMode: String(value), reason: 'unknown_response_mode' },
      'Questionnaire row has an unknown response_mode; treating it as legacy',
    );
  }
  return undefined;
}

function isValidStatus(value: unknown): value is AskQuestionnaireStatus {
  return (
    value === 'pending' ||
    value === 'answered' ||
    value === 'expired' ||
    value === 'superseded' ||
    value === 'dismissed'
  );
}

function requireString(value: unknown, column: string): string {
  if (typeof value === 'string') return value;
  throw new Error(`questionnaire_requests.${column} is missing`);
}

export function isOwnedActionRequestJson(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return isOwnedActionRequest(
      normalizePersistedQuestionnaireRequest(JSON.parse(raw) as AskQuestionnaireRequest),
    );
  } catch {
    return false;
  }
}

export function isOwnedActionRequest(request: Pick<AskQuestionnaireRequest, 'mode'>): boolean {
  return (
    typeof request.mode === 'string' &&
    request.mode !== 'questionnaire' &&
    request.mode !== 'feature-enable'
  );
}

export function toCompatibleQuestionnaireRequestRecord(
  row: QuestionnaireRequestRow,
): QuestionnaireRequestRecord {
  const record = toQuestionnaireRequestRecord(row);
  return {
    ...record,
    request: normalizePersistedQuestionnaireRequest(record.request),
  };
}

/**
 * Read-only compatibility for rows written before Questionnaire adopted
 * `mode` / `modePayload`. New writes remain canonical and old JSON is not
 * rewritten, so rollback keeps seeing its original storage contract.
 */
function normalizePersistedQuestionnaireRequest(
  request: AskQuestionnaireRequest,
): AskQuestionnaireRequest {
  if (typeof request.mode === 'string') return request;
  const { purpose, planReview, ...canonical } = request as AskQuestionnaireRequest & {
    purpose?: unknown;
    planReview?: unknown;
  };
  const legacyPurpose: unknown = purpose;
  if (legacyPurpose === 'plan_enter_confirmation') {
    return { ...canonical, mode: 'plan' };
  }
  if (legacyPurpose === 'plan_exit_review') {
    return {
      ...canonical,
      mode: 'plan',
      modePayload: { planReview: readPreModePlanReview(planReview) },
    };
  }
  return { ...canonical, mode: 'questionnaire' };
}

function readPreModePlanReview(value: unknown): {
  readonly markdown: string;
  readonly path: string;
} {
  const markdown =
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'markdown') === 'string'
      ? (Reflect.get(value, 'markdown') as string)
      : '';
  const path =
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'path') === 'string'
      ? (Reflect.get(value, 'path') as string)
      : '';
  // Keep incomplete persisted Plan reviews inside the Plan-owned recovery lane.
  // The owner validates both fields and fails closed instead of letting startup
  // recovery inject this row as an ordinary Questionnaire reply.
  return { markdown, path };
}

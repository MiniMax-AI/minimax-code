import * as acp from '@agentclientprotocol/sdk';

import { simplifyAssistantContentForTerminal } from '../application/assistant-content.js';
import { TuiLoginRequiredError, requireTuiAgentAccess } from '../application/login-gate.js';
import { TuiRunCoordinator } from '../application/run-coordinator.js';
import type { TuiRuntimeEvent, TuiSession, TuiSessionMcpServer } from '../runtime/port.js';
import type { TuiAcpRuntime } from './runtime.js';

export const ACP_SIDE_QUESTION_METHOD = '_session/side_question';
export const MCODE_SIDE_QUESTION_METHOD = 'mcode/session/btw';

const BTW_SIDE_SESSION_PURPOSE = 'peek_btw_session';
const BTW_SIDE_SESSION_TITLE = 'BTW';
const BTW_REJECT_NO_BOUNDARY = 'This Session has no settled reply to branch from yet.';

export interface TuiAcpSideQuestionRequest {
  readonly sessionId: string;
  readonly question: string;
}

export interface TuiAcpSideQuestionResponse {
  readonly answer: string;
}

export function parseSideQuestionRequest(value: unknown): TuiAcpSideQuestionRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw acp.RequestError.invalidParams(undefined, 'Side question params must be an object.');
  }
  const record = value as Record<string, unknown>;
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!sessionId) {
    throw acp.RequestError.invalidParams(
      undefined,
      'Side question params require a non-empty sessionId.',
    );
  }
  const rawQuestion =
    typeof record.question === 'string'
      ? record.question
      : typeof record.text === 'string'
        ? record.text
        : '';
  const question = rawQuestion.trim();
  if (!question) {
    throw acp.RequestError.invalidParams(
      undefined,
      'Side question params require a non-empty question.',
    );
  }
  return { sessionId, question };
}

export interface ExecuteTuiAcpSideQuestionOptions {
  readonly runtime: TuiAcpRuntime;
  readonly parentSession: TuiSession;
  readonly isParentPending: boolean;
  readonly mcpServers?: readonly TuiSessionMcpServer[];
  readonly question: string;
  readonly version: string;
  readonly createTurnId: () => string;
  readonly registerEphemeralSideSession: (sessionId: string, agentName: string) => void;
  readonly unregisterEphemeralSideSession: (sessionId: string) => void;
  readonly signal?: AbortSignal;
}

export async function executeTuiAcpSideQuestion(
  options: ExecuteTuiAcpSideQuestionOptions,
): Promise<TuiAcpSideQuestionResponse> {
  const { runtime, parentSession, isParentPending, mcpServers, question, signal } = options;
  if (signal?.aborted) {
    throw acp.RequestError.requestCancelled(undefined, 'The side question was cancelled.');
  }
  if (isParentPending) {
    throw acp.RequestError.invalidParams(undefined, BTW_REJECT_NO_BOUNDARY);
  }
  try {
    await requireTuiAgentAccess(runtime, parentSession.sessionId);
  } catch (error) {
    if (error instanceof TuiLoginRequiredError) {
      throw acp.RequestError.authRequired(undefined, error.message);
    }
    throw error;
  }
  if (signal?.aborted) {
    throw acp.RequestError.requestCancelled(undefined, 'The side question was cancelled.');
  }
  const forkOptions = await runtime.getSessionForkOptions(parentSession.sessionId);
  if (!forkOptions.canFork) {
    throw acp.RequestError.invalidParams(
      undefined,
      forkOptions.unavailableReason
        ? `${BTW_REJECT_NO_BOUNDARY} (${forkOptions.unavailableReason})`
        : BTW_REJECT_NO_BOUNDARY,
    );
  }
  if (signal?.aborted) {
    throw acp.RequestError.requestCancelled(undefined, 'The side question was cancelled.');
  }

  const sideSession = await runtime.createSession({
    workspaceDir: parentSession.workspaceDir ?? process.cwd(),
    ...(parentSession.agentName ? { agentName: parentSession.agentName } : {}),
    parentSessionId: parentSession.sessionId,
    visibility: 'hidden',
    purpose: BTW_SIDE_SESSION_PURPOSE,
    title: BTW_SIDE_SESSION_TITLE,
  });
  const agentName = sideSession.agentName ?? parentSession.agentName ?? 'mavis';
  options.registerEphemeralSideSession(sideSession.sessionId, agentName);
  const coordinator = new TuiRunCoordinator(runtime);
  const onAbort = () => {
    void coordinator.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  let mcpConfigured = false;
  try {
    if (signal?.aborted) {
      throw acp.RequestError.requestCancelled(undefined, 'The side question was cancelled.');
    }
    if (mcpServers && mcpServers.length > 0) {
      await runtime.configureSessionMcpServers(sideSession.sessionId, mcpServers);
      mcpConfigured = true;
      if (signal?.aborted) {
        throw acp.RequestError.requestCancelled(undefined, 'The side question was cancelled.');
      }
    }
    const result = await coordinator.execute({
      turnId: options.createTurnId(),
      session: Promise.resolve(sideSession),
      content: question,
      workspace: sideSession.workspaceDir ?? parentSession.workspaceDir ?? process.cwd(),
      version: options.version,
      allowAmbientExecutionDeadline: true,
      policy: { requireAnswer: true },
    });
    if (signal?.aborted || result.status === 'cancelled') {
      throw acp.RequestError.requestCancelled(undefined, 'The side question was cancelled.');
    }
    if (result.status !== 'succeeded') {
      throw acp.RequestError.internalError(
        undefined,
        result.error
          ? `MiniMax Code Runtime failed: ${result.error}`
          : 'MiniMax Code Runtime failed to answer the side question.',
      );
    }
    const answer = simplifyAssistantContentForTerminal(result.outcome.answer ?? '').trim();
    return { answer };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (mcpConfigured) {
      await runtime.clearSessionMcpServers(sideSession.sessionId).catch(() => undefined);
    }
    await runtime.deleteSession(sideSession.sessionId).catch(() => undefined);
    options.unregisterEphemeralSideSession(sideSession.sessionId);
  }
}

export function handleEphemeralSideSessionEvent(
  runtime: TuiAcpRuntime,
  ephemeralSideSessions: ReadonlyMap<string, string>,
  event: TuiRuntimeEvent,
): boolean {
  if (event.type === 'permission.ask') {
    const sideSessionId = event.request.sessionId ?? event.sessionId;
    const sideAgent = sideSessionId ? ephemeralSideSessions.get(sideSessionId) : undefined;
    if (!sideAgent) return false;
    if (event.request.requestId) {
      void runtime
        .replyPermission(event.request.agentName ?? sideAgent, event.request.requestId, 'deny')
        .catch(() => false);
    }
    return true;
  }
  if (event.type === 'questionnaire.ask') {
    const sideSessionId = event.request.requester?.sessionId ?? event.sessionId;
    const sideAgent = sideSessionId ? ephemeralSideSessions.get(sideSessionId) : undefined;
    if (!sideAgent) return false;
    void runtime
      .dismissQuestionnaire(
        event.agentName ?? event.request.requester?.agentName ?? sideAgent,
        event.request.id,
      )
      .catch(() => false);
    return true;
  }
  return Boolean(event.sessionId && ephemeralSideSessions.has(event.sessionId));
}

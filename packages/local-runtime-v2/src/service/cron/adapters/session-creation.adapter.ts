import { normalizeAbsolutePath } from '../../session-system/index.js';
import {
  type CronSessionCreationPort,
  type CronSessionCreationRequest,
  type CronSessionCreationResult,
} from '../contracts.js';

/**
 * Cron 领域创建新会话或校验目标会话所需的会话侧端口。组合层将其绑定到真实的
 * agent runtime 宿主，测试则绑定内存替身。端口留在本层，使智能体归属校验可以
 * 确定性执行。
 */
interface CronAgentDescriptor {
  readonly agentName: string;
  readonly defaultWorkspaceDir?: string;
}

interface CronSessionDescriptor {
  readonly sessionId: string;
  readonly agentName: string;
}

interface CronTargetSessionDescriptor extends CronSessionDescriptor {
  readonly archived: boolean;
  readonly workspaceDir?: string;
}

export interface CronSessionHostPort {
  /** 仅为本次运行新建会话解析规范化写入归属。 */
  resolveAgentWriteTarget(agentName: string): Promise<string>;
  /** 按名称解析智能体；智能体不存在时返回 undefined。 */
  getAgent(agentName: string): Promise<CronAgentDescriptor | undefined>;
  /** 按 id 解析会话；会话不存在时返回 undefined。 */
  getSession(sessionId: string): Promise<CronTargetSessionDescriptor | undefined>;
  /** 为一次运行创建全新会话，并返回具体 id。 */
  createSession(request: CronCreateSessionRequest): Promise<CronSessionDescriptor>;
  /** 仅为空标题的固定会话填入任务名，保留已有名称及并发改名。 */
  renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<void>;
  discardSession(sessionId: string): Promise<void>;
  detachCronSessions?(
    cronId: string,
    targetSessionId?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  /** 智能体未配置默认工作区时，解析后备工作区。 */
  resolveDefaultWorkspaceDir(): string;
}

interface CronCreateSessionRequest {
  readonly agentName: string;
  readonly cronId: string;
  readonly cronName: string;
  readonly runCreatedAtMs: number;
  readonly workspaceDir: string;
  /** A task-selected workspace is a Project, not the runtime's fallback Project. */
  readonly isDefaultWorkspace: boolean;
  readonly model?: string | null;
}

type CronSessionCreationErrorCode =
  | 'CRON_SESSION_INVALID_ARGUMENT'
  | 'CRON_SESSION_AGENT_NOT_FOUND'
  | 'CRON_SESSION_TARGET_NOT_FOUND'
  | 'CRON_SESSION_TARGET_ARCHIVED'
  | 'CRON_SESSION_TARGET_AGENT_MISMATCH'
  | 'CRON_SESSION_TARGET_PROJECT_MISMATCH'
  | 'CRON_SESSION_WORKSPACE_FAILED'
  | 'CRON_SESSION_CREATE_FAILED'
  | 'CRON_SESSION_INVALID_RESULT';

class CronSessionCreationError extends Error {
  override readonly name = 'CronSessionCreationError';

  constructor(
    readonly code: CronSessionCreationErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * 基于宿主实现的 {@link CronSessionCreationPort}。先校验所属智能体；目标会话归属
 * 该智能体时复用，否则为本次运行创建新会话。
 */
export function createHostCronSessionCreation(host: CronSessionHostPort): CronSessionCreationPort {
  const detachCronSessions = host.detachCronSessions;
  return {
    create: (request) => createSession(host, request),
    isTargetArchived: async (sessionId) =>
      (await host.getSession(requireIdentifier(sessionId)))?.archived === true,
    rename: (sessionId, title, signal) =>
      host.renameSession(requireIdentifier(sessionId), requireIdentifier(title), signal),
    discard: (sessionId) => host.discardSession(requireIdentifier(sessionId)),
    ...(detachCronSessions
      ? {
          detach: (cronId: string, targetSessionId?: string, signal?: AbortSignal) =>
            detachCronSessions(
              requireIdentifier(cronId),
              targetSessionId ? requireIdentifier(targetSessionId) : undefined,
              signal,
            ),
        }
      : {}),
  };
}

async function createSession(
  host: CronSessionHostPort,
  request: CronSessionCreationRequest,
): Promise<CronSessionCreationResult> {
  const requestedAgentName = requireIdentifier(request.agentName);
  const cronId = requireIdentifier(request.cronId);
  const cronName = requireIdentifier(request.cronName);
  requireIdentifier(request.runId);
  const runCreatedAtMs = requireUnixMs(request.runCreatedAtMs);

  if (request.sessionTarget.mode === 'sessionId' && request.sessionTarget.sessionId !== undefined) {
    await requireAgent(host, requestedAgentName);
    return resolveTargetSession(
      host,
      requestedAgentName,
      request.sessionTarget.sessionId,
      request.project,
    );
  }

  const agentName = requireIdentifier(await host.resolveAgentWriteTarget(requestedAgentName));
  const agent = await requireAgent(host, agentName);

  const workspaceDir =
    request.project?.trim() || agent.defaultWorkspaceDir || resolveWorkspace(host);
  let created: CronSessionDescriptor;
  try {
    created = await host.createSession({
      agentName,
      cronId,
      cronName,
      runCreatedAtMs,
      workspaceDir,
      isDefaultWorkspace: !request.project?.trim(),
      ...(request.model === undefined ? {} : { model: request.model }),
    });
  } catch {
    throw new CronSessionCreationError(
      'CRON_SESSION_CREATE_FAILED',
      'Cron session creation failed',
    );
  }
  return { sessionId: requireResultSessionId(created, agentName) };
}

async function requireAgent(
  host: CronSessionHostPort,
  agentName: string,
): Promise<CronAgentDescriptor> {
  const agent = await host.getAgent(agentName);
  if (agent) return agent;
  throw new CronSessionCreationError(
    'CRON_SESSION_AGENT_NOT_FOUND',
    'Cron session agent was not found',
  );
}

async function resolveTargetSession(
  host: CronSessionHostPort,
  agentName: string,
  rawSessionId: string,
  project?: string | null,
): Promise<CronSessionCreationResult> {
  const sessionId = requireIdentifier(rawSessionId);
  const session = await host.getSession(sessionId);
  if (!session) {
    throw new CronSessionCreationError(
      'CRON_SESSION_TARGET_NOT_FOUND',
      'Cron target session was not found',
    );
  }
  if (session.agentName !== agentName) {
    const [resolvedSessionAgentName, resolvedDefinitionAgentName] = await Promise.all([
      host.resolveAgentWriteTarget(session.agentName),
      host.resolveAgentWriteTarget(agentName),
    ]);
    if (
      requireIdentifier(resolvedSessionAgentName) !== requireIdentifier(resolvedDefinitionAgentName)
    ) {
      throw new CronSessionCreationError(
        'CRON_SESSION_TARGET_AGENT_MISMATCH',
        'Cron target session belongs to a different agent',
      );
    }
  }
  if (session.archived) {
    throw new CronSessionCreationError(
      'CRON_SESSION_TARGET_ARCHIVED',
      'Cron target session is archived',
    );
  }
  if (project?.trim()) {
    const expectedWorkspace = normalizeAbsolutePath(project);
    if (!expectedWorkspace || expectedWorkspace !== normalizeAbsolutePath(session.workspaceDir)) {
      throw new CronSessionCreationError(
        'CRON_SESSION_TARGET_PROJECT_MISMATCH',
        'Cron target session belongs to a different project',
      );
    }
  }
  return { sessionId };
}

function resolveWorkspace(host: CronSessionHostPort): string {
  try {
    return host.resolveDefaultWorkspaceDir();
  } catch {
    throw new CronSessionCreationError(
      'CRON_SESSION_WORKSPACE_FAILED',
      'Cron session workspace resolution failed',
    );
  }
}

function requireResultSessionId(session: CronSessionDescriptor, agentName: string): string {
  const sessionId = typeof session.sessionId === 'string' ? session.sessionId.trim() : '';
  if (
    sessionId.length === 0 ||
    sessionId !== session.sessionId ||
    session.agentName !== agentName
  ) {
    throw new CronSessionCreationError(
      'CRON_SESSION_INVALID_RESULT',
      'Cron session creation returned an invalid result',
    );
  }
  return sessionId;
}

function requireIdentifier(value: string): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (normalized.length > 0) return normalized;
  throw new CronSessionCreationError(
    'CRON_SESSION_INVALID_ARGUMENT',
    'Cron session creation requires non-empty identifiers',
  );
}

function requireUnixMs(value: number): number {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  throw new CronSessionCreationError(
    'CRON_SESSION_INVALID_ARGUMENT',
    'Cron session creation requires a valid run timestamp',
  );
}

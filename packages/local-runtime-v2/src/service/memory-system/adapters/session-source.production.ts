/**
 * `SessionSystemPort` 的生产实现（§5.3）。
 *
 * 将 `SessionMemorySourceAdapter` 接到 SessionSystem 仓储与 canonical history。
 *
 * 本文件负责 §2.3.1 的候选资格与 §2.4 的历史投影，不写持久状态。
 *
 * 已知成本（对应 §14 的 L-13）：SessionSystem 没有暴露「只读 revision」的轻量接口，
 * `SessionCanonicalHistorySnapshot.revision` 只能靠 `history.read()` 加载完整 History
 * 后得到。因此 `listCaptureCandidates` 先用会话元数据（顶层对话、conversation、可见、
 * 已结束或空闲达标）过滤，只对通过过滤的会话读 History 取 revision，避免每轮把全部
 * 顶层对话的 History 都读一遍。
 */
import type {
  MemoryHistorySnapshotV1,
  SessionCaptureCandidate,
  SessionMemoryContextResult,
} from '../contracts.js';
import type {
  ProjectRepository,
  SessionSystemCanonicalHistoryProvider,
  SessionRecord,
  SessionRepository,
} from '../../session-system/index.js';
import { prepareCaptureHistory, truncateToTokenBudget } from './capture-history.js';
import type { SessionSystemPort } from './session-source.js';

type SessionRecordLike = SessionRecord;

type CanonicalHistoryLike = Awaited<ReturnType<SessionSystemCanonicalHistoryProvider['read']>>;

export interface ProductionSessionSystemPortDeps {
  readonly sessions: Pick<SessionRepository, 'get' | 'listPage'>;
  readonly projects: Pick<ProjectRepository, 'getSessionProjectId' | 'getById'>;
  readonly history: Pick<SessionSystemCanonicalHistoryProvider, 'read'>;
  readonly nowMs: () => number;
  /**
   * A development System Prompt override turned memory off for this Session's
   * next Turn: recall reads as off, exactly like the Session's own recall switch.
   */
  readonly memoryRecallOff?: (session: SessionRecordLike) => Promise<boolean>;
  /** Whether a hidden root conversation belongs to a bundled coordinator that joins global Memory V2 recall/notes. */
  readonly isCoordinatorAgent?: (agentName: string) => Promise<boolean> | boolean;
}

export function createProductionSessionSystemPort(
  deps: ProductionSessionSystemPortDeps,
): SessionSystemPort {
  async function readSnapshot(
    sessionId: string,
    maxInputTokens: number,
  ): Promise<
    | { readonly status: 'found'; readonly snapshot: MemoryHistorySnapshotV1 }
    | { readonly status: 'not-found' | 'invalid' | 'ineligible' }
  > {
    const session = await deps.sessions.get(sessionId);
    if (!session) return { status: 'not-found' };

    let source: CanonicalHistoryLike;
    try {
      source = await deps.history.read(sessionId);
    } catch (error: unknown) {
      return isMissingHistory(error) ? { status: 'not-found' } : { status: 'invalid' };
    }

    const prepared = prepareCaptureHistory(source);
    if (prepared.status !== 'found') return prepared;

    return {
      status: 'found',
      snapshot: {
        sessionId,
        sessionCreatedAtMs: session.createdAtMs,
        sourceRevision: source.revision,
        sourceUpdatedAtMs: session.updatedAtMs,
        events: truncateToTokenBudget(prepared.events, maxInputTokens),
      },
    };
  }

  return {
    async getSessionContext(sessionId: string): Promise<SessionMemoryContextResult> {
      const session = await deps.sessions.get(sessionId);
      if (!session) return { status: 'not-found' };
      const projectId = await deps.projects.getSessionProjectId(sessionId);
      const project = projectId === undefined ? undefined : await deps.projects.getById(projectId);
      const agentName = session.agentName.trim();
      const [memoryPolicy, rootConversation] = await Promise.all([
        effectiveMemoryPolicy(session, deps.memoryRecallOff),
        isUserConversation(session, deps.isCoordinatorAgent),
      ]);
      return {
        status: 'found',
        sessionId,
        // 身份缺失只影响标注，作用域恒为全局(§2.2)。
        canonicalAgentName: agentName.length > 0 ? agentName : undefined,
        projectName: projectDisplayName(project),
        workspaceDir: session.workspaceDir || undefined,
        createdAtMs: session.createdAtMs,
        updatedAtMs: session.updatedAtMs,
        rootConversation,
        ...(memoryPolicy ? { memoryPolicy } : {}),
      };
    },

    getSessionHistory(input) {
      return readSnapshot(input.sessionId, input.maxInputTokens);
    },

    async getCurrentRevision(sessionId: string): Promise<string | 'not-found'> {
      try {
        const source = await deps.history.read(sessionId);
        return source.revision;
      } catch {
        return 'not-found';
      }
    },

    async listCaptureCandidates(input) {
      const page = await deps.sessions.listPage({
        order: 'oldest-updated',
        parentSessionId: null,
        archived: false,
        includeHidden: false,
        includeSessionKinds: ['conversation'],
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });

      const now = deps.nowMs();
      const excluded = new Set(input.excludeSessionIds);
      const maxAgeMs = input.maxAgeDays * 86_400_000;
      const eligible = page.sessions.filter(
        (session) =>
          isCaptureSource(session) &&
          // 候选必须早于触发 Turn 的开始时刻，且不是触发会话自身(§2.3)。
          session.createdAtMs < input.createdBeforeMs &&
          !excluded.has(session.sessionId) &&
          // 年龄窗：updatedAtMs 超窗的会话退出候选资格(§2.3)。
          now - session.updatedAtMs <= maxAgeMs &&
          // idle/error 等状态只表示两轮之间，用户随时可能继续；一律按距最后更新的时长判定(§5.10)。
          now - session.updatedAtMs >= input.idleForMs,
      );

      const candidates: SessionCaptureCandidate[] = [];
      for (const session of eligible) {
        // 只对通过元数据过滤的会话付出一次 History 读取,换取 sourceRevision。
        let source: CanonicalHistoryLike;
        try {
          source = await deps.history.read(session.sessionId);
        } catch {
          continue;
        }
        if (prepareCaptureHistory(source).status === 'ineligible') continue;
        candidates.push({
          sessionId: session.sessionId,
          createdAtMs: session.createdAtMs,
          updatedAtMs: session.updatedAtMs,
          sourceRevision: source.revision,
        });
      }

      return {
        candidates,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    },
  };
}

/**
 * 会话自身的记忆策略；开发版 System Prompt 覆盖关闭记忆时把召回视为关闭（写入不变）。
 * 读覆盖失败时沿用会话原值，不影响 Turn。
 */
async function effectiveMemoryPolicy(
  session: SessionRecordLike,
  memoryRecallOff: ProductionSessionSystemPortDeps['memoryRecallOff'],
): Promise<SessionRecordLike['memoryPolicy']> {
  let off = false;
  try {
    off = (await memoryRecallOff?.(session)) === true;
  } catch {
    off = false;
  }
  if (!off) return session.memoryPolicy;
  return {
    recallLocked: false,
    ...session.memoryPolicy,
    writeEnabled: session.memoryPolicy?.writeEnabled !== false,
    recallEnabled: false,
  };
}

/**
 * §2.3.1 用户对话身份，供唤醒、召回与笔记使用。
 *
 * 未提升的 SideChat 以 hidden 存储，它仍是用户直接对话的会话；排除它会让 SideChat 缺少记忆工具，
 * 而它从主会话复制来的历史里留有这些工具的调用。
 */
async function isUserConversation(
  session: SessionRecordLike,
  isCoordinatorAgent: ProductionSessionSystemPortDeps['isCoordinatorAgent'],
): Promise<boolean> {
  if (
    (session.sessionType !== 'branch' && session.sessionType !== 'root') ||
    Boolean(session.parentSessionId) ||
    session.sessionKind !== 'conversation' ||
    session.archived ||
    Boolean(session.originCronId)
  ) {
    return false;
  }
  if (session.visibility !== 'hidden' || session.sideChatOrigin !== undefined) {
    return true;
  }
  try {
    return (await isCoordinatorAgent?.(session.agentName)) === true;
  } catch {
    return false;
  }
}

/**
 * §2.3.1 抽取候选：未提升的 SideChat 与隐藏会话（含协调者主对话和无项目任务）不作为自动记忆来源；
 * 提升为可见后按普通顶层对话处理。
 */
function isCaptureSource(session: SessionRecordLike): boolean {
  return (
    session.visibility !== 'hidden' &&
    (session.sessionType === 'branch' || session.sessionType === 'root') &&
    !session.parentSessionId &&
    session.sessionKind === 'conversation' &&
    !session.archived &&
    !session.originCronId
  );
}

/** 项目标注名：workspace 项目取目录 basename；default 项目不标注（§2.2）。 */
function projectDisplayName(
  project: { readonly projectKind: string; readonly workspaceDir: string | null } | undefined,
): string | undefined {
  if (!project || project.projectKind !== 'workspace' || !project.workspaceDir) return undefined;
  const normalized = project.workspaceDir.replace(/[\\/]+$/u, '');
  const base = normalized.split(/[\\/]/u).pop();
  return base && base.length > 0 ? base : undefined;
}

function isMissingHistory(error: unknown): boolean {
  return error instanceof Error && /session not found|history.*not found/iu.test(error.message);
}

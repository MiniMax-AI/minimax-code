import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { ResolvedAgentCapabilities } from '@mavis/config';
import { getRuntimeRegion } from '@mavis/config';
import {
  DAILY_RECENT_CAP_CHARS,
  MEMORY_SUMMARY_INJECTION_CAP_CHARS,
  MEMORY_TAIL_INJECTION_CAP_CHARS,
  MEMORY_CONTEXT_CAP_CHARS,
  createMemoryContextBudget,
} from '@mavis/shared';
import {
  AgentFrameworkType,
  AgentRole,
  Role,
  SessionType,
  buildAgentMemoryUpdateBlock,
  buildDailyMemoryUpdateBlock,
  buildMemorySummaryUpdateBlock,
  buildMemoryTopicsBlock,
  buildUserMemoryUpdateBlock,
  type MessageRequest,
  type SessionInfo,
  type SystemReminderInput,
} from '@mavis/system-reminder';
import type { GetAgentReq, GetAgentResp } from '@mavis/protocol/local';

import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import { isLocalDirectTaskPurpose, detectProjectInstructions } from '../../session-system/index.js';
import type { LocalMemoryFacade } from './local-memory-facade.js';
import {
  loadCliSunsetCandidates,
  type CliSunsetNoticeEvaluator,
} from '../policies/cli-sunset-notice.js';
import { resolveLocalRuntimeLocale } from '../../../infra/config/locale.js';
import { formatLocalDate } from './local-memory-store-utils.js';
import {
  agentDetailToIdentity,
  isBuiltinAgentDetail,
  isPersonaMissing,
  toCreationSource,
} from './local-data-agent-profile.js';

type MemorySnapshot = Awaited<ReturnType<LocalMemoryFacade['collectReminderMemory']>>;
type MemoryBaseline = {
  canonicalAgentName: string;
  main?: string;
  summary?: string;
  user?: string;
  daily?: string;
};
type AgentFactsDetail = NonNullable<GetAgentResp['agent']>;
/** Memory access flags and reads resolved once per reminder Turn. */
type ReminderMemoryState = {
  memoryRecallEnabled: boolean;
  memoryWriteEnabled: boolean;
  userMemoryEnabled: boolean;
  canonicalSnapshot: MemorySnapshot | undefined;
  userMemory: string | undefined;
  currentDaily: string | undefined;
};
type ReminderMemoryAccess = Pick<
  ReminderMemoryState,
  'memoryRecallEnabled' | 'memoryWriteEnabled' | 'userMemoryEnabled'
>;

/** Read-only Agent facts port. V2 supplies this directly from AgentService. */
export type LocalAgentFactsReader = {
  getAgent(request: GetAgentReq): Promise<GetAgentResp>;
};

export type LocalReminderSessionInfo = SessionInfo & {
  environmentInSystemPrompt?: boolean;
  /** See `AgentEnv.sessionIdInContext`. */
  sessionIdInContext?: boolean;
  parentSessionId?: string | null;
  rootSessionId?: string;
  isDefaultWorkspace?: boolean;
  builtinCapabilities?: ResolvedAgentCapabilities;
  /** Frozen execution target and trusted family read-through for Memory only. */
  memoryExecutionTarget?: string;
  memoryRecallEnabled?: boolean;
  memoryWriteEnabled?: boolean;
  /** 本轮 system prompt 中已注入的记忆块字符数。 */
  memoryContextCharsUsed?: number;
  taskResultDelivery?: 'runtime-managed';
};
export type LocalReminderMessageRequest = MessageRequest;
export type LocalReminderInput = SystemReminderInput;

export class LocalDataCollector {
  private readonly baselines = new Map<string, MemoryBaseline>();

  constructor(
    private readonly memory: LocalMemoryFacade,
    private readonly input: {
      dataDir: () => string;
      memoryEnabled: () => boolean;
      memoryRecallEnabled?: (agentName: string) => boolean;
      /** Whether this host may read the user-scoped `user.md` memory file. */
      userMemoryEnabled?: () => boolean;
      /**
       * Whether this host can actually schedule Cron work. Absent means
       * "assume available" so existing hosts/tests keep their behavior.
       */
      cronEnabled?: () => boolean;
      proactiveMemoryEnabled?: () => boolean;
      /** v2 写入互斥（§15.16）：false 时压制写向提示，读取注入不受影响。缺省视为 true。 */
      memoryAutoWriteEnabled?: () => boolean;
      formatDate: () => string;
      emitBusEvent?: (type: string, payload: Record<string, unknown>) => void;
      nowMs?: () => number;
      cliSunsetNotice?: CliSunsetNoticeEvaluator;
      agentFacts?: () => LocalAgentFactsReader | undefined;
      userConfiguredName?: () => string | undefined;
    },
  ) {}

  async collect(
    session: LocalReminderSessionInfo,
    msg: LocalReminderMessageRequest,
    turnCount: number,
  ): Promise<LocalReminderInput> {
    const agentName = session.agentName?.trim();
    const memoryGloballyEnabled = this.input.memoryEnabled();
    const userMemoryEnabled = this.input.userMemoryEnabled?.() !== false;
    const reader = agentName ? this.input.agentFacts?.() : undefined;
    const factsAgentName = agentName;
    const detail =
      reader && factsAgentName ? await readAgentFactsDetail(reader, factsAgentName) : undefined;
    const agentMemoryEnabled = isAgentMemoryEnabled(memoryGloballyEnabled, agentName, detail);
    const memory = await this.collectMemoryState(session, msg, agentName, {
      ...this.resolveMemoryAccess(session, agentName, agentMemoryEnabled),
      userMemoryEnabled,
    });
    const baseline = this.rotateBaseline(session, agentName, memory);
    const identity = detail ? agentDetailToIdentity(detail) : null;
    const persona = await this.readPersona(session, detail, factsAgentName, identity);
    const memoryUpdates = buildMemoryUpdates(
      memory,
      baseline,
      turnCount,
      session.memoryContextCharsUsed,
    );
    const dataDir = this.input.dataDir();
    const workspaceDir = session.workspaceDir ?? process.cwd();
    const agentRole = resolveReminderAgentRole(session, detail);
    const { canonicalSnapshot } = memory;
    return {
      env: this.buildReminderEnv(session, identity, {
        agentName,
        agentRole,
        dataDir,
        workspaceDir,
      }),
      turnCount,
      teamModeOff: true,
      ...this.reminderFeatureFlags(session, memory.memoryWriteEnabled),
      ...agentProfileFields(identity, persona),
      workspaceDir,
      isGitWorkspace: isGitCheckout(workspaceDir),
      isInsideWorktree: isInsideWorktree(workspaceDir),
      creationSource: toCreationSource(detail?.creationSource),
      ...memoryUpdates,
      ...memorySkillReminderFields(memory),
      ...(memory.memoryRecallEnabled && canonicalSnapshot && turnCount <= 1
        ? await this.collectCliSunsetNotice(canonicalSnapshot)
        : {}),
    };
  }

  private resolveMemoryAccess(
    session: LocalReminderSessionInfo,
    agentName: string,
    agentMemoryEnabled: boolean,
  ): Pick<ReminderMemoryState, 'memoryRecallEnabled' | 'memoryWriteEnabled'> {
    const memoryRecallEnabled =
      agentMemoryEnabled &&
      session.memoryRecallEnabled !== false &&
      this.input.memoryRecallEnabled?.(session.memoryExecutionTarget?.trim() || agentName || '') !==
        false;
    const memoryWriteEnabled =
      agentMemoryEnabled &&
      session.memoryWriteEnabled !== false &&
      this.input.memoryAutoWriteEnabled?.() !== false;
    return { memoryRecallEnabled, memoryWriteEnabled };
  }

  private async collectMemoryState(
    session: LocalReminderSessionInfo,
    msg: LocalReminderMessageRequest,
    agentName: string,
    access: ReminderMemoryAccess,
  ): Promise<ReminderMemoryState> {
    const memoryAccessible = access.memoryRecallEnabled || access.memoryWriteEnabled;
    if (memoryAccessible && !agentName) {
      // No agent directory name → nothing to address agent-scoped memory against.
      // Silent "no memory" would make "why was no memory injected this turn" only
      // inferable by absence, so surface it as an event.
      this.input.emitBusEvent?.('memory.provider_agent_resolve_failed', {
        sessionId: session.sessionId,
        turnId: msg.turnId,
        agentName: session.agentName,
        error: 'session has no agentName',
      });
    }
    // SystemReminder tracks only the canonical writable Memory target. Retired
    // aliases are injected as explicitly read-only durable context by the
    // static system-prompt builder; they are not a second dynamic delta source.
    const canonicalSnapshot =
      memoryAccessible && agentName
        ? await this.collectCanonicalMemory(session, msg, agentName)
        : undefined;
    const userMemory = access.userMemoryEnabled
      ? await this.readUserMemory(session, msg)
      : undefined;
    const currentDaily = canonicalSnapshot
      ? await this.readCanonicalDaily(session, msg)
      : undefined;
    return { ...access, canonicalSnapshot, userMemory, currentDaily };
  }

  /** Returns the previous same-target baseline, then records this Turn's reads as the next one. */
  private rotateBaseline(
    session: LocalReminderSessionInfo,
    agentName: string,
    memory: ReminderMemoryState,
  ): MemoryBaseline | undefined {
    const canonicalAgentName =
      session.memoryExecutionTarget?.trim() || agentName || session.agentName;
    const previous = this.baselines.get(session.sessionId);
    const baseline = previous?.canonicalAgentName === canonicalAgentName ? previous : undefined;
    const next = nextMemoryBaseline(canonicalAgentName, memory);
    if (next) this.baselines.set(session.sessionId, next);
    return baseline;
  }

  private async readPersona(
    session: LocalReminderSessionInfo,
    detail: AgentFactsDetail | undefined,
    agentName: string,
    identity: ReturnType<typeof agentDetailToIdentity>,
  ): Promise<Awaited<ReturnType<typeof isPersonaMissing>> | undefined> {
    const personaEnabled = session.builtinCapabilities?.persona.enabled !== false;
    if (!personaEnabled || !detail || !agentName) return undefined;
    return isPersonaMissing({
      agentConfigDir: detail.agentConfigDir ?? join(this.input.dataDir(), 'agents', agentName),
      identityDisplayName: identity?.display_name,
      builtin: isBuiltinAgentDetail(detail),
      builtinPersona: detail.persona,
    });
  }

  private buildReminderEnv(
    session: LocalReminderSessionInfo,
    identity: ReturnType<typeof agentDetailToIdentity>,
    facts: { agentName: string; agentRole: string; dataDir: string; workspaceDir: string },
  ): NonNullable<LocalReminderInput['env']> {
    const { agentName, agentRole, dataDir, workspaceDir } = facts;
    const sessionType = session.sessionType === SessionType.Root ? 1 : 0;
    const userConfiguredName = this.input.userConfiguredName?.()?.trim();
    return {
      environmentInSystemPrompt: session.environmentInSystemPrompt,
      workspaceDir,
      isDefaultWorkspace: session.isDefaultWorkspace ?? true,
      agentConfigDir: `${dataDir}/agents/${agentName}`,
      agentName,
      agentRole,
      sessionId: session.sessionId,
      ...(session.sessionIdInContext ? { sessionIdInContext: true } : {}),
      sessionType,
      parentSessionId: session.parentSessionId ?? undefined,
      taskResultDelivery: session.taskResultDelivery,
      rootSessionId: session.rootSessionId,
      platform: process.platform,
      scene: 'local',
      date: this.input.formatDate(),
      dataDir,
      scratchpadPath: session.scratchpadPath,
      systemLocale: resolveLocalRuntimeLocale(),
      region: getRuntimeRegion(),
      projectInstructions: detectProjectInstructions(workspaceDir),
      ...(identity?.display_name ? { displayName: identity.display_name } : {}),
      ...(userConfiguredName ? { userConfiguredName } : {}),
    };
  }

  private reminderFeatureFlags(
    session: LocalReminderSessionInfo,
    memoryWriteEnabled: boolean,
  ): Pick<LocalReminderInput, 'proactiveMemoryEnabled' | 'mavisEnabled' | 'cronEnabled'> {
    return {
      ...(memoryWriteEnabled && this.input.proactiveMemoryEnabled?.() === true
        ? { proactiveMemoryEnabled: true }
        : {}),
      mavisEnabled: session.builtinCapabilities?.features.mavis !== false,
      ...(this.input.cronEnabled ? { cronEnabled: this.input.cronEnabled() } : {}),
    };
  }

  private async collectCanonicalMemory(
    session: LocalReminderSessionInfo,
    msg: LocalReminderMessageRequest,
    agentName: string,
  ): Promise<MemorySnapshot | undefined> {
    try {
      return await this.memory.collectReminderMemory(agentName);
    } catch (err) {
      this.input.emitBusEvent?.('memory.provider_collect_failed', {
        sessionId: session.sessionId,
        turnId: msg.turnId,
        agentName,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private async readUserMemory(
    session: LocalReminderSessionInfo,
    msg: LocalReminderMessageRequest,
  ): Promise<string | undefined> {
    try {
      return (await this.memory.getUserMemory()).content;
    } catch (err) {
      this.input.emitBusEvent?.('memory.provider_user_collect_failed', {
        sessionId: session.sessionId,
        turnId: msg.turnId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private async readCanonicalDaily(
    session: LocalReminderSessionInfo,
    msg: LocalReminderMessageRequest,
  ): Promise<string> {
    const agentName = session.memoryExecutionTarget?.trim() || session.agentName?.trim();
    if (!agentName) return '';
    try {
      const date = formatLocalDate(this.input.nowMs?.() ?? Date.now());
      return (await this.memory.getDaily(agentName, date)).content;
    } catch (err) {
      this.input.emitBusEvent?.('memory.provider_daily_collect_failed', {
        sessionId: session.sessionId,
        turnId: msg.turnId,
        agentName,
        error: err instanceof Error ? err.message : String(err),
      });
      return '';
    }
  }

  private async collectCliSunsetNotice(
    memory: Awaited<ReturnType<LocalMemoryFacade['collectReminderMemory']>>,
  ): Promise<Pick<LocalReminderInput, 'cliSunsetMemoryNotice'>> {
    const notice = await this.input.cliSunsetNotice?.evaluate(
      this.input.nowMs?.() ?? Date.now(),
      () =>
        loadCliSunsetCandidates({
          mainPath: memory.mainPath,
          mainContent: memory.main,
          userPath: memory.userPath,
          userContent: memory.user,
          topicPaths: memory.topics.map((topic) => topic.path),
        }),
    );
    return notice ? { cliSunsetMemoryNotice: notice } : {};
  }

  onSessionRemoved(sessionId: string): void {
    this.baselines.delete(sessionId);
  }

  toSessionInfo(
    session: LocalSessionRecord,
    builtinCapabilities?: ResolvedAgentCapabilities,
    memory?: {
      executionTarget?: string;
      recallEnabled?: boolean;
      writeEnabled?: boolean;
    },
  ): LocalReminderSessionInfo {
    const isRoot = session.sessionType === 'root';
    const runtimeAgentName = memory?.executionTarget?.trim() || session.agentName;
    return {
      sessionId: session.sessionId,
      // SystemReminder facts/persona/config are execution-scoped. The
      // persisted session owner remains available to lifecycle/event callers
      // through the original LocalSessionRecord and is never rewritten here.
      agentName: runtimeAgentName,
      agentRole: isPrimaryAgent(runtimeAgentName) ? AgentRole.Orchestrator : AgentRole.Worker,
      sessionType: isRoot ? SessionType.Root : SessionType.Branch,
      frameworkType:
        session.runtime === 'pi-agent' ? AgentFrameworkType.PiAgent : AgentFrameworkType.OpenCode,
      workspaceDir: session.workspaceDir,
      isDefaultWorkspace: session.isDefaultWorkspace,
      parentSessionId: session.parentSessionId,
      ...(session.sessionType === 'branch' &&
      !!session.parentSessionId &&
      isLocalDirectTaskPurpose(session.purpose)
        ? { taskResultDelivery: 'runtime-managed' as const }
        : {}),
      scratchpadPath: session.scratchpadPath,
      createdAt: session.createdAtMs,
      updatedAt: session.updatedAtMs,
      ...(builtinCapabilities ? { builtinCapabilities } : {}),
      ...sessionMemoryFields(memory),
    };
  }

  toMessage(
    content: string,
    turnId: string,
    model?: MessageRequest['model'],
  ): LocalReminderMessageRequest {
    return { content, fromRole: Role.User, turnId, ...(model ? { model } : {}) };
  }
}

/** A missing Agent degrades to "no facts"; any other read failure still fails the reminder. */
async function readAgentFactsDetail(
  reader: LocalAgentFactsReader,
  agentName: string,
): Promise<GetAgentResp['agent'] | undefined> {
  // Start the read outside `try`: only a rejected read is classified, so a
  // synchronous throw from `getAgent` still escapes unchanged.
  const response = reader.getAgent({ name: agentName, include: 'identity,persona' });
  try {
    return (await response).agent;
  } catch (error) {
    const candidate = Object(error) as { status?: unknown; code?: unknown };
    if (candidate.status === 404 || candidate.code === 'AGENT_NOT_FOUND') {
      return undefined;
    }
    throw error;
  }
}

function isAgentMemoryEnabled(
  memoryGloballyEnabled: boolean,
  agentName: string,
  detail: AgentFactsDetail | undefined,
): boolean {
  return (
    memoryGloballyEnabled &&
    isPrimaryAgent(agentName ?? '') &&
    detail !== undefined &&
    isTrustedPrimaryAgentDetail(detail)
  );
}

function nextMemoryBaseline(
  canonicalAgentName: string,
  memory: ReminderMemoryState,
): MemoryBaseline | undefined {
  const { memoryRecallEnabled, canonicalSnapshot, userMemory, currentDaily } = memory;
  if (!((memoryRecallEnabled && canonicalSnapshot) || userMemory !== undefined)) return undefined;
  return {
    canonicalAgentName,
    ...(memoryRecallEnabled && canonicalSnapshot
      ? {
          main: canonicalSnapshot.main,
          summary: canonicalSnapshot.summary,
        }
      : {}),
    ...(userMemory !== undefined ? { user: userMemory } : {}),
    ...(memoryRecallEnabled && canonicalSnapshot ? { daily: currentDaily } : {}),
  };
}

function diffAgainstBaseline(memory: ReminderMemoryState, baseline: MemoryBaseline | undefined) {
  const { canonicalSnapshot, userMemory, currentDaily } = memory;
  const deltas =
    baseline && canonicalSnapshot ? diffMemory(baseline, canonicalSnapshot, currentDaily) : {};
  const userDelta =
    baseline && userMemory !== undefined && userMemory !== baseline.user
      ? userMemory.trim()
      : undefined;
  return { deltas, userDelta };
}

function buildMemoryUpdates(
  memory: ReminderMemoryState,
  baseline: MemoryBaseline | undefined,
  turnCount: number,
  memoryContextCharsUsed: number | undefined,
): MemoryUpdates {
  const { memoryRecallEnabled, userMemoryEnabled, canonicalSnapshot } = memory;
  const { deltas, userDelta } = diffAgainstBaseline(memory, baseline);
  return limitMemoryUpdates(
    {
      ...(memoryRecallEnabled ? deltas : {}),
      ...(memoryRecallEnabled && canonicalSnapshot?.summary.trim()
        ? { memorySummaryUpdate: canonicalSnapshot.summary.trim() }
        : {}),
      ...(userMemoryEnabled && userDelta ? { userMemoryUpdate: userDelta } : {}),
      ...(memoryRecallEnabled && turnCount <= 1 && canonicalSnapshot?.topics.length
        ? { memoryTopics: canonicalSnapshot.topics }
        : {}),
    },
    MEMORY_CONTEXT_CAP_CHARS - (memoryContextCharsUsed ?? 0),
  );
}

function resolveReminderAgentRole(
  session: LocalReminderSessionInfo,
  detail: AgentFactsDetail | undefined,
): 'orchestrator' | 'worker' {
  if (detail) return detail.agentRole === 'orchestrator' ? 'orchestrator' : 'worker';
  return session.agentRole === AgentRole.Orchestrator ? 'orchestrator' : 'worker';
}

function agentProfileFields(
  identity: ReturnType<typeof agentDetailToIdentity>,
  persona: Awaited<ReturnType<typeof isPersonaMissing>> | undefined,
): Pick<LocalReminderInput, 'identity' | 'personaMissing' | 'personaPath'> {
  return {
    ...(identity ? { identity } : {}),
    ...(persona ? { personaMissing: persona.missing, personaPath: persona.personaPath } : {}),
  };
}

function memorySkillReminderFields(
  memory: ReminderMemoryState,
): Pick<LocalReminderInput, 'memorySkillReminder'> {
  const { memoryWriteEnabled, canonicalSnapshot } = memory;
  return memoryWriteEnabled && canonicalSnapshot?.main.trim()
    ? {
        memorySkillReminder: {
          path: canonicalSnapshot.mainPath,
          lines: canonicalSnapshot.mainLines,
          sizeBytes: canonicalSnapshot.mainSizeBytes,
        },
      }
    : {};
}

function sessionMemoryFields(
  memory: { executionTarget?: string; recallEnabled?: boolean; writeEnabled?: boolean } | undefined,
): Pick<
  LocalReminderSessionInfo,
  'memoryExecutionTarget' | 'memoryRecallEnabled' | 'memoryWriteEnabled'
> {
  return {
    ...(memory?.executionTarget ? { memoryExecutionTarget: memory.executionTarget } : {}),
    ...(memory?.recallEnabled !== undefined ? { memoryRecallEnabled: memory.recallEnabled } : {}),
    ...(memory?.writeEnabled !== undefined ? { memoryWriteEnabled: memory.writeEnabled } : {}),
  };
}

function diffMemory(
  prev: { main?: string; summary?: string; daily?: string },
  current: { main?: string; summary?: string },
  daily: string | undefined,
): Partial<Pick<LocalReminderInput, 'agentMemoryUpdate' | 'dailyMemoryUpdate'>> {
  return {
    ...(current.main && current.main !== prev.main
      ? { agentMemoryUpdate: suffix(prev.main, current.main) }
      : {}),
    ...(daily !== undefined && daily.trim() && daily !== prev.daily
      ? { dailyMemoryUpdate: daily.trim() }
      : {}),
  };
}

type MemoryUpdates = Pick<
  LocalReminderInput,
  | 'agentMemoryUpdate'
  | 'userMemoryUpdate'
  | 'memorySummaryUpdate'
  | 'dailyMemoryUpdate'
  | 'memoryTopics'
>;

/** 先完成全文差分，再消费静态记忆留下的预算；保留完整基线。 */
function limitMemoryUpdates(input: MemoryUpdates, maxChars: number): MemoryUpdates {
  const budget = createMemoryContextBudget(maxChars);
  const agentMemoryUpdate = budget.take(
    input.agentMemoryUpdate ?? '',
    buildAgentMemoryUpdateBlock,
    'tail',
    MEMORY_TAIL_INJECTION_CAP_CHARS,
  );
  const userMemoryUpdate = budget.take(
    input.userMemoryUpdate ?? '',
    buildUserMemoryUpdateBlock,
    'tail',
    MEMORY_TAIL_INJECTION_CAP_CHARS,
  );
  const memorySummaryUpdate = budget.take(
    input.memorySummaryUpdate ?? '',
    buildMemorySummaryUpdateBlock,
    'head',
    MEMORY_SUMMARY_INJECTION_CAP_CHARS,
  );
  const dailyMemoryUpdate = budget.take(
    input.dailyMemoryUpdate ?? '',
    buildDailyMemoryUpdateBlock,
    'tail',
    DAILY_RECENT_CAP_CHARS,
  );
  const memoryTopics =
    input.memoryTopics && budget.include(buildMemoryTopicsBlock(input.memoryTopics))
      ? input.memoryTopics
      : undefined;
  return {
    agentMemoryUpdate,
    userMemoryUpdate,
    memorySummaryUpdate,
    dailyMemoryUpdate,
    memoryTopics,
  };
}

function suffix(prev: string | undefined, current: string): string {
  if (prev && current.startsWith(prev)) return current.slice(prev.length).trim();
  return current.trim();
}

function isPrimaryAgent(agentName: string): boolean {
  return agentName === 'mavis' || agentName === 'main';
}

function isTrustedPrimaryAgentDetail(
  detail: NonNullable<Awaited<ReturnType<LocalAgentFactsReader['getAgent']>>['agent']>,
): boolean {
  return isBuiltinAgentDetail(detail) && isPrimaryAgent(detail.name?.trim() ?? '');
}

function isGitCheckout(workspaceDir: string): boolean {
  return existsSync(join(workspaceDir, '.git'));
}

function isInsideWorktree(workspaceDir: string): boolean {
  return existsSync(join(workspaceDir, '.git')) && !existsSync(join(workspaceDir, '.git', 'HEAD'));
}

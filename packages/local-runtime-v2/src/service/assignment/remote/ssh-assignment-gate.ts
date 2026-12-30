import type { AgentExtension } from '@mavis/agent-runtime';
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';

import {
  ASSIGNMENT_EXECUTOR_FEATURE,
  type PeerRuntimeInfo,
  type PeerRuntimeRegistry,
} from '../../peer-runtime/index.js';
import {
  isRemoteAssignment,
  type AssignmentTaskRepository,
  type SessionRecord,
} from '../../session-system/index.js';
import type { RemoteTaskFacts } from './remote-task-facts.js';

export interface SshSidebarProjectView {
  readonly runtime_id: string;
  readonly device_id: string;
  readonly name: string;
  readonly display_label: string;
  readonly host: string;
  readonly host_display_name?: string;
  readonly workspace_dir: string;
  readonly connection_state: string;
  readonly dispatchable: boolean;
  readonly reason?: 'offline' | 'outdated' | 'identity_changed';
}

export interface SshAssignmentGateOptions {
  readonly sessions: { get(sessionId: string): Promise<SessionRecord | undefined> };
  readonly tasks: Pick<AssignmentTaskRepository, 'list'>;
  readonly peerRegistry?: PeerRuntimeRegistry;
  readonly remoteFacts?: Pick<RemoteTaskFacts, 'isIdentityChanged'>;
}

/**
 * Dynamic reminder appended to Bunny turns ONLY when `sshAssignmentEnabled` is true (plan §4.6).
 * Production Bunny prompt assets (`assets/agents/bunny/*.md`) are never modified.
 */
const SSH_ASSIGNMENT_REMINDER_LINES: readonly string[] = [
  '当前环境存在已登记的 SSH 开发机项目，跨机派单遵循以下约定：',
  '- 优先将任务派到数据所在的机器。目标开发机上已有的文件和目录请在 attachments 中保留 SSH 项目来源。可自动上传本机普通文件和截图，不支持自动上传本机目录。',
  '- 核对远端开发机任务的交付物时，使用只读工具 task_file_read（每次最多 256 KiB 分段读取）和 task_file_search，或派发同开发机的 review_of 核对任务直接运行测试；如需修改远端文件，派发或续派该开发机上的任务去改。',
  '- 内置聊天浏览器（browser-use）和本机桌面 Computer Use 运行在本机窗口/屏幕上，只能派给本机任务；远端任务若需官方插件而开发机未安装，可在 search_plugins / request_plugin 中传入 target_runtime_id 指定安装到该开发机。',
];

function renderBunnySshReminder(): string {
  return `<system-reminder>\n${SSH_ASSIGNMENT_REMINDER_LINES.join('\n')}\n</system-reminder>`;
}

/**
 * Evaluates `sshAssignmentEnabled(session)` (plan §4.6):
 * 1. Caller is a Bunny session (or optionally a subagent under a Bunny session);
 * 2. Host provides `peerRuntimeHost` (i.e. `peerRegistry` is composed);
 * 3. At least one SSH project is registered OR at least one open remote task exists.
 */
export class SshAssignmentGate {
  constructor(private readonly options: SshAssignmentGateOptions) {}

  async isEnabled(
    sessionId: string | undefined,
    opts?: { readonly includeSubagents?: boolean },
  ): Promise<boolean> {
    if (!sessionId || !this.options.peerRegistry) return false;
    const isBunnyCaller = await this.isBunnySession(sessionId, opts?.includeSubagents === true);
    if (!isBunnyCaller) return false;
    return this.hasSshContext();
  }

  async hasSshContext(): Promise<boolean> {
    if (!this.options.peerRegistry) return false;
    try {
      const runtimes = await this.options.peerRegistry.list();
      if (runtimes.length > 0) return true;
    } catch {
      // Fall through to open remote task check.
    }
    const openTasks = await this.options.tasks.list({ archived: false });
    return openTasks.some(
      ({ assignment }) => !assignment.completion && isRemoteAssignment(assignment),
    );
  }

  /** Lists SSH projects formatted for Bunny's `project_list` output (plan §4.6). */
  async listSshProjectsForCaller(
    sessionId: string | undefined,
  ): Promise<readonly SshSidebarProjectView[] | undefined> {
    if (!(await this.isEnabled(sessionId))) return undefined;
    const runtimes = await this.options.peerRegistry!.list();
    if (runtimes.length === 0) return undefined;
    const identityChangedRuntimes = await this.findIdentityChangedRuntimes();
    return runtimes.map((rt) => toSshSidebarProjectView(rt, identityChangedRuntimes));
  }

  private async isBunnySession(sessionId: string, includeSubagents: boolean): Promise<boolean> {
    let current = await this.options.sessions.get(sessionId);
    if (!current || current.archived) return false;
    if (isBunnyAgentName(current.agentName)) return true;
    if (!includeSubagents) return false;
    for (let depth = 0; depth < 6 && current?.parentSessionId; depth += 1) {
      current = await this.options.sessions.get(current.parentSessionId);
      if (current && !current.archived && isBunnyAgentName(current.agentName)) return true;
    }
    return false;
  }

  private async findIdentityChangedRuntimes(): Promise<ReadonlySet<string>> {
    const changed = new Set<string>();
    if (!this.options.remoteFacts) return changed;
    const tasks = await this.options.tasks.list({ archived: false });
    for (const { sessionId, assignment } of tasks) {
      if (
        !assignment.completion &&
        assignment.executorRuntimeId &&
        this.options.remoteFacts.isIdentityChanged(sessionId)
      ) {
        changed.add(assignment.executorRuntimeId);
      }
    }
    return changed;
  }
}

function toSshSidebarProjectView(
  runtime: PeerRuntimeInfo,
  identityChangedRuntimes: ReadonlySet<string> = new Set(),
): SshSidebarProjectView {
  const hostLabel = runtime.hostDisplayName ?? runtime.host;
  const base = {
    runtime_id: runtime.runtimeId,
    device_id: runtime.runtimeId,
    name: runtime.name,
    display_label: `${runtime.name} · ${hostLabel}`,
    host: runtime.host,
    ...(runtime.hostDisplayName ? { host_display_name: runtime.hostDisplayName } : {}),
    workspace_dir: runtime.workspaceDir,
  };
  if (identityChangedRuntimes.has(runtime.runtimeId)) {
    return {
      ...base,
      connection_state: 'identity_changed',
      dispatchable: false,
      reason: 'identity_changed',
    };
  }
  if (!runtime.connected) {
    return {
      ...base,
      connection_state: runtime.state ?? 'disconnected',
      dispatchable: false,
      reason: 'offline',
    };
  }
  if (!runtime.features.includes(ASSIGNMENT_EXECUTOR_FEATURE)) {
    return {
      ...base,
      connection_state: 'outdated',
      dispatchable: false,
      reason: 'outdated',
    };
  }
  return {
    ...base,
    connection_state: 'connected',
    dispatchable: true,
  };
}

/**
 * Registers Bunny's dynamic SSH guidance reminder provider. Returns null whenever
 * `sshAssignmentEnabled(session)` is false so users without SSH projects see zero prompt delta.
 */
export function createBunnySshReminderExtension(
  gate: Pick<SshAssignmentGate, 'isEnabled'>,
): AgentExtension {
  return {
    id: 'local-bunny-ssh-guidance',
    init(pi) {
      pi.registerReminderProvider({
        name: 'bunny-ssh-guidance',
        async compute(context) {
          if (!(await gate.isEnabled(context.sessionId))) return null;
          return {
            requestOnly: true,
            content: renderBunnySshReminder(),
          };
        },
      });
    },
  };
}

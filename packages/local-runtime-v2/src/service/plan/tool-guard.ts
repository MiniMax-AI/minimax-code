import {
  isKnownSafeCommand,
  isKnownSafePowerShellCommand,
  isSameResolvedPath,
} from '@mavis/permission';
import { SAVE_PTC_SCRIPT_NAME } from '@mavis/agent-tools/desktop';

import {
  createPlanDelegationLookupSources,
  extractOwnedUnscopedPlanAppendChildSessionId,
  isAllowedPlanSessionSendTarget,
  isTrustedBuiltinPlanReadOnlyAgent,
  isTrustedPlanReadOnlyChildReplyToParent,
  isTrustedPlanReadOnlyChildSession,
  validPlanLocalSessionSendTarget,
  type PlanSessionSendCandidate,
} from '../../infra/conversation/plan-delegation-policy.js';
import type {
  PlanDelegationPolicySources,
  PlanPolicyGuard,
  PlanResolvedShellFamily,
  PlanTurnPolicySnapshot,
} from './contracts.js';

interface PlanDelegationPolicyPort {
  isReadOnlyTaskTarget(agentName: string): Promise<boolean>;
  isReadOnlyTaskAppendTarget(callerSessionId: string, taskId: string): Promise<boolean>;
  isAllowedSessionSend(
    callerSessionId: string,
    candidate: PlanSessionSendCandidate,
  ): Promise<boolean>;
  isReadOnlyParentReply(
    childSessionId: string,
    candidate: PlanSessionSendCandidate,
  ): Promise<boolean>;
  resolveShellFamily(sessionId: string): Promise<PlanResolvedShellFamily | undefined>;
}

/**
 * Tools that write a file the Agent chose, and so cannot run in Plan Mode
 * except when `write` or `edit` targets the parent Session's exact canonical
 * Plan file. `save_run_code_script` writes `.minimax/ptc/*.mjs` and
 * `<dataDir>/ptc/*.mjs` directly, with no permission or approval gate of its
 * own. PTC child calls reach this guard through `plugin-hook-tool-lifecycle.ts`
 * and `ptc-tool-executor.ts`.
 *
 * Plan Mode also restricts delegation (`task`, `task_append`, `session_send`,
 * `session_create`) to trusted built-in read-only subagents (`explore` and
 * `verifier`) owned by the active Plan Session. Delegated Task child Turns
 * started while their parent Session is in Plan Mode carry
 * `planReadOnlyChild: true` from `TurnPreflight` (without persisting
 * `interactionMode: 'plan'` on the child Session) and are bound by the child
 * denylist branch below, preserving a single local `session_send` reply channel
 * back to their own parent Session.
 */
const FILE_MUTATION_TOOLS = new Set([
  'write',
  'edit',
  'append',
  'apply_patch',
  'multiedit',
  'notebook_edit',
  SAVE_PTC_SCRIPT_NAME,
]);

const BLOCKED_SESSION_CREATION_TOOLS = new Set([
  'session_create',
  'assignment_create',
  'assignment_send',
]);

const CHILD_BLOCKED_CONTROL_TOOLS = new Set([
  'task',
  'task_append',
  ...BLOCKED_SESSION_CREATION_TOOLS,
  'EnterPlanMode',
  'ExitPlanMode',
]);

export interface CreatePlanPolicyGuardOptions {
  readonly platform?: NodeJS.Platform;
  readonly sources?: PlanDelegationPolicySources;
}

class LocalPlanPolicyGuard implements PlanPolicyGuard {
  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly delegation: PlanDelegationPolicyPort,
  ) {}

  async beforeToolCall(input: Parameters<PlanPolicyGuard['beforeToolCall']>[0]) {
    const toolName = input.toolContext.toolCall.name;
    const args = readRecord(input.toolContext.args);
    const callerSessionId = input.turn?.sessionId ?? '';

    if (input.planReadOnlyChild === true) {
      const denial = await childPlanPolicyDenial({
        callerSessionId,
        toolName,
        args,
        platform: this.platform,
        delegation: this.delegation,
      });
      return denial ? blocked(toolName, denial) : undefined;
    }

    if (input.plan) {
      const denial = await parentPlanPolicyDenial({
        plan: input.plan,
        callerSessionId,
        toolName,
        args,
        platform: this.platform,
        delegation: this.delegation,
      });
      return denial ? blocked(toolName, denial) : undefined;
    }

    return undefined;
  }
}

export function createPlanPolicyGuard(options: CreatePlanPolicyGuardOptions = {}): PlanPolicyGuard {
  return new LocalPlanPolicyGuard(
    options.platform ?? process.platform,
    createPlanDelegationPolicy(options.sources),
  );
}

function createPlanDelegationPolicy(
  sources: PlanDelegationPolicySources = {},
): PlanDelegationPolicyPort {
  const sessions = sources.sessions;
  const getAgentDefinition = sessions?.getSessionAgentDefinition?.bind(sessions);
  const lookupSources = createPlanDelegationLookupSources({
    ...(sessions
      ? {
          getSession: (id: string) => sessions.get(id),
          ...(getAgentDefinition ? { getSessionAgentDefinition: getAgentDefinition } : {}),
        }
      : {}),
    ...(sources.agents ? { agents: sources.agents } : {}),
  });
  const isReadOnlyChildSessionOfCaller = (callerSessionId: string, childSessionId: string) =>
    isTrustedPlanReadOnlyChildSession(lookupSources, callerSessionId, childSessionId);

  return {
    isReadOnlyTaskTarget: (requestedName) =>
      isTrustedBuiltinPlanReadOnlyAgent(sources.agents, requestedName),
    isReadOnlyTaskAppendTarget: async (callerSessionId, taskId) => {
      const trimmedTaskId = taskId.trim();
      if (!callerSessionId || !trimmedTaskId || !sources.tasks) return false;
      const task = await sources.tasks.get(trimmedTaskId);
      const childSessionId = extractOwnedUnscopedPlanAppendChildSessionId(task, callerSessionId);
      return childSessionId
        ? isReadOnlyChildSessionOfCaller(callerSessionId, childSessionId)
        : false;
    },
    isAllowedSessionSend: (callerSessionId, candidate) =>
      isAllowedPlanSessionSendTarget(lookupSources, callerSessionId, candidate),
    isReadOnlyParentReply: async (childSessionId, candidate) => {
      const targetSessionId = validPlanLocalSessionSendTarget(candidate);
      if (!childSessionId || !targetSessionId) return false;
      return isTrustedPlanReadOnlyChildReplyToParent(
        lookupSources,
        childSessionId,
        targetSessionId,
        {
          requireParentInPlan: false,
        },
      );
    },
    resolveShellFamily: async (sessionId) => {
      if (!sessionId || !sources.resolveShellFamily) return undefined;
      try {
        return await sources.resolveShellFamily(sessionId);
      } catch {
        return undefined;
      }
    },
  };
}

function exactPlanWriteAllowed(
  plan: PlanTurnPolicySnapshot,
  toolName: 'write' | 'edit',
  args: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform,
): boolean {
  const target = toolName === 'write' ? args.path : args.file_path;
  return (
    typeof target === 'string' &&
    target.length > 0 &&
    isSameResolvedPath(target, plan.canonicalPath, platform)
  );
}

async function parentPlanPolicyDenial(input: {
  readonly plan: PlanTurnPolicySnapshot;
  readonly callerSessionId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly delegation: PlanDelegationPolicyPort;
}): Promise<string | undefined> {
  const { plan, callerSessionId, toolName, args, platform, delegation } = input;
  if (FILE_MUTATION_TOOLS.has(toolName)) {
    return parentFileMutationDenial(plan, toolName, args, platform);
  }
  if (toolName === 'EnterPlanMode') {
    return 'Plan Mode is already active. Continue planning and call ExitPlanMode when the canonical Plan file is ready for review';
  }
  if (BLOCKED_SESSION_CREATION_TOOLS.has(toolName)) {
    return 'creating or dispatching writable sessions is not available while Plan Mode is active. Use task with explore or verifier for read-only investigation, and dispatch writable work after ExitPlanMode';
  }
  return parentDelegationDenial({ callerSessionId, toolName, args, delegation });
}

function parentFileMutationDenial(
  plan: PlanTurnPolicySnapshot,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform,
): string | undefined {
  const canonicalPlanWriteTool = toolName === 'write' || toolName === 'edit';
  if (canonicalPlanWriteTool && exactPlanWriteAllowed(plan, toolName, args, platform)) {
    return undefined;
  }
  if (toolName === SAVE_PTC_SCRIPT_NAME) {
    return 'saving run_code scripts is not available in Plan Mode. Continue planning, and save the script after ExitPlanMode';
  }
  return canonicalPlanWriteTool
    ? `the only writable file in Plan Mode is the canonical Plan file at ${plan.canonicalPath}. Retry targeting exactly that path, or continue investigating`
    : `this tool cannot be limited to the canonical Plan file. Use write or edit on exactly ${canonicalPathOf(plan)} instead`;
}

function canonicalPathOf(plan: PlanTurnPolicySnapshot): string {
  return plan.canonicalPath;
}

async function parentDelegationDenial(input: {
  readonly callerSessionId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly delegation: PlanDelegationPolicyPort;
}): Promise<string | undefined> {
  const { callerSessionId, toolName, args, delegation } = input;
  if (toolName === 'task') {
    return taskDelegationDenial(args, delegation);
  }
  if (toolName === 'task_append') {
    return taskAppendDenial(callerSessionId, args, delegation);
  }
  if (toolName === 'session_send') {
    return sessionSendDenial(callerSessionId, args, delegation);
  }
  return undefined;
}

async function taskDelegationDenial(
  args: Readonly<Record<string, unknown>>,
  delegation: PlanDelegationPolicyPort,
): Promise<string | undefined> {
  const agentName = typeof args.agent_name === 'string' ? args.agent_name.trim() : '';
  if (agentName && (await delegation.isReadOnlyTaskTarget(agentName))) {
    return undefined;
  }
  return 'only read-only subagents (explore or verifier) may be dispatched while Plan Mode is active. Use explore or verifier for read-only investigation, and dispatch writable work after ExitPlanMode';
}

async function taskAppendDenial(
  callerSessionId: string,
  args: Readonly<Record<string, unknown>>,
  delegation: PlanDelegationPolicyPort,
): Promise<string | undefined> {
  const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
  if (
    callerSessionId &&
    taskId &&
    (await delegation.isReadOnlyTaskAppendTarget(callerSessionId, taskId))
  ) {
    return undefined;
  }
  return "only this session's own read-only subagents (explore or verifier) may be continued while Plan Mode is active. Continue planning and resume writable tasks after ExitPlanMode";
}

async function sessionSendDenial(
  callerSessionId: string,
  args: Readonly<Record<string, unknown>>,
  delegation: PlanDelegationPolicyPort,
): Promise<string | undefined> {
  if (callerSessionId && (await delegation.isAllowedSessionSend(callerSessionId, args))) {
    return undefined;
  }
  return "messages in Plan Mode may only target this session's own local read-only subagents (explore or verifier). Continue planning and message other sessions after ExitPlanMode";
}

async function childPlanPolicyDenial(input: {
  readonly callerSessionId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly delegation: PlanDelegationPolicyPort;
}): Promise<string | undefined> {
  const { callerSessionId, toolName, args, platform, delegation } = input;
  if (FILE_MUTATION_TOOLS.has(toolName)) {
    return toolName === SAVE_PTC_SCRIPT_NAME
      ? 'saving run_code scripts is not available in a Plan Mode subagent'
      : 'delegated tasks in Plan Mode are strictly read-only and cannot create or modify any file. Return your findings in text so the parent Plan session can update the plan';
  }
  if (toolName === 'bash') {
    const shellFamily = await delegation.resolveShellFamily(callerSessionId);
    return isSafeForegroundReadOnlyBash(args, platform, shellFamily)
      ? undefined
      : 'delegated tasks in Plan Mode are read-only and may only run known read-only foreground inspection commands';
  }
  if (toolName === 'session_send') {
    return childSessionSendDenial(callerSessionId, args, delegation);
  }
  if (CHILD_BLOCKED_CONTROL_TOOLS.has(toolName)) {
    return 'delegated tasks in Plan Mode cannot dispatch further sessions or change Plan lifecycle state';
  }
  return undefined;
}

async function childSessionSendDenial(
  callerSessionId: string,
  args: Readonly<Record<string, unknown>>,
  delegation: PlanDelegationPolicyPort,
): Promise<string | undefined> {
  if (callerSessionId && (await delegation.isReadOnlyParentReply(callerSessionId, args))) {
    return undefined;
  }
  return 'delegated tasks in Plan Mode may only use session_send to reply to their own parent Plan session';
}

function isSafeForegroundReadOnlyBash(
  args: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform,
  shellFamily?: PlanResolvedShellFamily,
): boolean {
  if (
    typeof args.command !== 'string' ||
    args.run_in_background === true ||
    shellFamily === 'unavailable'
  ) {
    return false;
  }
  const usePowerShell =
    shellFamily === 'powershell' || (platform === 'win32' && shellFamily === undefined);
  return usePowerShell
    ? isKnownSafePowerShellCommand(args.command)
    : isKnownSafeCommand(['bash', '-lc', args.command]);
}

function blocked(
  toolName: string,
  detail: string,
): { readonly block: true; readonly reason: string } {
  return {
    block: true,
    reason: `Plan Mode policy denied ${toolName}: ${detail}.`,
  };
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

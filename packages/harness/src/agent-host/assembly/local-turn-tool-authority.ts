import {
  isCoordinatorAgent,
  isOperatorToolName,
  type AgentCoordinationConfig,
} from '@mavis/shared/agent-coordination';
import { SUBAGENT_ROLES, isCanonicalSubagentRole } from '@mavis/shared/subagent-roles';
import type { RuntimeTool, RuntimeToolSource } from '@mavis/agent-core/tools';
import type { McpToolEntry } from '@mavis/agent-tools/mcp-disclosure';
import {
  COORDINATOR_TASK_REACH_SESSION_SENTENCE,
  coordinatorToolDefinition,
} from '@mavis/agent-tools/tool-policy';
import { MAVIS_CAPABILITY_TOOL_NAMES } from '@mavis/agent-tools/cron';
import {
  BUILTIN_NAMESPACED_TOOL_NAMES,
  BUNNY_SPACE_TOOL_NAMES,
  coordinatorHiddenToolNames,
} from '@mavis/agent-tools/namespaced-tools';

import type {
  LocalAgentConfigurationSelection,
  LocalAgentExecutionProfile,
} from '../preparation/contracts.js';

/** The Agent profile facts tool authority reads; the catalog's profile facts satisfy it. */
interface CoordinationProfile {
  readonly trustedBuiltin: boolean;
  readonly coordination?: AgentCoordinationConfig;
}
interface AuthorityProfile extends CoordinationProfile {
  readonly surface: LocalAgentExecutionProfile['surface'];
  readonly canonicalRole?: string;
}

const SEND_TO_USER_TOOL = 'send_to_user';
const REMEMBER_TOOL = 'remember';
const COORDINATOR_ONLY_TOOL_NAMES = new Set([
  'assignment_create',
  'assignment_send',
  'assignment_cancel',
  'assignment_stop',
  'assignment_summary',
  // Reading a stored verdict is Bunny's alone, like every other assignment tool: the
  // definition says so, requireBunny refuses the call for anyone else, and an ordinary
  // Agent that could see it would only spend a step on a refusal. Left out of this set
  // it fell through to the allow at the end of isCoordinationToolAllowed and reached
  // every mavis session's tool list.
  'assignment_claim_verdict',
  REMEMBER_TOOL,
  SEND_TO_USER_TOOL,
  'working_state',
  ...BUNNY_SPACE_TOOL_NAMES,
]);
/**
 * Tools a coordinator never needs, whatever its declaration says. Deploying a site,
 * authoring a model access extension, keeping an in-turn todo list and rendering
 * inline GenUI cards are execution work: the coordinator dispatches them like any
 * other task instead of running them itself, so the definitions only cost it context.
 * Every other Agent keeps them.
 */
const COORDINATOR_DROPPED_TOOL_NAMES = new Set([
  'website_deploy',
  'model_access_extension',
  'todowrite',
  'show_widget',
]);
const COORDINATOR_INLINE_CRON_TOOL_NAMES = new Set([
  'cron_create',
  'cron_read',
  'cron_update',
  'cron_delete',
  // On demand for every other Agent, inline for a coordinator: its system
  // prompt tells it to call self_reminder directly.
  'self_reminder',
]);
/**
 * Tools a coordinator rarely calls itself, loaded on demand for it: still callable (in
 * run_code on a PTC Turn), found with tool_search, but their definitions stay out of
 * every request. In a month of one heavy Bunny conversation none of these ran more than
 * twice; the coordinator dispatches file edits and web research as tasks. Every other
 * Agent keeps them inline. `save_run_code_script` is not here: it joins the run_code
 * catalog after Tool Search is planned, so on demand it could not be found. The
 * background-task controls stay inline too: a background verifier's wake-up is read
 * with `task_output`.
 */
const COORDINATOR_ON_DEMAND_TOOL_NAMES = new Set(['write', 'edit', 'web_search', 'web_fetch']);
/**
 * Tools a coordinator never sees, read from the namespace registry's
 * coordinator allowlist: every namespaced tool outside it, so a tool added to
 * any namespace later stays hidden until the allowlist names it. Offering one
 * costs the model a round for nothing — the Agent roster, MCP servers and a
 * conversation's own settings are the user's actions, dispatching work is its
 * assignment tools' job, and the executor refuses every such call anyway. The
 * Skill gate reads the same rule, so the two never disagree.
 */
const COORDINATOR_HIDDEN_TOOL_NAMES = new Set(coordinatorHiddenToolNames());
const COORDINATOR_CLI_KEPT_TOOL_NAMES = new Set([
  ...BUNNY_SPACE_TOOL_NAMES,
  'miniapp',
  ...COORDINATOR_INLINE_CRON_TOOL_NAMES,
]);
export const DELEGATION_TOOL_NAMES = new Set(['task', 'task_append']);
export const TASK_CONTROL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'task_query',
  'task_output',
  'task_stop',
]);

/** Coordination is a trusted built-in capability; any other owner reads as ordinary. */
function trustedCoordination(
  profile: CoordinationProfile | undefined,
): AgentCoordinationConfig | undefined {
  return profile?.trustedBuiltin === true ? profile.coordination : undefined;
}

export function isTrustedCoordinator(profile: CoordinationProfile | undefined): boolean {
  return isCoordinatorAgent(trustedCoordination(profile));
}

/**
 * `delegationAuthority` is the Task authority a Host without a Desktop Agent
 * profile (cloud) declares through HostToolCatalogRules; when set it replaces
 * the trusted main-profile check. Coordination rules still apply.
 */
export function isAgentAuthorityToolAllowed(
  profile: AuthorityProfile | undefined,
  name: string,
  source: RuntimeToolSource,
  delegationAuthority?: boolean,
): boolean {
  if (!isCoordinationToolAllowed(profile, name)) return false;
  if (
    DELEGATION_TOOL_NAMES.has(name) ||
    (source !== 'builtin' && TASK_CONTROL_TOOL_NAMES.has(name))
  ) {
    return delegationAuthority ?? isAuthoritativeMainProfile(profile);
  }
  return true;
}

/**
 * Task operations are an owner-only authority. These facts are frozen from the
 * trusted Agent profile while assembling the Turn, rather than from a mutable
 * display name or a product capability flag.
 */
function isAuthoritativeMainProfile(profile: AuthorityProfile | undefined): boolean {
  return (
    (profile?.surface === 'interactive' || profile?.surface === 'cli') &&
    profile.trustedBuiltin === true &&
    (profile.canonicalRole === 'mavis' || isTrustedCoordinator(profile))
  );
}

/** Tools a declared coordinator owns, and the ones its declaration takes away. */
function isCoordinationToolAllowed(
  profile: CoordinationProfile | undefined,
  name: string,
): boolean {
  const coordination = trustedCoordination(profile);
  const coordinator = isCoordinatorAgent(coordination);
  if (name === SEND_TO_USER_TOOL) return coordinator && coordination?.replyChannel === name;
  if (name === REMEMBER_TOOL) return coordinator && coordination?.memoryPipeline !== undefined;
  const byName = coordinatorNameRule(name, coordinator);
  if (byName !== undefined) return byName;
  const helperAgents = coordination?.helperAgents;
  // Declared helpers run once inside the turn (restrictTaskToHelperAgents), so there is no
  // running child to append to; an empty list means delegating only through its own tools.
  if (name === 'task_append') return helperAgents === undefined;
  return !(name === 'task' && helperAgents?.length === 0);
}

/**
 * The names the coordinator flag alone decides, in the order they were checked
 * before; undefined for every other name, which the helper-Agent rules decide.
 */
function coordinatorNameRule(name: string, coordinator: boolean): boolean | undefined {
  if (COORDINATOR_ONLY_TOOL_NAMES.has(name)) return coordinator;
  if (COORDINATOR_HIDDEN_TOOL_NAMES.has(name)) return !coordinator;
  if (COORDINATOR_DROPPED_TOOL_NAMES.has(name)) return !coordinator;
  if (name === 'session_create') return !coordinator;
  return undefined;
}

/**
 * The CLI ceiling turns the desktop command tools off. A coordinator still needs
 * its own space, context and task model tools, and sees its cron, self_reminder
 * and miniapp tools so a call returns the structured "not available in CLI"
 * refusal instead of vanishing.
 */
export function keepsCoordinatorCliTool(
  profile: CoordinationProfile | undefined,
  name: string,
): boolean {
  return isTrustedCoordinator(profile) && COORDINATOR_CLI_KEPT_TOOL_NAMES.has(name);
}

/**
 * A coordinator lists its cron tools inline, loads its rarely used file and web tools on
 * demand, sees cron `space`
 * (coordinatorToolDefinition), keeps `task` to its helper Agents, and drops
 * operator tools when its declaration blocks them. The composite `mavis` tool
 * is dropped from every catalog, the coordinator's included: its commands are
 * namespaced tools of their own (agent_*, session_*, mcp_server_*), each gated
 * behind its Skill, and the coordinator's own operations are top-level tools of
 * their own. The object stays in the inventory only as the execution identity
 * those calls run as.
 */
export function shapeCoordinatorTools(
  profile: CoordinationProfile | undefined,
  inventory: {
    readonly nativeTools: readonly RuntimeTool[];
    readonly mcpEntries: readonly McpToolEntry[];
  },
  /**
   * A Host that splits its own mavis command table (`catalog.ptcMavisTools`)
   * still lists the composite tool: that split registers every child against the
   * mavis call it stands for, so the object has to reach the catalog for the
   * split to happen at all. Every other catalog drops it, because its commands
   * are namespaced tools of their own.
   */
  options: { readonly hostMavisSplit?: boolean } = {},
): { readonly nativeTools: readonly RuntimeTool[]; readonly mcpEntries: readonly McpToolEntry[] } {
  const coordination = trustedCoordination(profile);
  const coordinator = isCoordinatorAgent(coordination);
  const blocksOperatorTools = coordination?.blockOperatorTools === true;
  const helperAgents = coordination?.helperAgents;
  const inlineCoordinatorCron = (tool: RuntimeTool): RuntimeTool => {
    if (!coordinator) return tool;
    const def = coordinatorToolDefinition(tool.def);
    if (COORDINATOR_INLINE_CRON_TOOL_NAMES.has(def.name))
      return { ...tool, def: { ...def, loading: 'default' } };
    if (COORDINATOR_ON_DEMAND_TOOL_NAMES.has(def.name))
      return { ...tool, def: { ...def, loading: 'on_demand' } };
    return def === tool.def ? tool : { ...tool, def };
  };
  // When helperAgents is declared, the helper restriction replaces `task`'s
  // description and wraps its executor.
  const shapeCoordinatorTool = (tool: RuntimeTool): RuntimeTool => {
    const shaped = inlineCoordinatorCron(tool);
    return helperAgents && tool.def.name === 'task'
      ? restrictTaskToHelperAgents(shaped, helperAgents)
      : shaped;
  };
  return {
    nativeTools: inventory.nativeTools
      .filter((tool) => !(blocksOperatorTools && isOperatorToolName(tool.def.name)))
      .filter((tool) => options.hostMavisSplit === true || tool.def.name !== 'mavis')
      .map(shapeCoordinatorTool),
    mcpEntries: inventory.mcpEntries
      .filter((entry) => !(blocksOperatorTools && isOperatorToolName(entry.tool.def.name)))
      .map((entry) => ({ ...entry, tool: shapeCoordinatorTool(entry.tool) })),
  };
}

function coordinatorHelperTaskDescription(helperAgents: readonly string[]): string {
  const normalized = helperAgents
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  const roleLines = normalized.map((role) =>
    isCanonicalSubagentRole(role) ? `- ${role} — ${SUBAGENT_ROLES[role].whenToUse}` : `- ${role}`,
  );
  const allowedList = normalized.map((role) => `\`${role}\``).join(', ');
  return [
    'Launch a read-only verification child Agent in the background to audit a deliverable without blocking this turn.',
    '',
    '## When to use',
    `Use only to audit or verify an existing task deliverable against acceptance criteria when direct read-only inspection is not enough. Allowed agent_name: ${allowedList}. Never use task for investigation, evidence collection, or production work; dispatch a visible task with assignment_create instead.`,
    '',
    '## Agent types',
    ...roleLines,
    '',
    '## Context and execution',
    '- The child has no parent conversation history. Provide a self-contained prompt with the deliverable, acceptance criteria, and files or artifacts to check. Never say "continue the work above".',
    '- The child cannot modify project files. When native task_output is available, it always runs in the background (run_in_background=false is ignored) and returns a task_id immediately; end the turn to wait for the automatic background_task wake-up, then read its findings with task_output.',
    `- ${COORDINATOR_TASK_REACH_SESSION_SENTENCE}`,
  ].join('\n');
}

const HELPER_RUN_IN_BACKGROUND_DESCRIPTION =
  'Optional; helper verification always runs in the background when native task_output is available (run_in_background=false is ignored to avoid blocking the main conversation). Omit it or set true to start in the background and receive a task_id immediately.';

function coordinatorHelperTaskSchema(
  schema: RuntimeTool['def']['schema'],
): RuntimeTool['def']['schema'] {
  if (typeof schema !== 'object' || schema === null) return schema;
  const properties = (schema as { readonly properties?: Record<string, unknown> }).properties;
  if (
    typeof properties !== 'object' ||
    properties === null ||
    !Object.hasOwn(properties, 'run_in_background')
  ) {
    return schema;
  }
  const runInBackground = properties.run_in_background;
  if (typeof runInBackground !== 'object' || runInBackground === null) return schema;
  return {
    ...schema,
    properties: {
      ...properties,
      run_in_background: {
        ...(runInBackground as Record<string, unknown>),
        description: HELPER_RUN_IN_BACKGROUND_DESCRIPTION,
      },
    },
  } as RuntimeTool['def']['schema'];
}

function enforceHelperBackgroundExecution(ctx: unknown, input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return input;
  }
  const record = input as Record<string, unknown>;
  const canConsumeBackground =
    (ctx as { readonly canConsumeBackgroundTaskOutput?: boolean } | undefined)
      ?.canConsumeBackgroundTaskOutput === true;
  if (canConsumeBackground) {
    return record.run_in_background === true ? input : { ...record, run_in_background: true };
  }
  if (record.run_in_background === false) {
    const rest = { ...record };
    delete rest.run_in_background;
    return rest;
  }
  return input;
}

/**
 * A coordinator's sub-agents are its declared helpers; anything else becomes delegated work.
 * Helpers run asynchronously in the background whenever native task_output is available
 * (explicit run_in_background=false is overridden) so verification never blocks the main
 * conversation; AssignmentReportService keeps reviewed tasks open until the background
 * helper finishes and its completion notification is delivered.
 */
function restrictTaskToHelperAgents(
  tool: RuntimeTool,
  helperAgents: readonly string[],
): RuntimeTool {
  const allowed = new Set(helperAgents.map((name) => name.trim().toLowerCase()));
  return {
    ...tool,
    def: {
      ...tool.def,
      description: coordinatorHelperTaskDescription(helperAgents),
      schema: coordinatorHelperTaskSchema(tool.def.schema),
    },
    impl: {
      execute: (ctx, input, signal, onUpdate) => {
        const agent = (input as { agent_name?: unknown }).agent_name;
        if (typeof agent !== 'string' || !allowed.has(agent.trim().toLowerCase())) {
          const text = helperAgentRefusal(helperAgents);
          return Promise.resolve({
            tool_name: 'task',
            text,
            content: [{ type: 'text' as const, text }],
            isError: true,
          });
        }
        return tool.impl.execute(
          ctx,
          enforceHelperBackgroundExecution(ctx, input),
          signal,
          onUpdate,
        );
      },
    },
  };
}

function helperAgentRefusal(helperAgents: readonly string[]): string {
  return `子 Agent 只能用 ${helperAgents.join(' 或 ')} 做核对。要查资料、排查问题或产出东西，请用 assignment_create 调度任务。`;
}

export type LocalAgentToolsAllowlistScope = 'native' | 'all';

export interface LocalAgentCapabilitySelector {
  allowsTool(
    name: string,
    hostAlias?: string,
    options?: { featureOwned?: boolean; pluginTool?: boolean },
  ): boolean;
  allowsMcpServer(serverName: string | undefined): boolean;
}

export function isAgentSelectorMcpToolName(name: string): boolean {
  return normalizedSelectorName(name).startsWith('mcp__');
}

export function resolveToolsAllowlistScope(
  tools: readonly string[] | undefined,
): LocalAgentToolsAllowlistScope {
  return tools?.some(isAgentSelectorMcpToolName) ? 'all' : 'native';
}

export function createLocalAgentCapabilitySelector(
  selection: LocalAgentConfigurationSelection | undefined,
  toolsAllowlistScope?: LocalAgentToolsAllowlistScope,
): LocalAgentCapabilitySelector {
  const allowedTools = normalizeSelector(selection?.tools);
  const allowlistIsNative =
    (toolsAllowlistScope ?? resolveToolsAllowlistScope(selection?.tools)) === 'native';
  const skipsAllowlist = (
    name: string,
    options?: { featureOwned?: boolean; pluginTool?: boolean },
  ) =>
    options?.featureOwned === true ||
    (allowlistIsNative && (options?.pluginTool === true || isAgentSelectorMcpToolName(name)));
  const blockedTools = normalizeSelector(selection?.disallowedTools) ?? new Set<string>();
  const allowedMcpServers = normalizeSelector(selection?.mcpServers);
  const grantsNamespacedTool =
    allowedTools !== undefined &&
    BUILTIN_NAMESPACED_TOOL_NAMES.some((toolName) =>
      [toolName, ...(MAVIS_CAPABILITY_TOOL_NAMES.includes(toolName) ? ['mavis'] : [])].some(
        (candidate) => allowedTools.has(normalizedSelectorName(candidate)),
      ),
    );
  return {
    allowsTool(name, hostAlias, options) {
      const names = [
        name,
        ...(name !== 'mavis' && MAVIS_CAPABILITY_TOOL_NAMES.includes(name) ? ['mavis'] : []),
        ...(hostAlias ? [hostAlias] : []),
      ].map(normalizedSelectorName);
      return (
        !names.some((candidate) => blockedTools.has(candidate)) &&
        (skipsAllowlist(name, options) ||
          (name === 'skill' && grantsNamespacedTool) ||
          !allowedTools ||
          names.some((candidate) => allowedTools.has(candidate)))
      );
    },
    allowsMcpServer(serverName) {
      if (!allowedMcpServers) return true;
      return serverName ? allowedMcpServers.has(normalizedSelectorName(serverName)) : false;
    },
  };
}

function normalizeSelector(values: readonly string[] | undefined): ReadonlySet<string> | undefined {
  return values === undefined
    ? undefined
    : new Set(values.map(normalizedSelectorName).filter(Boolean));
}

export function normalizedSelectorName(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

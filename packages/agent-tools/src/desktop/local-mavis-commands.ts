/**
 * desktop mavis 的子命令词表 —— 单一来源。
 *
 * 拆成独立模块是为了让 `builtin-defs.ts`（工具定义）和 `local-mavis.ts`
 * （dispatcher 实现）都能引用同一份命令清单而不产生 import 环：
 * `local-mavis.ts` 依赖 `builtin-defs.ts` 的 `LocalMavisToolDef`，所以
 * 词表不能反过来住在 dispatcher 里。
 *
 * 新增子命令需要同时更新：
 *   1. 本文件 `LOCAL_MAVIS_COMMANDS`
 *   2. `local-mavis.ts` 的 `LOCAL_MAVIS_COMMAND_SCHEMAS` 和 `HANDLERS`
 *   3. PTC 回合的去向：`PTC_MAVIS_CHILD_TOOLS` 加一项并在 `local-mavis-ptc.ts` 写说明
 *
 * `local-mavis.ts` 的类型约束会在 1 和 2 不同步时直接编译失败；3 漏掉时
 * `local-mavis-ptc.ts` 的单测失败。
 *
 * 复合 `mavis` 工具已经不在任何 Agent 的清单里，它只是这些命令的执行器。
 * 协调者（Bunny）自己的空间与任务模型命令不再是 `mavis` 子命令，它们是
 * `local-bunny-space-tools.ts` 里的独立工具，本文件只保留它们的说明词表。
 */

import type { ToolExecutionContext } from '@mavis/agent-core/tools';

import { normalizeMavisCommand } from '../shared/mavis-operation-classifier.js';
import {
  isRegisteredPtcMavisChildToolName,
  ptcMavisRunCodeCall,
} from '../shared/ptc-mavis-child.js';

export { ptcMavisRunCodeCall };

export const LOCAL_MAVIS_COMMANDS = [
  'agent list',
  'agent get',
  'agent create',
  'agent update',
  'agent delete',
  'agent help',

  'session list',
  'session get',
  'session send',
  'session update',
  'session interrupt',
  'session messages',
  'session help',

  'mcp list',
  'mcp get',
  'mcp create',
  'mcp update',
  'mcp delete',
  'mcp help',
] as const;

/**
 * The task-space coordinator's (Bunny's) own operations. Each one is a
 * top-level tool of its own (`local-bunny-space-tools.ts`), listed for the
 * coordinator alone; no other Agent has them.
 */
export const BUNNY_MAVIS_COMMANDS = [
  'space list',
  'space get',
  'space create',
  'space update',
  'space delete',
  'space merge',
  'space split',
  'space move task',
  'space link session',
  'space unlink session',
  'space ledger read',
  'space context read',
  'space context write',
  'task model list',
  'task model set',
] as const;

/**
 * What each coordinator operation does and takes: the one source of the tool
 * descriptions in `local-bunny-space-tools.ts`.
 */
export const BUNNY_MAVIS_COMMAND_DOCS: Readonly<
  Record<
    (typeof BUNNY_MAVIS_COMMANDS)[number],
    { readonly args: readonly string[]; readonly summary: string }
  >
> = {
  'space list': {
    args: [],
    summary:
      'List spaces with ID, name, goal, associated projects and active task count. No arguments.',
  },
  'space get': {
    args: ['space_id'],
    summary:
      'Read a space by its required space_id. Returns its goal, projects, directory, context.md summary, active tasks, recent assets and the latest 10 action ledger entries.',
  },
  'space create': {
    args: ['name', 'goal?', 'projects? (string[])'],
    summary:
      'Create a space and return {space}. Requires name; goal and projects are optional. Available on any turn, including a task report or scheduled wake-up.',
  },
  'space update': {
    args: ['space_id', 'name?', 'goal?', 'projects? (string[])'],
    summary:
      'Update only the name, goal or projects for the given space_id. The goal also updates <goal> in context.md. Use bunny_task_space_context_write for agreements, decisions and next steps; instructions, decisions and next_steps are retired arguments.',
  },
  'space delete': {
    args: ['space_id'],
    summary:
      'Archive an active space in place after explicit user instruction, hiding it from active spaces. Stops and cancels any unfinished dispatched tasks in that space while keeping linked ordinary conversations intact and retaining underlying files on disk.',
  },
  'space merge': {
    args: [
      'source_space_ids (string[])',
      'target_space_id',
      'name?',
      'goal?',
      'projects? (string[])',
    ],
    summary:
      'Merge one or more active source spaces into an active target space after explicit user instruction. Migrates dispatched tasks with their deliverables, linked ordinary sessions, imported materials and space schedules, then archives the source spaces.',
  },
  'space split': {
    args: ['source_space_id', 'targets', 'source_name?', 'source_goal?', 'delete_source?'],
    summary:
      'Split an active source space into one or more newly created target spaces, moving designated dispatched tasks, linked ordinary sessions and imported materials. Retains the source space by default unless delete_source is true, which archives the source space.',
  },
  'space move task': {
    args: ['target_space_id', 'session_ids (string[])'],
    summary:
      'Move one or more dispatched task sessions and their associated deliverables or task directories into an active target space. Tasks running in a space-owned physical directory must finish or stop before moving.',
  },
  'space link session': {
    args: ['space_id', 'session_id'],
    summary:
      'Link or rebind a local visible ordinary conversation session to an active space so its deliverables appear under that space while preserving its ordinary conversation identity.',
  },
  'space unlink session': {
    args: ['session_id', 'space_id?'],
    summary:
      'Unlink an ordinary conversation session from its space without deleting or archiving the conversation or its global artifacts.',
  },
  'space ledger read': {
    args: ['space_id', 'limit?', 'cursor?'],
    summary:
      'Read the append-only action ledger of an active space in reverse chronological order with optional limit and cursor pagination.',
  },
  'space context read': {
    args: ['space_id'],
    summary:
      'Read context.md for the required space_id. Returns {goal, summary, revision, directory}. The summary contains current progress, suggestions, agreements, decisions, progress history, open questions and next steps.',
  },
  'space context write': {
    args: ['space_id', 'summary', 'sections', 'revision', 'end_turn'],
    summary:
      'Replace <summary> in context.md. Update <goal> with bunny_task_space_update. Supply space_id and the full 12-character revision from the latest bunny_task_space_context_read, rather than the abbreviated status version. Supply either the complete summary without tags or sections as [{heading, content}]. Each complete heading line matches a section through the next equal or higher heading. Replace it in full, pass empty content to delete it, or supply a new heading to append it. The two reserved headings “## 最新进展” and “## 推进建议” always appear first in that order. Set end_turn=true to finish after success. SPACE_CONTEXT_CONFLICT means nothing was written. The error returns both revisions and current_sections or current_summary. Incorporate the concurrent changes and retry with the current revision without rereading. A changed summary returns openTasks for this space.',
  },
  'task model list': {
    args: [],
    summary:
      'Read current and available task models from settings. If no model was set, current is absent. Each models entry includes name, providerId, modelId, and efforts when the model offers selectable thinking efforts. If the catalog is unavailable, models is empty. No arguments.',
  },
  'task model set': {
    args: ['model'],
    summary:
      'Set the global default task model in settings only when the user explicitly asks to change the default task model (use assignment_create’s model for a per-task override). Pass their selection or custom entry verbatim in model. Returns {model, confirmed} after reading back settings. An exact name, model ID or provider/model match is required. Nothing is saved on BUNNY_TASK_MODEL_NOT_FOUND, BUNNY_TASK_MODEL_AMBIGUOUS or BUNNY_TASK_MODEL_CATALOG_UNAVAILABLE.',
  },
};

/** Internal command vocabulary reused by the standalone Cron adapters. */
export const LOCAL_CRON_COMMANDS = [
  'cron list',
  'cron get',
  'cron resolve-model',
  'cron create',
  'cron self',
  'cron once',
  'cron update',
  'cron delete',
  'cron trigger',
  'cron sessions',
  'cron help',
] as const;
export type LocalMavisCommandName =
  | (typeof LOCAL_MAVIS_COMMANDS)[number]
  | (typeof LOCAL_CRON_COMMANDS)[number];

/**
 * The Desktop mavis commands no `mavis_*` run_code tool is built for
 * (`PTC_MAVIS_CHILD_TOOLS` holds the rest). The table answers
 * `isPtcMavisDirectCommand`, which no production caller reads any more: the
 * composite `mavis` tool left every Agent's catalog and is only the executor
 * behind the namespaced tools, so there is no top-level `mavis` left for a
 * command to stay on. It is kept as the record of where each name went.
 *
 * - `agent create` and `session send` are owned by the namespaced tools
 *   `agent_create` (namespace `agent`) and `session_send` (namespace
 *   `session.dispatch`). On a PTC Turn `agent_create` is a run_code child and
 *   `session_send` is a top-level tool of its own
 *   (`PTC_TOP_LEVEL_NAMESPACED_TOOL_NAMES`); neither is reached through a
 *   top-level `mavis`. Both keep their Skill gate.
 * - `session delete` is not a mavis command at all; the executor answers it
 *   with a refusal.
 * - The coordinator's space and task-model commands are standalone top-level
 *   tools (`local-bunny-space-tools.ts`) listed for the coordinator alone, not
 *   mavis subcommands, so naming them here decides nothing.
 */
const PTC_MAVIS_DIRECT_COMMANDS = new Set<string>([
  'agent create',
  ...BUNNY_MAVIS_COMMANDS,
  'session send',
  'session delete',
]);

/**
 * The run_code tools of a PTC Turn with the Desktop mavis tool: one per
 * command, each with that command's own argument schema (local-mavis-ptc.ts),
 * so a program sees and is checked against what each command takes instead
 * of one `mavis({ command, args })`. The help commands are not flattened.
 */
export const PTC_MAVIS_CHILD_TOOLS = [
  { name: 'mavis_agent_list', command: 'agent list' },
  { name: 'mavis_agent_get', command: 'agent get' },
  { name: 'mavis_agent_update', command: 'agent update' },
  { name: 'mavis_agent_delete', command: 'agent delete' },
  { name: 'mavis_session_list', command: 'session list' },
  { name: 'mavis_session_get', command: 'session get' },
  { name: 'mavis_session_update', command: 'session update' },
  { name: 'mavis_session_interrupt', command: 'session interrupt' },
  { name: 'mavis_session_messages', command: 'session messages' },
  { name: 'mavis_mcp_list', command: 'mcp list' },
  { name: 'mavis_mcp_get', command: 'mcp get' },
  { name: 'mavis_mcp_create', command: 'mcp create' },
  { name: 'mavis_mcp_update', command: 'mcp update' },
  { name: 'mavis_mcp_delete', command: 'mcp delete' },
] as const satisfies readonly { readonly name: string; readonly command: LocalMavisCommandName }[];

export type PtcMavisChildToolName = (typeof PTC_MAVIS_CHILD_TOOLS)[number]['name'];

/** The run_code tool standing for a Desktop mavis command; undefined for the top-level ones. */
export function ptcMavisChildToolName(command: unknown): PtcMavisChildToolName | undefined {
  if (typeof command !== 'string') return undefined;
  const normalized = normalizeMavisCommand(command);
  return PTC_MAVIS_CHILD_TOOLS.find((entry) => entry.command === normalized)?.name;
}

/**
 * True for the names of the mavis_* run_code tools; metrics fold them into
 * `mavis`. The Desktop list is static; a Host with its own split (cloud)
 * registers its names when the catalog builds that Turn's mavis_* tools.
 */
export function isPtcMavisChildToolName(name: string): boolean {
  return (
    PTC_MAVIS_CHILD_TOOLS.some((entry) => entry.name === name) ||
    isRegisteredPtcMavisChildToolName(name)
  );
}

/** Desktop mavis commands a PTC Turn runs only through their mavis_* run_code tool. */
export function isPtcMavisProgrammaticCommand(command: unknown): boolean {
  return ptcMavisChildToolName(command) !== undefined;
}

/** Desktop mavis commands that stay on the top-level mavis tool of a PTC Turn. */
export function isPtcMavisDirectCommand(command: unknown): boolean {
  return (
    typeof command === 'string' && PTC_MAVIS_DIRECT_COMMANDS.has(normalizeMavisCommand(command))
  );
}

/**
 * The run_code tool of `command` when this Turn's run_code lists it (the
 * executor resolves only names its run_code registered). Undefined on every
 * other Turn, so the mavis tool keeps its wording there byte for byte.
 */
export function ptcMavisRunCodeTool(
  ctx: Pick<ToolExecutionContext, 'ptcExecutor'>,
  command: string,
): PtcMavisChildToolName | undefined {
  const name = ptcMavisChildToolName(command);
  return name && ctx.ptcExecutor?.getToolExecutionMode(name) !== undefined ? name : undefined;
}

/**
 * Help output on a PTC Turn whose run_code lists the mavis_* tools: each
 * flattened command names its run_code call and its examples use it, so the
 * model does not copy a `mavis({ command })` call the top level refuses.
 * Every other Turn gets the output unchanged.
 */
export function ptcMavisHelpOutput<T extends { readonly ok: boolean; readonly command: string }>(
  ctx: Pick<ToolExecutionContext, 'ptcExecutor'>,
  output: T,
): T {
  if (!output.ok || !output.command.endsWith(' help') || !('response' in output)) return output;
  const response = output.response;
  if (!isRecord(response) || !Array.isArray(response.commands)) return output;
  let changed = false;
  const commands = response.commands.map((entry: unknown) => {
    const command = isRecord(entry) ? entry.command : undefined;
    const tool = typeof command === 'string' ? ptcMavisRunCodeTool(ctx, command) : undefined;
    if (!isRecord(entry) || !tool) return entry;
    changed = true;
    const examples = Array.isArray(entry.examples)
      ? entry.examples.map((example: unknown) =>
          typeof example === 'string'
            ? example.replace(/^mavis\(\{ command: "[^"]+", args: (.*) \}\)$/u, (_, args) =>
                ptcMavisRunCodeCall(tool, String(args)),
              )
            : example,
        )
      : undefined;
    return { ...entry, run_code: ptcMavisRunCodeCall(tool), ...(examples ? { examples } : {}) };
  });
  return changed ? { ...output, response: { ...response, commands } } : output;
}

/** How to archive a Session, in the form this Turn accepts. */
export function localMavisArchiveCall(_ctx: Pick<ToolExecutionContext, 'ptcExecutor'>): string {
  return 'session_update (archived: true)';
}

const LOCAL_MAVIS_MUTATION_COMMANDS = new Set([
  'agent create',
  'agent update',
  'agent delete',
  'cron create',
  'cron self',
  'cron once',
  'cron update',
  'cron delete',
  'cron trigger',
  'session update',
  'session interrupt',
  'session send',
  'mcp create',
  'mcp update',
  'mcp delete',
  // The coordinator's own tool now, but the rule is the same: a cut response
  // never replays a write that already landed.
  'space context write',
  'space delete',
  'space merge',
  'space split',
  'space move task',
  'space link session',
  'space unlink session',
]);

/**
 * Recovery line of a truncated mavis response; a mutation is never replayed.
 * `windowed` is set only for the coordinator, the one caller that reads a long
 * `session messages` page in windows by offset.
 *
 * `callerToolName` is the namespaced tool the call arrived through, when it did:
 * the model called `session_messages`, not `mavis`, so the line names that tool
 * again. Inside run_code it is reached as `tools.<name>`.
 */
export function mavisRecoveryInstruction(
  command: string,
  runCodeTool?: string,
  windowed = false,
  callerToolName?: string,
): string {
  if (LOCAL_MAVIS_MUTATION_COMMANDS.has(command)) {
    return (
      `do not repeat the mutation command ${JSON.stringify(command)} automatically; ` +
      'inspect current state with the corresponding get/list command'
    );
  }
  // A namespaced caller is the tool the model reached for, on either surface.
  // Otherwise a PTC Turn runs this command as its mavis_* run_code tool, the
  // only form it accepts there.
  const again = callerToolName
    ? runCodeTool
      ? `tools.${callerToolName} again inside run_code`
      : `${callerToolName} again`
    : runCodeTool
      ? `tools.${runCodeTool} again inside run_code`
      : `mavis again with command=${JSON.stringify(command)}`;
  const narrower =
    `call ${again} and narrower args ` +
    '(prefer a smaller limit, tighter search/filter, pagination cursor, or a specific get command); ' +
    'preserve the same logical query';
  // A long message cannot be narrowed by paging; its page is read in windows by offset.
  return windowed && command === 'session messages'
    ? `${narrower}; to read this page in full, call it again with the same args plus offset 0 and continue with the offset each window returns until the end`
    : narrower;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

import type { ToolDefinition, ToolResult } from '@mavis/agent-core/tools';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';

import type { BunnyMavisCommandName } from './local-mavis-bunny.js';
import { BUNNY_MAVIS_COMMAND_SCHEMAS, SPACE_CONTEXT_SUMMARY_MAX } from './local-mavis-bunny.js';
import { BUNNY_MAVIS_COMMAND_DOCS, mavisRecoveryInstruction } from './local-mavis-commands.js';
import { describeProperties } from './local-mavis-schema-docs.js';
import { zodToJsonSchema } from './local-mavis-ptc.js';
import {
  dispatchBunnyCommand,
  endsTurnAfterWrite,
  endTurn,
  limitMavisToolResult,
} from './local-mavis.js';
import type {
  LocalMavisAgentAdapter,
  LocalMavisSessionAdapter,
  LocalRuntimeTool,
} from './types.js';

/**
 * The task-space coordinator's (Bunny's) own operations, one top-level tool each.
 *
 * They used to be subcommands of the composite mavis tool, which no Agent lists
 * any more. Each tool keeps its operation's zod schema (converted to the JSON
 * Schema the model reads), its handler and its { ok, command, ... } result, so a
 * call behaves exactly as the subcommand did.
 *
 * They carry the `bunny.task` namespace, which groups them for tool_search and
 * binds the `bunny-task` Skill, but they stay `loading: 'default'`: the
 * coordinator's own vocabulary is always loaded, like its assignment tools, so
 * the Skill gate never stands in front of a call and no receipt is needed. Only
 * a declared coordinator ever sees them.
 *
 * These are the 事项 (task space) operations. Every name is prefixed `bunny_`
 * because the Drive asset library's 资料空间 tools own the plain `space_*` prefix
 * in the same registry, and `task` alone would read as the assignments
 * (`assignment_*`) the coordinator dispatches. In the coordinator's own wording
 * a 事项 is a task space and a 任务 is one assignment.
 */

interface BunnySpaceToolSpec {
  readonly name: string;
  readonly command: BunnyMavisCommandName;
  /** One line per argument; every argument of the operation must have one. */
  readonly fields: Readonly<Record<string, string>>;
}

/** The namespace these tools are grouped under; `bunny-task` is its Skill. */
const BUNNY_TASK_NAMESPACE = 'bunny.task';

const SPACE_ID = 'Space ID returned by bunny_task_space_list.';
const GOAL = 'Space goal, also written to <goal> in context.md.';
const PROJECTS = 'Associated projects from project_list.';
/** How a space is named: the same rule the system prompt's <naming> spells out. */
const NAMING = 'Use a noun phrase naming the subject and, if needed, the kind of work. See <naming>.';

/** Every coordinator operation, in the order the coordinator reads them. */
export const BUNNY_SPACE_TOOL_SPECS: readonly BunnySpaceToolSpec[] = [
  { name: 'bunny_task_space_list', command: 'space list', fields: {} },
  { name: 'bunny_task_space_get', command: 'space get', fields: { space_id: SPACE_ID } },
  {
    name: 'bunny_task_space_create',
    command: 'space create',
    fields: { name: `Space name (required). ${NAMING}`, goal: GOAL, projects: PROJECTS },
  },
  {
    name: 'bunny_task_space_update',
    command: 'space update',
    fields: { space_id: SPACE_ID, name: `Space name after renaming. ${NAMING}`, goal: GOAL, projects: PROJECTS },
  },
  {
    name: 'bunny_task_space_context_read',
    command: 'space context read',
    fields: { space_id: SPACE_ID },
  },
  {
    name: 'bunny_task_space_context_write',
    command: 'space context write',
    fields: {
      space_id: SPACE_ID,
      summary: `Entire replacement for <summary> in context.md, without tags, up to ${SPACE_CONTEXT_SUMMARY_MAX} characters. Pass either summary or sections.`,
      sections:
        'Supply either sections or summary. Each {heading, content} replaces a section through the next heading of equal or higher level. Match the entire heading line and include any existing entries to keep. Empty content deletes the section. New headings are appended.',
      revision: 'Required revision from the latest bunny_task_space_context_read.',
      end_turn: 'End this turn after a successful write. Defaults to false.',
    },
  },
  { name: 'bunny_task_model_list', command: 'task model list', fields: {} },
  {
    name: 'bunny_task_model_set',
    command: 'task model set',
    fields: { model: 'Pass the model name the user selected or entered verbatim.' },
  },
];

/** Every coordinator tool name, in the order the coordinator reads them. */
export const BUNNY_SPACE_TOOL_NAMES: readonly string[] = BUNNY_SPACE_TOOL_SPECS.map(
  (spec) => spec.name,
);

/** The tool that replaced a coordinator operation; undefined for any other command. */
export function bunnySpaceToolForCommand(command: unknown): BunnySpaceToolSpec | undefined {
  return typeof command === 'string'
    ? BUNNY_SPACE_TOOL_SPECS.find((spec) => spec.command === command)
    : undefined;
}

/** The coordinator's own tools, each running the operation it stands for. */
export function buildLocalBunnySpaceTools(
  agentAdapter: LocalMavisAgentAdapter,
  sessionAdapter: LocalMavisSessionAdapter,
): LocalRuntimeTool[] {
  return BUNNY_SPACE_TOOL_SPECS.map((spec) => {
    const def: ToolDefinition = {
      name: spec.name,
      // Default-loaded on purpose: the Skill gate covers on-demand tools only,
      // so grouping these under `bunny.task` costs the coordinator nothing.
      loading: 'default',
      namespace: BUNNY_TASK_NAMESPACE,
      description: `${BUNNY_MAVIS_COMMAND_DOCS[spec.command].summary} Bunny only.`,
      schema: toolSchema(spec),
    };
    return {
      def,
      impl: {
        execute: async (ctx, input, signal): Promise<ToolResult> => {
          const args = isRecord(input) ? input : {};
          const output = await dispatchBunnyCommand(
            {
              agentAdapter,
              sessionAdapter,
              ...(ctx.agentName ? { currentAgentName: ctx.agentName } : {}),
              ...(isCoordinatorAgent(ctx.coordination) ? { currentCoordinator: true } : {}),
              ...(ctx.sessionId ? { currentSessionId: ctx.sessionId } : {}),
              ...(ctx.turnId ? { currentTurnId: ctx.turnId } : {}),
            },
            spec.command,
            args,
            signal,
          );
          const text = JSON.stringify(output, null, 2);
          // The same cap the mavis executor applies, so a space listing with
          // thousands of open tasks cannot fill the model's context.
          const result = limitMavisToolResult(
            ctx,
            {
              tool_name: spec.name,
              text,
              content: [{ type: 'text', text }],
              details: {
                command: output.command,
                output: JSON.parse(text) as Record<string, unknown>,
              },
              ...(output.ok ? {} : { isError: true }),
            },
            output,
            {
              toolName: spec.name,
              preserveArgs: Object.keys(args),
              recovery: mavisRecoveryInstruction(spec.command, undefined, false, spec.name),
            },
          );
          // The same rule the composite mavis executor applies: a coordinator's
          // successful space context write with end_turn ends the Turn, so
          // writing context.md after the answer needs no closing reply.
          return isCoordinatorAgent(ctx.coordination) &&
            output.ok &&
            endsTurnAfterWrite(spec.command, args)
            ? endTurn(result)
            : result;
        },
      },
    } as LocalRuntimeTool;
  });
}

let cachedSchemas: ReadonlyMap<string, ToolDefinition['schema']> | undefined;

/** The operation's zod schema as JSON Schema, with one line per argument. */
function toolSchema(spec: BunnySpaceToolSpec): ToolDefinition['schema'] {
  cachedSchemas ??= new Map(
    BUNNY_SPACE_TOOL_SPECS.map((entry) => [
      entry.name,
      describeProperties(
        zodToJsonSchema(BUNNY_MAVIS_COMMAND_SCHEMAS[entry.command]),
        entry.name,
        entry.fields,
      ) as ToolDefinition['schema'],
    ]),
  );
  return cachedSchemas.get(spec.name)!;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

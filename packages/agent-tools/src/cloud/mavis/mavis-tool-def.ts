/**
 * MavisBaseToolDef —— cloud-runtime `mavis` LLM tool 的 ToolDefinition。
 *
 * 形态:单一 LLM 工具,内部按 `command` 字符串(`"<group> <action>"`)派发到
 * 个 archon-server 管理 RPC。设计意图见 `tools/mavis/dispatcher.ts` 开头注释。
 *
 * description 是 LLM 唯一的 reference —— 全列子命令清单 + args schema +
 * 输出形态 + 示例。新增 / 修改 subcommand 时同步更新本文件 + dispatcher。
 *
 * Note: tool schema 用 typebox(沿用 `@mavis/agent-core/tools` 的 ToolDefinition
 * 约定),但 per-command args 校验在 dispatcher 里走 zod —— typebox 表达不出
 * "based on command 字段决定 args 字段集" 的 discriminated union,所以 tool
 * schema 只列出所有已知 args 字段的 superset,真正的强约束在 zod。
 */

import { Type, type Static } from '@sinclair/typebox';

import type { ToolDefinition } from '@mavis/agent-core/tools';
import { createMavisOperationClassifier } from '../../shared/mavis-operation-classifier.js';
import { KNOWN_COMMANDS } from './schemas.js';

export const CLOUD_MAVIS_COMMANDS = Object.freeze(
  KNOWN_COMMANDS.filter((command) => !command.startsWith('cron ')),
);

const MavisArgsSchema = Type.Object(
  {
    // paging
    cursor: Type.Optional(Type.String({ description: 'Opaque pagination cursor.' })),
    limit: Type.Optional(Type.Number({ description: 'Non-negative integer page size.' })),

    agent_name: Type.Optional(Type.String({ description: 'Agent display name, or "me".' })),
    name: Type.Optional(Type.String({ description: 'New agent display name.' })),
    new_name: Type.Optional(Type.String({ description: 'Replacement name/title for rename.' })),
    system_prompt: Type.Optional(Type.String({ description: 'Agent system prompt.' })),
    persona: Type.Optional(Type.String({ description: 'Agent persona.' })),
    description: Type.Optional(Type.String({ description: 'Human-readable description.' })),
    avatar: Type.Optional(
      Type.String({
        description:
          'Built-in portrait marker mavis-agent-avatar://default/v1/<0-9>. Omit on create to select a default portrait; omit on update to preserve it. Existing server-allowed legacy image URLs are also accepted. Do not supply emoji or invent URLs.',
      }),
    ),

    mode: Type.Optional(
      Type.Union([Type.Literal('sessions'), Type.Literal('peers')], {
        description: 'session_list mode. sessions is the default; peers lists reachable peers.',
      }),
    ),
    session_id: Type.Optional(Type.String({ description: 'Session id, or "me".' })),
    parent_session_id: Type.Optional(Type.String({ description: 'Parent session id, or "me".' })),
    archive_filter: Type.Optional(
      Type.Union([Type.Literal('Unarchived'), Type.Literal('Archived')]),
    ),
    title: Type.Optional(Type.String({ description: 'Session title.' })),
    extra_data_json: Type.Optional(Type.String({ description: 'Opaque extra JSON string.' })),
    archived: Type.Optional(Type.Boolean({ description: 'Whether a session is archived.' })),
    before: Type.Optional(Type.String({ description: 'Message pagination cursor.' })),
  },
  {
    additionalProperties: true,
    description:
      'Subcommand-specific arguments object. This schema lists the known field superset; dispatcher validates exact fields for the selected command.',
  },
);

/**
 * `teamTool`：运行时是否注册独立的 `team` 工具（v1 cloud-runtime 有，cloud-harness-server 没有），
 * 只决定描述里是否有指向它的句子。
 */
export function createMavisBaseToolDef(options: { readonly teamTool: boolean }) {
  const teamClause = options.teamTool ? '; for team plans use the standalone `team` tool' : '';
  const peersSentence = options.teamTool
    ? 'Team plans use the standalone `team` tool; sending messages to peers uses the standalone `communicate` tool.'
    : 'Sending messages to peers uses the standalone `communicate` tool.';
  return {
    name: 'mavis',
    operationClassifier: createMavisOperationClassifier(CLOUD_MAVIS_COMMANDS),
    description: `Manage Mavis Agents on behalf of the current user. Session list, get, update, and messages are standalone on-demand tools: search for session_* with tool_search, then call mcp_invoke. For sending messages to peer sessions use the standalone \`communicate\` tool${teamClause}.

USAGE
  mavis({ command: "<group> <action> [subaction]", args: { ... } })

  Each group exposes a small set of high-frequency commands inline below.
  Less-used commands (update / delete, ...)
  are NOT listed inline — call \`mavis({ command: "<group> help" })\` to get
  the full per-group spec (args + examples) on demand. \`-h\` is accepted as
  an alias for \`help\` (e.g. \`agent -h\` ≡ \`agent help\`).

GROUPS (high-frequency commands shown; call \`<group> help\` for the rest)

agent — your roster
  Suggest agent creation or tool setup only after repeated work shows a need, supported by facts from memory; do not promote setup flows.
  Use agent create only after the user explicitly asks for or approves creating an agent.
  Agent avatars use the existing ten-portrait library. Omit avatar on create to select and save one, or use mavis-agent-avatar://default/v1/<0-9> to select a variant. Do not use emoji as avatars. Omit avatar on update to preserve the current portrait.
  agent list      args: { cursor?: string, limit?: number }
  agent get       args: { agent_name: string }
  agent create    args: { name: string, system_prompt?: string, persona?: string, description?: string, avatar?: string }
  agent update    args: { agent_name: string, new_name?: string, system_prompt?: string, persona?: string, description?: string, avatar?: string }
  agent delete    args: { agent_name: string }

session — conversations
  Moved to on-demand tools session_list, session_get, session_update, session_messages.
  Search for session_* with tool_search, then call mcp_invoke.
  session help      → same migration note

OUTPUT
  Success: { ok: true, command, response: <service response object> }
  Failure: { ok: false, command, error: { kind: "validation"|"service"|"workspace"|"unknown", message: string, ...details } }
  Help:    { ok: true, command, response: { group, summary, commands: [{ command, summary, args: [...], examples: [...] }] } }

ID fields (task_id, template_id, plan_id, ...) are always JSON strings to preserve snowflake int64 precision — never pass them as numbers.

"me" SHORTHAND
  For self-referential calls you can pass the literal string "me" instead of looking up your own ids:
    - agent_name: "me"                        → current agent's display_name
    - session_id / parent_session_id: "me"    → current session
  Other id fields (task_id, plan_id, template_id, ...) do NOT accept "me".

EXAMPLES
  mavis({ command: "agent list", args: { limit: 20 } })
  mavis({ command: "agent get", args: { agent_name: "me" } })
  mavis({ command: "agent help" })                  // expand agent update / delete spec`,
    schema: Type.Object({
      command: Type.String({
        description: `Subcommand in "<group> <action> [subaction]" form, e.g. "agent list", "agent help". Call "<group> help" (or "<group> -h") for less-used commands not listed inline. Session tools are session_list, session_get, session_update, and session_messages. ${peersSentence}`,
      }),
      args: Type.Optional(MavisArgsSchema),
    }),
  } as const satisfies ToolDefinition;
}

export const MavisBaseToolDef = createMavisBaseToolDef({ teamTool: true });

const MAVIS_TEAM_RECOMMENDATION = '; for team plans use the standalone `team` tool.';
const MAVIS_COMMAND_TEAM_RECOMMENDATION =
  ' Team plans use the standalone `team` tool; sending messages to peers';

/**
 * Cloud sessions with an explicit Team disable policy keep `mavis` but must
 * not be pointed at the removed `team` tool. Cloud Runtime selects this
 * variant per session; the default definition stays unchanged.
 */
export const MavisBaseToolDefWithoutTeam = {
  ...MavisBaseToolDef,
  description: replaceOnce(MavisBaseToolDef.description, MAVIS_TEAM_RECOMMENDATION, '.'),
  schema: Type.Object({
    command: Type.String({
      description: replaceOnce(
        MavisBaseToolDef.schema.properties.command.description ?? '',
        MAVIS_COMMAND_TEAM_RECOMMENDATION,
        ' Sending messages to peers',
      ),
    }),
    args: Type.Optional(MavisArgsSchema),
  }),
} as const satisfies ToolDefinition;

function replaceOnce(text: string, search: string, replacement: string): string {
  if (!text.includes(search)) {
    throw new Error(`MavisBaseToolDefWithoutTeam: missing Team recommendation: ${search}`);
  }
  return text.replace(search, replacement);
}

export type DofldToolInput = Static<typeof MavisBaseToolDef.schema>;

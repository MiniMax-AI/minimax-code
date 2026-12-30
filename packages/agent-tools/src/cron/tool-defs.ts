import { Type, type TObject } from '@sinclair/typebox';
import { markToolRejection, type ToolDefinition, type ToolResult } from '@mavis/agent-core/tools';

import { MAVIS_CAPABILITY_NAMESPACED_TOOL_NAMES } from '../shared/builtin-tool-namespaces.js';
import { CRON_FIXED_SESSION_ID } from '../shared/cron-schedule-input.js';

export const CRON_TOOL_NAMES: readonly string[] = [
  'self_reminder',
  'cron_create',
  'cron_read',
  'cron_update',
  'cron_delete',
];

/**
 * Tools that exist only while the mavis capability is on. Disabling mavis,
 * disallowing the `mavis` tool, or running a built-in subagent removes all of
 * them together.
 *
 * The namespaced tools come from `MAVIS_CAPABILITY_NAMESPACED_TOOL_NAMES`, not
 * from every namespace: the `website` tools follow `websiteToolsAvailable`
 * alone and stay available with mavis off.
 */
export const MAVIS_CAPABILITY_TOOL_NAMES: readonly string[] = [
  'mavis',
  'session_create',
  ...MAVIS_CAPABILITY_NAMESPACED_TOOL_NAMES,
  ...CRON_TOOL_NAMES,
];

const nonblank = (description: string) => Type.String({ minLength: 1, description });

/** 创建入口的 session 目标：`fixed` 建立任务专用会话，需要 `agent_name`。 */
const creationSession = Type.Object(
  {
    mode: Type.String({
      enum: ['new', 'sessionId'],
      description:
        'new starts a new conversation on every run; sessionId reuses one conversation across runs. ' +
        'Choose from the task itself; neither is the default. Use sessionId when a run builds on ' +
        'earlier runs, such as tracking changes, continuing progress or keeping a running record. ' +
        'Use new when each run stands alone, such as a reminder or a fresh daily digest.',
    }),
    session_id: Type.Optional(
      nonblank(
        `In sessionId mode: "${CRON_FIXED_SESSION_ID}" or omitted creates a separate task-owned conversation on the first run, then reuses it. A real ID binds the user-selected existing conversation. "me" is invalid.`,
      ),
    ),
  },
  { additionalProperties: false },
);

/** 更新入口的 session 目标：只接受真实会话 ID，不接受创建保留值。 */
const updateSession = Type.Object(
  {
    mode: Type.String({
      enum: ['new', 'sessionId'],
      description:
        'new starts a new conversation on every run; sessionId reuses the target conversation.',
    }),
    session_id: Type.Optional(
      nonblank(
        'Required for sessionId mode: the real ID of an existing conversation. Re-pointing a task never creates a conversation.',
      ),
    ),
  },
  { additionalProperties: false },
);

const prompt = nonblank(
  'Task instructions. State the intended result and when follow-up is complete.',
);
const timezone = Type.Optional(nonblank('IANA timezone for the schedule.'));
const schedule = Type.Optional(nonblank('Five-field cron expression for a recurring task.'));

/**
 * 把数字形态的任务 ID 还原成 schema 要求的 string。
 *
 * 模型看到的 ID 来自工具输出,而输出侧 `coerceI64IdFields` 已把 i64 ID 统一
 * 转成 string;模型读到 15 位数字串后常按直觉续写成 JSON number,于是
 * `Type.String` 校验失败,白转一圈。公开 schema 保持 string —— ID 在 wire 上
 * 本来就是 string(mavis 工具 description 已写明这条约定),放宽成 union 只会
 * 让模型失去唯一预期。
 *
 * 只转 `Number.isSafeInteger` 的值:更大的 snowflake 在模型侧 JSON.parse 那一刻
 * 精度就已丢失,字符串化等于把错误的 ID 送到后端查无此行,比现在这个响亮的
 * schema 报错更糟。这类值原样交回校验层。
 */
function normalizeNumericIds(args: unknown, fields: readonly string[]): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  let patched: Record<string, unknown> | undefined;
  for (const field of fields) {
    const id = record[field];
    if (typeof id === 'number' && Number.isSafeInteger(id)) {
      patched ??= { ...record };
      patched[field] = String(id);
    }
  }
  return patched ?? args;
}

function cronPrepareArguments(idField: 'cron_id' | 'task_id', ...extraIdFields: string[]) {
  const fields = [idField, ...extraIdFields];
  return (args: unknown) => normalizeNumericIds(args, fields);
}

/**
 * The creation-time gate for the desktop writes a scheduled run cannot take back.
 * A coordinator loads the cron tools inline and never reads `cron-manage`, so the rule
 * has to sit in the description every Agent reads at the call. The cloud runtime
 * has no tool for any of these five writes, so only the desktop wire id carries it.
 */
const SCHEDULED_HIGH_RISK_WRITE_GATE =
  'For a task that will archive all of a project’s chats, remove a project from ' +
  'the sidebar, delete a sidebar section, enable or disable a plugin or a skill, or uninstall a ' +
  'plugin, the user must have named both the object and the operation and the prompt ' +
  'must copy their words verbatim; when they were vague, ask with `ask_user` and ' +
  '`async: false` first, and never turn a vague request into a specific operation on ' +
  'their behalf.';

function cronCreateDescription(idField: 'cron_id' | 'task_id'): string {
  return [
    'Create a user-requested recurring or one-time task.',
    'Clarify unclear task content or timing with ask_user.',
    ...(idField === 'cron_id' ? [SCHEDULED_HIGH_RISK_WRITE_GATE] : []),
    'Describe fixed mode as a separate task-owned conversation (任务专用对话), reused across runs.',
    'Use self_reminder for follow-up on the current work.',
    'Do not repeat a successful creation.',
  ].join(' ');
}

export function cronToolDefinitions(idField: 'cron_id' | 'task_id'): readonly ToolDefinition[] {
  // Local models can serialize booleans as JSON strings. Accept only the two
  // unambiguous spellings; the local tool normalizes them before domain validation.
  const enabled = Type.Optional(
    idField === 'cron_id'
      ? Type.Union([Type.Boolean(), Type.Literal('true'), Type.Literal('false')], {
          description: 'false pauses the task; true resumes it. Prefer JSON booleans.',
        })
      : Type.Boolean({ description: 'false pauses the task; true resumes it.' }),
  );
  const identity = {
    [idField]: nonblank(
      'Exact scheduled-task ID returned by cron_read or cron_create. Pass it as a string — snowflake IDs exceed safe integer range once quoted values are lost.',
    ),
  };
  // A namespace binds the group to a Skill, and the tool_search catalog then
  // advertises every on_demand tool in it as `skill_required`. Only the local
  // Agent has that Skill and its gate, so the cloud definitions stay
  // unnamespaced and the cloud catalog lists no gate for them.
  const namespaced = idField === 'cron_id' ? { namespace: 'cron' as const } : {};
  return [
    {
      name: 'cron_create',
      ...namespaced,
      loading: 'on_demand',
      description: cronCreateDescription(idField),
      schema: Type.Object(
        {
          cron_name: nonblank('Natural-language task title.'),
          prompt,
          session: creationSession,
          agent_name: Type.Optional(
            nonblank(
              'Agent name or "me". Required for new mode or a dedicated fixed conversation; omit when binding an existing session ID.',
            ),
          ),
          schedule: Type.Optional(
            nonblank(
              'Recurring five-field cron expression. Provide exactly one of schedule, after or at.',
            ),
          ),
          after: Type.Optional(
            nonblank(
              'One-time relative delay, such as 10m. Mutually exclusive with at and schedule.',
            ),
          ),
          at: Type.Optional(
            Type.Union([Type.String(), Type.Number()], {
              description:
                'One-time future Unix milliseconds or date/time. Mutually exclusive with after and schedule.',
            }),
          ),
          timezone,
          enabled,
          model: Type.Optional(
            nonblank(
              idField === 'cron_id'
                ? 'User-selected model name; omit to inherit the current model. Applies to conversations the task creates; a task bound to an existing conversation runs on the model selected in that conversation. Ambiguity returns candidates without creating a task.'
                : 'Exact provider/model_id. Omit to inherit the current model.',
            ),
          ),
          project: Type.Optional(
            nonblank(
              idField === 'cron_id'
                ? 'Absolute workspace path on the execution host. An existing target session must already use this directory. Omit to retain defaults.'
                : 'Project name, ID or local workspace path; omit to inherit the current task’s project.',
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    {
      name: 'cron_read',
      ...namespaced,
      loading: 'on_demand',
      description: 'List scheduled tasks, inspect a task, or read its run history.',
      prepareArguments: cronPrepareArguments(idField),
      schema: Type.Object(
        {
          view: Type.String({
            enum: ['list', 'detail', 'runs'],
            description: `detail and runs require ${idField}.`,
          }),
          [idField]: Type.Optional(identity[idField]!),
          agent_name: Type.Optional(nonblank('Optional owner filter for list.')),
          cursor: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        },
        { additionalProperties: false },
      ),
    },
    {
      name: 'cron_update',
      ...namespaced,
      loading: 'on_demand',
      description: `Update or pause/resume a scheduled task. ${
        idField === 'cron_id' ? 'Self-reminder sessions, models and workspaces stay fixed. ' : ''
      }Run immediately from the scheduling UI.`,
      prepareArguments:
        idField === 'task_id'
          ? cronPrepareArguments(idField, 'project_id')
          : cronPrepareArguments(idField),
      schema: Type.Object(
        {
          ...identity,
          ...(idField === 'cron_id'
            ? {
                cron_name: Type.Optional(nonblank('Natural-language task title.')),
                project: Type.Optional(
                  Type.String({
                    description:
                      'Absolute workspace path on the execution host; must match an existing target session. Omit to keep the override; empty string clears it.',
                  }),
                ),
                model: Type.Optional(
                  Type.String({
                    description:
                      'Exact provider/model or model ID. Omit to keep the override; empty string clears it. Applies to conversations the task creates; a task bound to an existing conversation keeps the model selected in that conversation. Does not change shared settings.',
                  }),
                ),
              }
            : {
                project_id: Type.Optional(
                  Type.String({
                    description:
                      'Target project ID from project_list (as a string). Omit to keep the current project; empty string "" clears the project assignment. Applies to the task and new sessions it creates; does not move an already-bound conversation.',
                  }),
                ),
              }),
          schedule,
          timezone,
          enabled,
          prompt: Type.Optional(prompt),
          session: Type.Optional(updateSession),
        },
        { additionalProperties: false },
      ),
    },
    {
      name: 'cron_delete',
      ...namespaced,
      loading: 'on_demand',
      description:
        'Delete a scheduled task and stop future runs. Keep run history and conversations.',
      prepareArguments: cronPrepareArguments(idField),
      schema: Type.Object(identity, { additionalProperties: false }),
    },
  ];
}

/**
 * cron_create of the coordinator whose schedules wake its main conversation (Bunny):
 * the desktop cron_create plus `space`, the task space a schedule belongs to. Every
 * other Agent keeps cron_create byte for byte, without `space`.
 */
export function withCoordinatorCronSpace(def: ToolDefinition): ToolDefinition {
  if (def.name !== 'cron_create') return def;
  const { cron_name, ...rest } = (def.schema as TObject).properties;
  return {
    ...def,
    schema: Type.Object(
      {
        cron_name: cron_name!,
        space: Type.Optional(nonblank('Bunny 定时关联的事项 ID；到点叫醒当前 Bunny 主对话')),
        ...rest,
      },
      { additionalProperties: false },
    ),
  };
}

export const LocalSelfReminderToolDef = {
  name: 'self_reminder',
  // On demand and unnamespaced, desktop and cloud alike: a tool_search hit loads
  // its parameters and the call runs without first reading `cron-manage`. A
  // trusted coordinator still gets it inline (`shapeCoordinatorTools`).
  loading: 'on_demand',
  description:
    'Set or cancel a single follow-up check for external work in this conversation. Use only when no completion notification is available; never just to wait for a user reply. Only one unfinished reminder is allowed; another set returns SELF_REMINDER_EXISTS without changing it. Cancel when follow-up is no longer needed. For user-requested scheduled tasks, discover cron_create with tool_search.',
  schema: Type.Object(
    {
      action: Type.String({
        enum: ['set', 'cancel'],
        description:
          'set requires delay_seconds and prompt. cancel takes no other fields. To change the current reminder, cancel it before setting another.',
      }),
      delay_seconds: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Positive integer seconds from now until the follow-up.',
        }),
      ),
      prompt: Type.Optional(
        Type.String({
          minLength: 1,
          pattern: '\\S',
          description:
            'What to check and when to report the result; must contain non-whitespace text.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
} as const satisfies ToolDefinition;

// 云端契约由云端 Cron 改造独立迁移。
export const SelfReminderToolDef = {
  name: 'self_reminder',
  loading: 'default',
  description:
    'Set or cancel a follow-up reminder for your current task when external work has no completion notification. The runtime fixes the target to this conversation. For set, provide prompt and exactly one of after, at or every. Use after or at for a single future check; every repeats until cancelled or paused. Use action=cancel when recurring work is done or a pending check is no longer needed. Background tools that return their own completion need no reminder. Waiting for a user reply alone needs no reminder. For user-requested scheduled tasks, discover the Cron tools with tool_search.',
  schema: Type.Object(
    {
      action: Type.String({ enum: ['set', 'cancel'] }),
      reminder_id: Type.Optional(nonblank('Required for cancel; ID returned by set.')),
      prompt: Type.Optional(prompt),
      every: Type.Optional(
        nonblank(
          'Recurring interval: whole minutes, dividing one hour, from 1m to 1h. Mutually exclusive with after and at.',
        ),
      ),
      after: Type.Optional(
        nonblank(
          'Single check after a duration such as 10m or 1h30m. Mutually exclusive with every and at.',
        ),
      ),
      at: Type.Optional(
        Type.Union([Type.String({ minLength: 1, pattern: '\\S' }), Type.Number()], {
          description:
            'Single check at a future Unix millisecond timestamp or date-time. Include a timezone offset; without one the host timezone applies. Mutually exclusive with every and after.',
        }),
      ),
      name: Type.Optional(nonblank('Natural-language reminder title.')),
    },
    { additionalProperties: false },
  ),
} as const satisfies ToolDefinition;

export function cronCommand(name: string, args: Record<string, unknown>, idField: string): string {
  if (name === 'cron_create') {
    const choices = [args.schedule, args.after, args.at].filter((value) => value !== undefined);
    if (choices.length !== 1) {
      throw markToolRejection(
        new Error('Provide exactly one of schedule, after or at.'),
        'validation',
      );
    }
    if (args.schedule === undefined && args.enabled !== undefined) {
      throw markToolRejection(
        new Error(
          'enabled is available for recurring creation. Use cron_update to pause a one-time task.',
        ),
        'validation',
      );
    }
    return args.schedule !== undefined ? 'cron create' : 'cron once';
  }
  if (name === 'cron_read') {
    if (args.view !== 'list' && !args[idField]) {
      throw markToolRejection(
        new Error(`${idField} is required for detail and runs.`),
        'validation',
      );
    }
    return args.view === 'runs'
      ? 'cron sessions'
      : args.view === 'detail'
        ? 'cron get'
        : 'cron list';
  }
  return name === 'cron_update' ? 'cron update' : 'cron delete';
}

export function cronToolFailure(
  name: string,
  message: string,
  code = 'CRON_INVALID_INPUT',
): ToolResult {
  const text = JSON.stringify({ ok: false, error: { code, message } });
  const result: ToolResult = {
    tool_name: name,
    text,
    content: [{ type: 'text', text }],
    isError: true,
  };
  return code === 'CRON_INVALID_INPUT' ? markToolRejection(result, 'validation') : result;
}

/** 自提醒只接受整除一小时的整分钟间隔，两端共用同一输入规则。 */
export function selfReminderIntervalMinutes(every: string): number | undefined {
  const match = /^(\d+)(m|h)$/.exec(every.trim());
  const minutes = match ? Number(match[1]) * (match[2] === 'h' ? 60 : 1) : 0;
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 && 60 % minutes === 0
    ? minutes
    : undefined;
}

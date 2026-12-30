import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  bindTool,
  markToolRejection,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type ToolImpl,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { createDefaultTokenEstimator } from '@mavis/context-manager';
import { z } from 'zod';

import { normalizeMavisCommand } from '../shared/mavis-operation-classifier.js';
import { serializeZodIssues } from '../shared/zod-issue-json.js';
import {
  CRON_CREATE_ME_REJECTED_MESSAGE,
  isCronDedicatedSessionTarget,
  isCronFixedSessionId,
  isMeSessionSentinel,
} from '../shared/cron-schedule-input.js';
import { LocalMavisToolDef, type LocalMavisToolInput } from './builtin-defs.js';
import {
  LOCAL_MAVIS_COMMANDS,
  LOCAL_CRON_COMMANDS,
  localMavisArchiveCall,
  mavisRecoveryInstruction,
  ptcMavisHelpOutput,
  ptcMavisRunCodeTool,
  type LocalMavisCommandName,
} from './local-mavis-commands.js';
import {
  BUNNY_MAVIS_COMMAND_HANDLERS,
  BUNNY_MAVIS_COMMAND_SCHEMAS,
  coordinatorSchedulePrompt,
  keepScheduleSpaceMarker,
  type BunnyMavisCommandName,
} from './local-mavis-bunny.js';
import { coordinatorMavisCommandRefusal } from './local-mavis-coordinator-text.js';
import {
  LocalMavisCronUnsupportedError,
  LocalMavisCronValidationError,
} from './local-mavis-cron-adapter.js';
import {
  failure,
  idString,
  LocalMavisRuntimeError,
  LocalMavisValidationError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireSessionAdapter,
  success,
  type LocalMavisCommandContext,
  type LocalMavisCommandHandler,
  type LocalMavisFailure,
  type LocalMavisOutput,
} from './local-mavis-shared.js';
import { sessionMessagesWindow } from './local-mavis-output-window.js';
import { projectSessionMessagesPage, sessionMessagesView } from './local-mavis-session-messages.js';
import { createDesktopOutputContinuation, isPtcChildCall } from './output-limit.js';
import { withDesktopCompletenessReport } from './ptc-result-projection.js';
import { toAgentRequestRef } from './subagent-roles.js';
import type {
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisMcpAdapter,
  LocalMavisSessionAdapter,
  LocalRuntimeToolContext,
} from './types.js';

export const DESKTOP_MANAGEMENT_MAX_TOKENS = 16_000;
const MAVIS_TOKEN_ESTIMATOR = createDefaultTokenEstimator();

const pageParamSchema = z.object({
  search: optionalString,
  offset: optionalNumber,
  limit: optionalNumber,
  include_primary: optionalBoolean,
});

const agentGetSchema = z.object({ agent_name: z.string().min(1) });
const agentCreateSchema = z
  .object({
    name: optionalString,
    display_name: optionalString,
    system_prompt: optionalString,
    persona: optionalString,
    description: optionalString,
    avatar: optionalString,
    default_workspace_dir: optionalString,
  })
  .refine((value) => Boolean(value.name?.trim()) || Boolean(value.display_name?.trim()), {
    message: 'agent create requires either `name` or `display_name`',
  });
const agentUpdateSchema = z.object({
  agent_name: z.string().min(1),
  new_name: optionalString,
  system_prompt: optionalString,
  persona: optionalString,
  description: optionalString,
  avatar: optionalString,
});
const agentDeleteSchema = z.object({ agent_name: z.string().min(1) });
const helpSchema = z.object({});

const activeHoursSchema = z
  .object({
    start: z.string().regex(/^\d{2}:\d{2}$/, 'start must be HH:MM 24h'),
    end: z.string().regex(/^\d{2}:\d{2}$/, 'end must be HH:MM 24h'),
  })
  .partial();

const cronSessionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('new') }).strict(),
  z.object({ mode: z.literal('sessionId'), session_id: idString }).strict(),
]);
const cronCreationSessionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('new') }).strict(),
  z.object({ mode: z.literal('sessionId'), session_id: idString.optional() }).strict(),
]);

const cronListSchema = z.object({
  agent_name: optionalString,
  cursor: optionalString,
  limit: optionalNumber,
});
const cronGetSchema = z.object({ cron_id: idString });
const cronExecutionFields = {
  project: z.string().optional(),
  model: z.string().optional(),
};
const cronResolveModelSchema = z.object({ model: z.string().trim().min(1) }).strict();
const cronCreateSchema = z
  .object({
    ...cronExecutionFields,
    space: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    agent_name: optionalString,
    cron_name: z.string().min(1),
    schedule: z.string().min(1),
    prompt: z.string().min(1),
    timezone: optionalString,
    active_hours: activeHoursSchema.optional(),
    session: cronCreationSessionSchema,
    enabled: optionalBoolean,
  })
  .strict()
  .superRefine(validateCronCreationOwnerInput);
const cronSelfSchema = z.object({
  ...cronExecutionFields,
  cron_name: optionalString,
  every: z.string().min(1),
  prompt: z.string().min(1),
  timezone: optionalString,
  quiet_on_skip: optionalBoolean,
  session_id: optionalString,
});
const cronOnceSchema = z
  .object({
    ...cronExecutionFields,
    space: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    agent_name: optionalString,
    cron_name: optionalString,
    after: optionalString,
    at: z.union([z.string().min(1), z.number()]).optional(),
    prompt: z.string().min(1),
    timezone: optionalString,
    session: cronCreationSessionSchema,
  })
  .strict()
  .superRefine(validateCronCreationOwnerInput);
const cronUpdateSchema = z
  .object({
    ...cronExecutionFields,
    cron_name: z.string().trim().min(1).optional(),
    cron_id: idString,
    schedule: optionalString,
    prompt: optionalString,
    timezone: optionalString,
    active_hours: activeHoursSchema.optional(),
    session: cronSessionSchema.optional(),
    enabled: optionalBoolean,
  })
  .superRefine((value, refinement) => {
    // `fixed` 只表达「创建专用会话」。重新指向已有任务不会创建会话,
    // 更新入口只接受真实会话 ID。
    if (value.session?.mode === 'sessionId' && isCronFixedSessionId(value.session.session_id)) {
      refinement.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['session', 'session_id'],
        message:
          '"fixed" is only accepted when creating a task; updating re-points the target to a real session ID',
      });
    }
  });
const cronDeleteSchema = z.object({ cron_id: idString });
const cronTriggerSchema = z.object({ cron_id: idString });
const cronSessionsSchema = z.object({
  cron_id: idString,
  cursor: optionalString,
  limit: optionalNumber,
});

const SESSION_SOURCES = ['local', 'ssh', 'rc', 'cloud'] as const;
const sessionReadSource = z.enum(SESSION_SOURCES).optional();
const deviceIdArg = idString.optional();
const sessionListSchema = z.union([
  z.object({
    mode: z.literal('peers'),
    session_id: idString,
  }),
  z.object({
    mode: z.literal('sessions').optional(),
    agent_name: optionalString,
    parent_session_id: optionalString,
    archive_filter: z.enum(['Unarchived', 'Archived']).optional(),
    cursor: optionalString,
    limit: optionalNumber,
    source: sessionReadSource,
    device_id: deviceIdArg,
  }),
]);
const sessionGetSchema = z.object({
  session_id: idString,
  source: sessionReadSource,
  device_id: deviceIdArg,
});
const sessionSendSchema = z
  .object({
    session_id: idString,
    content: z.string().trim().min(1, 'content must be a non-empty string'),
    // Remote targets only: a local target sends its answer back instead.
    sync: optionalBoolean,
    // ssh / rc / cloud deliver through SendRemoteMessage on the target's own runtime.
    source: sessionReadSource,
    device_id: deviceIdArg,
  })
  .strict();
const sessionUpdateSchema = z.object({
  session_id: idString,
  title: optionalString,
  archived: optionalBoolean,
  model: optionalString,
});
const sessionInterruptSchema = z.object({
  session_id: idString,
  turn_id: idString.optional(),
});
const sessionMessagesSchema = z.object({
  session_id: idString,
  source: sessionReadSource,
  device_id: deviceIdArg,
  limit: optionalNumber,
  before: optionalString,
  include_tool_outputs: optionalBoolean,
  // Values above SESSION_MESSAGES_MAX_OUTPUT_CHARS use the maximum.
  max_output_chars: z.number().int().positive().optional(),
  include_thinking: optionalBoolean,
  // The coordinator reads a long page in windows; every other Agent has it stripped.
  offset: optionalNumber,
});

const mcpTransportSchema = z.enum(['stdio', 'http', 'streamable-http', 'sse']);
const mcpStringMapSchema = z.record(z.string(), z.string());
const mcpListSchema = z.object({ search: optionalString }).strict();
const mcpGetSchema = z.object({ name: z.string().min(1) }).strict();
const mcpCreateSchema = z.discriminatedUnion('transport', [
  z
    .object({
      name: z.string().min(1),
      transport: z.literal('stdio'),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: mcpStringMapSchema.optional(),
      timeout_ms: z.number().int().positive().optional(),
      description: optionalString,
      enabled: optionalBoolean,
    })
    .strict(),
  z
    .object({
      name: z.string().min(1),
      transport: z.enum(['http', 'streamable-http', 'sse']),
      url: z.string().min(1),
      headers: mcpStringMapSchema.optional(),
      timeout_ms: z.number().int().positive().optional(),
      description: optionalString,
      enabled: optionalBoolean,
    })
    .strict(),
]);
const mcpUpdateSchema = z
  .object({
    name: z.string().min(1),
    transport: mcpTransportSchema.optional(),
    command: optionalString,
    url: optionalString,
    args: z.array(z.string()).optional(),
    env: mcpStringMapSchema.optional(),
    headers: mcpStringMapSchema.optional(),
    timeout_ms: z.union([z.number().int().positive(), z.null()]).optional(),
    description: z.union([z.string(), z.null()]).optional(),
    enabled: optionalBoolean,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at least one field must be updated' });
    }
    const hasStdioFields =
      value.command !== undefined || value.args !== undefined || value.env !== undefined;
    const hasRemoteFields = value.url !== undefined || value.headers !== undefined;
    if (hasStdioFields && hasRemoteFields) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'cannot mix stdio and remote fields' });
    }
    if (value.transport === 'stdio') {
      if (hasRemoteFields) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'stdio does not accept remote fields',
        });
      }
    } else if (value.transport !== undefined && hasStdioFields) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'remote does not accept stdio fields',
      });
    }
  });
const mcpDeleteSchema = z.object({ name: z.string().min(1) }).strict();

// `Record<LocalMavisCommandName, ...>` 让本表和 `LOCAL_MAVIS_COMMANDS` 词表
// 保持强同步：少一条或多一条命令都会直接编译失败。PTC 的 mavis_* 子工具从这里转出参数 schema。
export const LOCAL_MAVIS_COMMAND_SCHEMAS: Record<LocalMavisCommandName, z.ZodTypeAny> = {
  'agent list': pageParamSchema,
  'agent get': agentGetSchema,
  'agent create': agentCreateSchema,
  'agent update': agentUpdateSchema,
  'agent delete': agentDeleteSchema,
  'agent help': helpSchema,

  'cron list': cronListSchema,
  'cron get': cronGetSchema,
  'cron resolve-model': cronResolveModelSchema,
  'cron create': cronCreateSchema,
  'cron self': cronSelfSchema,
  'cron once': cronOnceSchema,
  'cron update': cronUpdateSchema,
  'cron delete': cronDeleteSchema,
  'cron trigger': cronTriggerSchema,
  'cron sessions': cronSessionsSchema,
  'cron help': helpSchema,

  'session list': sessionListSchema,
  'session get': sessionGetSchema,
  'session send': sessionSendSchema,
  'session update': sessionUpdateSchema,
  'session interrupt': sessionInterruptSchema,
  'session messages': sessionMessagesSchema,
  'session help': helpSchema,

  'mcp list': mcpListSchema,
  'mcp get': mcpGetSchema,
  'mcp create': mcpCreateSchema,
  'mcp update': mcpUpdateSchema,
  'mcp delete': mcpDeleteSchema,
  'mcp help': helpSchema,
};

const KNOWN_COMMANDS = [...LOCAL_MAVIS_COMMANDS, ...LOCAL_CRON_COMMANDS];

const HANDLERS: Record<LocalMavisCommandName, LocalMavisCommandHandler> = {
  'agent list': handleAgentList,
  'agent get': handleAgentGet,
  'agent create': handleAgentCreate,
  'agent update': handleAgentUpdate,
  'agent delete': handleAgentDelete,
  'agent help': handleAgentHelp,

  'cron list': handleCronList,
  'cron get': handleCronGet,
  'cron resolve-model': handleCronResolveModel,
  'cron create': handleCronCreate,
  'cron self': handleCronSelf,
  'cron once': handleCronOnce,
  'cron update': handleCronUpdate,
  'cron delete': handleCronDelete,
  'cron trigger': handleCronTrigger,
  'cron sessions': handleCronSessions,
  'cron help': handleCronHelp,

  'session list': handleSessionList,
  'session get': handleSessionGet,
  'session send': handleSessionSend,
  'session update': handleSessionUpdate,
  'session interrupt': handleSessionInterrupt,
  'session messages': handleSessionMessages,
  'session help': handleSessionHelp,

  'mcp list': handleMcpList,
  'mcp get': handleMcpGet,
  'mcp create': handleMcpCreate,
  'mcp update': handleMcpUpdate,
  'mcp delete': handleMcpDelete,
  'mcp help': handleMcpHelp,
};

/**
 * What `buildLocalMavisNamespacedTools` adds to the call it forwards: the tool
 * the model actually called. It is not part of the mavis schema and never
 * reaches validation; the executor reads it only so a truncated response tells
 * the model to call that tool again rather than the composite one it never saw.
 */
type ForwardedMavisCall = LocalMavisToolInput & { readonly callerToolName?: string };

@bindTool(LocalMavisToolDef)
export class LocalMavisTool implements ToolImpl<
  typeof LocalMavisToolDef.schema,
  LocalRuntimeToolContext
> {
  constructor(
    private readonly agentAdapter: LocalMavisAgentAdapter,
    private readonly cronAdapter?: LocalMavisCronAdapter,
    private readonly sessionAdapter?: LocalMavisSessionAdapter,
    private readonly mcpAdapter?: LocalMavisMcpAdapter,
  ) {}

  async execute(
    ctx: LocalRuntimeToolContext,
    input: LocalMavisToolInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const coordinator = isCoordinatorAgent(ctx.coordination);
    const command = normalizeCommand(input.command);
    const coordinatorRefusal = coordinator ? coordinatorMavisCommandRefusal(command) : undefined;
    if (coordinatorRefusal) return coordinatorRefusal;
    if (command === 'session create') return sessionCreateMoved(ctx, this.sessionAdapter);
    if (command === 'session delete') {
      // Deletion stays a user action. Answering here, before the unknown-command
      // branch, keeps the command out of the advertised vocabulary while still
      // telling the model what to do instead.
      const text = JSON.stringify({
        ok: false,
        command: 'session delete',
        error: {
          kind: 'validation',
          code: 'SESSION_DELETE_NOT_ALLOWED',
          message: `Deleting a session is reserved for the user. Ask the user to delete it in the app, or archive it with ${localMavisArchiveCall(ctx)}.`,
        },
      });
      return mavisRefusal(text);
    }
    if (command.startsWith('cron ')) {
      const text = JSON.stringify({
        ok: false,
        error: {
          code: 'CRON_TOOL_MOVED',
          message: isCronCallableInRunCode(ctx)
            ? 'Search for self_reminder, cron_create, cron_read, cron_update or cron_delete with tool_search, then call the chosen tool inside run_code, e.g. await tools.cron_read(args).'
            : 'Search for self_reminder, cron_create, cron_read, cron_update or cron_delete with tool_search, then call mcp_invoke.',
        },
      });
      return mavisRefusal(text);
    }
    const commands = LOCAL_MAVIS_COMMANDS;
    if (!(commands as readonly string[]).includes(command)) {
      const text = JSON.stringify({
        ok: false,
        command,
        error: {
          kind: 'validation',
          message: 'Unknown mavis command.',
          known_commands: commands,
        },
      });
      return mavisRefusal(text);
    }
    const output = await dispatchLocalMavis(
      {
        agentAdapter: this.agentAdapter,
        ...(this.cronAdapter ? { cronAdapter: this.cronAdapter } : {}),
        ...(this.sessionAdapter ? { sessionAdapter: this.sessionAdapter } : {}),
        ...(this.mcpAdapter ? { mcpAdapter: this.mcpAdapter } : {}),
        currentAgentName: ctx.agentName,
        ...(coordinator ? { currentCoordinator: true } : {}),
        currentSessionId: ctx.sessionId,
        currentTurnId: ctx.turnId,
        currentModel: currentLocalCronModel(ctx),
      },
      input.command,
      input.args,
      signal,
    );
    const text = JSON.stringify(ptcMavisHelpOutput(ctx, output), null, 2);
    // Only the coordinator reads a long messages page in windows; the offset is its argument.
    const offset =
      coordinator && output.ok && command === 'session messages' ? input.args?.offset : undefined;
    if (offset !== undefined) {
      return sessionMessagesWindow(
        text,
        offset,
        (window) => estimateMavisResultTokens(ctx, window, false),
        DESKTOP_MANAGEMENT_MAX_TOKENS,
      );
    }
    const historyOutput = JSON.parse(text) as Record<string, unknown>;
    const result: ToolResult = {
      tool_name: LocalMavisToolDef.name,
      text,
      content: [{ type: 'text', text }],
      details: { command: output.command, output: historyOutput },
      ...(output.ok ? {} : { isError: true }),
    };
    if (!output.ok && output.error.kind === 'validation') {
      markToolRejection(result, 'validation');
    }
    if (isPtcChildCall(ctx)) {
      // A run_code child gets the whole response in output and data; only the
      // program's return value reaches the model (see isPtcChildCall).
      const uncappedOutput =
        estimateMavisResultTokens(ctx, text, !output.ok) > DESKTOP_MANAGEMENT_MAX_TOKENS;
      return withDesktopCompletenessReport(LocalMavisToolDef.name, result, {
        data: historyOutput,
        ...(uncappedOutput ? { uncappedOutput } : {}),
      });
    }
    const callerToolName = (input as ForwardedMavisCall).callerToolName;
    // A namespaced caller is a run_code child under its own name; the legacy
    // mavis_* child name belongs to a call that arrived as the composite tool.
    const runCodeTool = callerToolName
      ? isCallableInRunCode(ctx, callerToolName)
        ? callerToolName
        : undefined
      : ptcMavisRunCodeTool(ctx, output.command);
    const recovery = mavisRecoveryInstruction(
      output.command,
      runCodeTool,
      coordinator,
      callerToolName,
    );
    const limited = limitMavisToolResult(ctx, result, output, {
      toolName: callerToolName ?? 'mavis',
      // The namespaced caller's own arguments are flat, so the args to keep
      // are the ones the model passed; the composite shape keeps command+args.
      preserveArgs: callerToolName ? Object.keys(input.args ?? {}) : ['command', 'args'],
      recovery,
    });
    const finish = (reported: ToolResult): ToolResult =>
      coordinator && output.ok && endsTurnAfterWrite(command, input.args)
        ? endTurn(reported)
        : reported;
    // PTC data is the object the text serializes; a head+tail preview cannot
    // be matched by a partial object, so a cut keeps only ok and command.
    const truncated = limited.text !== text;
    return finish(
      withDesktopCompletenessReport(LocalMavisToolDef.name, limited, {
        data: truncated ? { ok: output.ok, command: output.command } : historyOutput,
      }),
    );
  }
}

/** A command answered before dispatch; PTC data is the same object as the text. */
/** `session create` moved to session_create; a caller that may not create Sessions learns why. */
async function sessionCreateMoved(
  ctx: LocalRuntimeToolContext,
  sessionAdapter: LocalMavisSessionAdapter | undefined,
): Promise<ToolResult> {
  const refusal = ctx.sessionId
    ? await sessionAdapter?.sessionCreateRefusal?.(ctx.sessionId)
    : undefined;
  const text = JSON.stringify({
    ok: false,
    command: 'session create',
    error: {
      kind: 'validation',
      ...(refusal ?? {
        code: 'SESSION_CREATE_MOVED',
        message: isCallableInRunCode(ctx, 'session_create')
          ? 'Search for session_create with tool_search, then call it inside run_code, e.g. await tools.session_create(args).'
          : 'Search for session_create with tool_search, then call mcp_invoke.',
      }),
    },
  });
  return mavisRefusal(text);
}

/**
 * A coordinator's top-level `space context write` with `end_turn: true` ends the Turn
 * once the write succeeds, so writing context.md after the answer needs no closing reply.
 * Shared with the coordinator's own `bunny_task_space_context_write` tool, which runs the same
 * operation without passing through this executor.
 */
export function endsTurnAfterWrite(command: string, args: unknown): boolean {
  return (
    command === 'space context write' &&
    typeof args === 'object' &&
    args !== null &&
    Reflect.get(args, 'end_turn') === true
  );
}

/** Same marker as send_to_user's end_turn: the agent loop consumes `terminate`. */
export function endTurn(result: ToolResult): ToolResult {
  return {
    ...result,
    details: { ...result.details, [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true },
    terminate: true,
  };
}

/**
 * Bounds an already-built command result for the model and adds what a cut
 * needs: the truncation facts and the way to continue. Returns the result
 * unchanged when it fits, so a changed text means a cut. The mavis executor
 * reads it that way to choose its PTC data; the coordinator's own space tools
 * use it as is.
 */
export function limitMavisToolResult(
  ctx: LocalRuntimeToolContext,
  result: ToolResult,
  output: LocalMavisOutput,
  options: {
    readonly toolName: string;
    readonly preserveArgs: readonly string[];
    readonly recovery: string;
  },
): ToolResult {
  const limited = limitLocalManagementOutput(
    ctx,
    result.text,
    output,
    options.toolName,
    options.recovery,
  );
  if (!limited.truncated) return result;
  return {
    ...result,
    text: limited.text,
    content: [{ type: 'text', text: limited.text }],
    details: {
      ...(result.details ?? {}),
      desktop_output_truncation: {
        truncated: true,
        has_more: true,
        strategy: 'head_tail_tokens',
        original_estimated_tokens: limited.originalTokens,
        returned_estimated_tokens: limited.returnedTokens,
        max_tokens: DESKTOP_MANAGEMENT_MAX_TOKENS,
      },
      desktop_output_continuation: createDesktopOutputContinuation({
        continuation_hint: {
          tool: options.toolName,
          preserve_args: options.preserveArgs,
          instruction: options.recovery,
        },
      }),
    },
  };
}

function mavisRefusal(text: string): ToolResult {
  return markToolRejection(
    {
      tool_name: 'mavis',
      text,
      content: [{ type: 'text', text }],
      isError: true,
      programmatic: { data: JSON.parse(text) as Record<string, unknown> },
    },
    'validation',
  );
}

interface MavisTokenLimitResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalTokens: number;
  readonly returnedTokens: number;
}

export function limitLocalManagementOutput(
  ctx: LocalRuntimeToolContext,
  text: string,
  output: LocalMavisOutput,
  toolName = 'mavis',
  recoveryInstruction = mavisRecoveryInstruction(output.command),
): MavisTokenLimitResult {
  const originalTokens = estimateMavisResultTokens(ctx, text, !output.ok);
  if (originalTokens <= DESKTOP_MANAGEMENT_MAX_TOKENS) {
    return {
      text,
      truncated: false,
      originalTokens,
      returnedTokens: originalTokens,
    };
  }

  const notice =
    `\n\n[desktop ${toolName} output truncated: original_estimated_tokens=${originalTokens}; ` +
    `max_tokens=${DESKTOP_MANAGEMENT_MAX_TOKENS}; head+tail shown; ` +
    `if the omitted response is needed, ${recoveryInstruction}]\n\n`;
  const noticeOnly = notice.trim();
  let low = 0;
  let high = text.length;
  let bestText = noticeOnly;
  let bestTokens = estimateMavisResultTokens(ctx, bestText, !output.ok);

  while (low <= high) {
    const retainedUnits = Math.floor((low + high) / 2);
    const candidate = buildMavisHeadTailCandidate(text, retainedUnits, notice);
    const candidateTokens = estimateMavisResultTokens(ctx, candidate, !output.ok);
    if (candidateTokens <= DESKTOP_MANAGEMENT_MAX_TOKENS) {
      bestText = candidate;
      bestTokens = candidateTokens;
      low = retainedUnits + 1;
    } else {
      high = retainedUnits - 1;
    }
  }

  return {
    text: bestText,
    truncated: true,
    originalTokens,
    returnedTokens: bestTokens,
  };
}

function estimateMavisResultTokens(
  ctx: LocalRuntimeToolContext,
  text: string,
  isError: boolean,
): number {
  const message: AgentMessage = {
    role: 'toolResult',
    toolCallId: ctx.toolCallId ?? 'unknown-tool-call',
    toolName: LocalMavisToolDef.name,
    content: [{ type: 'text', text }],
    isError,
    timestamp: 0,
  };
  return MAVIS_TOKEN_ESTIMATOR.estimateMessage(message);
}

function buildMavisHeadTailCandidate(text: string, retainedUnits: number, notice: string): string {
  if (retainedUnits <= 0) return notice.trim();
  const headUnits = Math.ceil(retainedUnits / 2);
  const tailUnits = Math.floor(retainedUnits / 2);
  const head = safeSliceStart(text, headUnits).replace(/\s+$/u, '');
  const tail = safeSliceEnd(text, tailUnits).replace(/^\s+/u, '');
  if (!head && !tail) return notice.trim();
  if (!head) return `${notice}${tail}`.trim();
  if (!tail) return `${head}${notice}`.trim();
  return `${head}${notice}${tail}`.trim();
}

function safeSliceStart(text: string, maxUnits: number): string {
  let end = Math.min(text.length, Math.max(0, maxUnits));
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function safeSliceEnd(text: string, maxUnits: number): string {
  let start = Math.max(0, text.length - Math.max(0, maxUnits));
  if (start < text.length && isLowSurrogate(text.charCodeAt(start))) start += 1;
  return text.slice(start);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export async function dispatchLocalMavis(
  ctx: Omit<LocalMavisCommandContext, 'command'>,
  rawCommand: string,
  rawArgs: Record<string, unknown> | undefined,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const command = normalizeCommand(rawCommand);
  const sourceFailure = validateSessionSourceArgs(command, rawArgs);
  if (sourceFailure) return sourceFailure;
  if (!isKnownCommand(command, KNOWN_COMMANDS)) {
    if (command === 'help' || command.endsWith(' help')) {
      return failure(
        command,
        'validation',
        'Unknown help target. Valid help commands: agent help, cron help, session help, mcp help.',
        { valid_help_commands: ['agent help', 'cron help', 'session help', 'mcp help'] },
      );
    }
    return failure(
      command,
      'validation',
      `unknown command: ${JSON.stringify(rawCommand)}. Did you mean one of: ${suggestCommands(command, KNOWN_COMMANDS).join(', ')}?`,
      { known_commands: KNOWN_COMMANDS },
    );
  }

  // Answered before arg validation and before any other adapter lookup. A host
  // without a Cron adapter can never run these, so reporting a missing
  // `session_id` or an absent session service first would name the wrong cause.
  if (command.startsWith('cron ') && !ctx.cronAdapter) {
    return errorToFailure(command, cronUnsupportedHostError());
  }

  // `me` normally resolves to the current session, but that substitution would
  // silently bind a scheduled task to the conversation creating it. The creation
  // entry owns the decision, so it rejects the old alias on the raw arguments
  // before any substitution happens.
  if (
    (command === 'cron create' || command === 'cron once') &&
    isMeSessionSentinel(cronCreationSessionId(rawArgs))
  ) {
    return failure(command, 'validation', CRON_CREATE_ME_REJECTED_MESSAGE, {
      code: 'CRON_CREATE_ME_REJECTED',
    });
  }
  // `space` (the task space of a schedule) is the coordinator's own argument.
  if (
    (command === 'cron create' || command === 'cron once') &&
    rawArgs?.space !== undefined &&
    !ctx.currentCoordinator
  ) {
    return failure(command, 'validation', 'Unknown argument: space');
  }

  const schema = LOCAL_MAVIS_COMMAND_SCHEMAS[command];
  let substitutedArgs: Record<string, unknown>;
  try {
    substitutedArgs = substituteMe(rawArgs ?? {}, ctx.currentAgentName, ctx.currentSessionId);
  } catch (error) {
    if (error instanceof LocalMavisValidationError) {
      return failure(command, 'validation', error.message, error.details);
    }
    throw error;
  }
  const parsed = schema.safeParse(substitutedArgs);
  if (!parsed.success) {
    return failure(command, 'validation', formatZodError(parsed.error), {
      issues: serializeZodIssues(parsed.error.issues),
    });
  }

  try {
    return await HANDLERS[command]({ ...ctx, command }, parsed.data, signal);
  } catch (error) {
    return errorToFailure(command, error);
  }
}

/**
 * One of the coordinator's own operations, run by the top-level tool that
 * replaced its mavis subcommand (`local-bunny-space-tools.ts`). Same zod
 * schema, same handler and same failure shape as the dispatcher above, with
 * only the coordinator's command table.
 */
export async function dispatchBunnyCommand(
  ctx: Omit<LocalMavisCommandContext, 'command'>,
  command: BunnyMavisCommandName,
  rawArgs: Record<string, unknown> | undefined,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const parsed = BUNNY_MAVIS_COMMAND_SCHEMAS[command].safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return failure(command, 'validation', formatZodError(parsed.error), {
      issues: serializeZodIssues(parsed.error.issues),
    });
  }
  try {
    return await BUNNY_MAVIS_COMMAND_HANDLERS[command]({ ...ctx, command }, parsed.data, signal);
  } catch (error) {
    return errorToFailure(command, error);
  }
}

async function handleAgentList(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof pageParamSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const response = await ctx.agentAdapter.listAgents(
    {
      include: 'identity,persona,system_prompt',
      ...(args.search ? { search: args.search } : {}),
      ...(args.offset !== undefined ? { offset: args.offset } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      excludePrimary: args.include_primary !== true,
    },
    signal,
  );
  return success(ctx.command, {
    ...response,
    ...(response.agents
      ? {
          agents: response.agents.map((agent) => {
            const requestRef = toAgentRequestRef(agent);
            return requestRef === undefined ? agent : { ...agent, requestRef };
          }),
        }
      : {}),
  });
}

async function handleAgentGet(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof agentGetSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const name = await resolveAgentReadName(ctx, args.agent_name, signal);
  return success(
    ctx.command,
    await ctx.agentAdapter.getAgent({ name, include: 'identity,persona,system_prompt' }, signal),
  );
}

async function handleAgentCreate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof agentCreateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const displayName = args.display_name?.trim() || args.name?.trim();
  const response = await ctx.agentAdapter.createAgent(
    {
      ...(args.name?.trim() ? { name: args.name.trim() } : {}),
      ...(displayName ? { displayName } : {}),
      ...(Object.hasOwn(args, 'persona') ? { persona: args.persona } : {}),
      ...(Object.hasOwn(args, 'system_prompt') ? { systemPrompt: args.system_prompt } : {}),
      ...(Object.hasOwn(args, 'description') ? { description: args.description } : {}),
      // An omitted avatar is defaulted at the Runtime create boundary, so every
      // entry point shares one policy; this tool only forwards an explicit value.
      ...(Object.hasOwn(args, 'avatar') ? { avatar: args.avatar } : {}),
      ...(Object.hasOwn(args, 'default_workspace_dir')
        ? { defaultWorkspaceDir: args.default_workspace_dir }
        : {}),
    },
    signal,
  );
  return success(ctx.command, response);
}

async function handleAgentUpdate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof agentUpdateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const name = await resolveAgentExactName(ctx, args.agent_name, signal);
  const response = await ctx.agentAdapter.updateAgent(
    {
      name,
      ...(Object.hasOwn(args, 'new_name') ? { displayName: args.new_name } : {}),
      ...(Object.hasOwn(args, 'persona') ? { persona: args.persona } : {}),
      ...(Object.hasOwn(args, 'system_prompt') ? { systemPrompt: args.system_prompt } : {}),
      ...(Object.hasOwn(args, 'description') ? { description: args.description } : {}),
      ...(Object.hasOwn(args, 'avatar') ? { avatar: args.avatar } : {}),
    },
    signal,
  );
  return success(ctx.command, response);
}

async function handleAgentDelete(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof agentDeleteSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const name = await resolveAgentExactName(ctx, args.agent_name, signal);
  return success(ctx.command, await ctx.agentAdapter.deleteAgent({ name }, signal));
}

async function handleAgentHelp(ctx: LocalMavisCommandContext): Promise<LocalMavisOutput> {
  return success(ctx.command, {
    group: 'agent',
    summary: 'Manage local desktop Mavis agents through the internal local-runtime agent service.',
    commands: [
      {
        command: 'agent list',
        summary: 'List local agents; use each row requestRef for agent_name.',
        args: ['search?', 'offset?', 'limit?', 'include_primary?'],
        examples: ['mavis({ command: "agent list", args: { limit: 20 } })'],
      },
      {
        command: 'agent get',
        summary:
          'Get one local agent by built-in target or roster requestRef; agent:<stable-name> selects an exact manual/custom colliding name.',
        args: ['agent_name'],
        examples: ['mavis({ command: "agent get", args: { agent_name: "me" } })'],
      },
      {
        command: 'agent create',
        summary: 'Create a local agent and root session. Provide name or display_name.',
        args: [
          'name?',
          'display_name?',
          'system_prompt?',
          'persona?',
          'description?',
          'avatar?',
          'default_workspace_dir?',
        ],
        examples: [
          'mavis({ command: "agent create", args: { display_name: "Researcher" } })',
          'mavis({ command: "agent create", args: { name: "researcher", system_prompt: "Help with research." } })',
        ],
      },
      {
        command: 'agent update',
        summary: 'Patch identity, persona, or system prompt fields for a local agent.',
        args: ['agent_name', 'new_name?', 'system_prompt?', 'persona?', 'description?', 'avatar?'],
        examples: [
          'mavis({ command: "agent update", args: { agent_name: "researcher", new_name: "Research Lead" } })',
        ],
      },
      {
        command: 'agent delete',
        summary: 'Delete a local non-built-in agent.',
        args: ['agent_name'],
        examples: ['mavis({ command: "agent delete", args: { agent_name: "researcher" } })'],
      },
    ],
  });
}

async function handleCronList(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronListSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const adapter = requireCronAdapter(ctx);
  const agentName = args.agent_name
    ? await resolveAgentReadName(ctx, args.agent_name, signal)
    : undefined;
  return success(
    ctx.command,
    await adapter.listCrons(
      {
        ...(agentName ? { agentName } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      },
      signal,
    ),
  );
}

async function handleCronGet(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronGetSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const response = await requireCronAdapter(ctx).getCron({ cronId: args.cron_id }, signal);
  if (!response.task) {
    return failure(ctx.command, 'local_runtime', 'cron task not found', { cron_id: args.cron_id });
  }
  return success(ctx.command, response);
}

async function handleCronResolveModel(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronResolveModelSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const resolveModel = requireCronModelResolver(ctx);
  return success(
    ctx.command,
    await resolveModel(
      {
        model: args.model,
        ...(ctx.currentSessionId ? { sessionId: ctx.currentSessionId } : {}),
      },
      signal,
    ),
  );
}

async function handleCronCreate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronCreateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const session = toAdapterCronCreationSession(ctx, args.session);
  const agentName = await resolveCronCreationAgentName(ctx, args.agent_name, session, signal);
  const project = await resolveCronCreationProject(ctx, args.project, signal);
  const model = args.model ?? ctx.currentModel;
  return success(
    ctx.command,
    await requireCronAdapter(ctx).createCron(
      {
        agentName,
        cronName: args.cron_name,
        schedule: args.schedule,
        ...cronExecutionConfig(args),
        prompt: coordinatorSchedulePrompt(ctx, agentName, args.prompt, args.space),
        ...(args.timezone ? { timezone: args.timezone } : {}),
        ...(args.active_hours ? { activeHours: args.active_hours } : {}),
        session,
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(project === undefined ? {} : { project }),
        ...(model === undefined ? {} : { model }),
      },
      signal,
    ),
  );
}

async function resolveCronCreationProject(
  ctx: LocalMavisCommandContext,
  explicitProject: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (explicitProject !== undefined) return explicitProject;
  if (!ctx.currentSessionId || !ctx.sessionAdapter) return undefined;

  const response = await ctx.sessionAdapter.getSession({ sessionId: ctx.currentSessionId }, signal);
  const session = response.session;
  if (session?.isDefaultWorkspace !== false) return undefined;
  return session.workspaceDir?.trim() || undefined;
}

async function handleCronSelf(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronSelfSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const sessionId = args.session_id ?? ctx.currentSessionId;
  if (!sessionId) {
    return failure(ctx.command, 'validation', 'cron self requires `session_id` outside a session', {
      missing: 'session_id',
    });
  }
  const agentName = await resolveCronTargetAgentName(ctx, sessionId, signal);
  const model = args.model ?? ctx.currentModel;
  return success(
    ctx.command,
    await requireCronAdapter(ctx).createSelfReminder(
      {
        agentName,
        sessionId,
        every: args.every,
        ...cronExecutionConfig(args),
        prompt: args.prompt,
        ...(args.cron_name ? { cronName: args.cron_name } : {}),
        ...(args.timezone ? { timezone: args.timezone } : {}),
        ...(args.quiet_on_skip !== undefined ? { quietOnSkip: args.quiet_on_skip } : {}),
        ...(args.project === undefined ? {} : { project: args.project }),
        ...(model === undefined ? {} : { model }),
      },
      signal,
    ),
  );
}

async function handleCronOnce(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronOnceSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const session = toAdapterCronCreationSession(ctx, args.session);
  const agentName = await resolveCronCreationAgentName(ctx, args.agent_name, session, signal);
  const project = await resolveCronCreationProject(ctx, args.project, signal);
  const model = args.model ?? ctx.currentModel;
  return success(
    ctx.command,
    await requireCronAdapter(ctx).createOnceCron(
      {
        agentName,
        ...(args.cron_name ? { cronName: args.cron_name } : {}),
        ...(args.after ? { after: args.after } : {}),
        ...cronExecutionConfig(args),
        ...(args.at !== undefined ? { at: args.at } : {}),
        prompt: coordinatorSchedulePrompt(ctx, agentName, args.prompt, args.space),
        ...(args.timezone ? { timezone: args.timezone } : {}),
        session,
        ...(project === undefined ? {} : { project }),
        ...(model === undefined ? {} : { model }),
      },
      signal,
    ),
  );
}

export function currentLocalCronModel(ctx: LocalRuntimeToolContext): string | undefined {
  const provider = ctx.parentAgentConfig?.model?.provider?.trim();
  const modelId = ctx.parentAgentConfig?.model?.model_id?.trim();
  if (!provider || !modelId) return undefined;
  return `${provider}/${modelId}`;
}

/**
 * True when this Turn runs with programmatic tool calling (PTC) and the
 * on-demand cron tools are run_code children. There mcp_invoke does not route
 * them, so recovery text that says "call mcp_invoke" would send the model into
 * a failed call. The PTC executor answers only for this Turn's run_code
 * children, so ordinary Turns keep their original wording.
 */
export function isCronCallableInRunCode(ctx: LocalRuntimeToolContext): boolean {
  return isCallableInRunCode(ctx, 'cron_read');
}

/** Same check for one on-demand tool, such as session_create. */
function isCallableInRunCode(ctx: LocalRuntimeToolContext, toolName: string): boolean {
  return ctx.ptcExecutor?.getToolExecutionMode(toolName) !== undefined;
}

async function handleCronUpdate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronUpdateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const adapter = requireCronAdapter(ctx);
  const session = args.session ? toAdapterCronSession(ctx, args.session) : undefined;
  if (session?.mode === 'sessionId') {
    await validateCronUpdateTargetOwner(ctx, adapter, args.cron_id, session.sessionId, signal);
  }
  const prompt =
    args.prompt === undefined
      ? undefined
      : await keepScheduleSpaceMarker(adapter, args.cron_id, args.prompt, signal);
  return success(
    ctx.command,
    await adapter.updateCron(
      {
        cronId: args.cron_id,
        ...(args.schedule !== undefined ? { schedule: args.schedule } : {}),
        ...(args.cron_name === undefined ? {} : { cronName: args.cron_name }),
        ...cronExecutionConfig(args),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
        ...(args.active_hours ? { activeHours: args.active_hours } : {}),
        ...(session ? { session } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      },
      signal,
    ),
  );
}

function cronExecutionConfig(args: { project?: string; model?: string }) {
  return {
    ...(args.project === undefined ? {} : { project: args.project }),
    ...(args.model === undefined ? {} : { model: args.model }),
  };
}

async function handleCronDelete(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronDeleteSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireCronAdapter(ctx).deleteCron({ cronId: args.cron_id }, signal),
  );
}

async function handleCronTrigger(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronTriggerSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireCronAdapter(ctx).triggerCron({ cronId: args.cron_id }, signal),
  );
}

async function handleCronSessions(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof cronSessionsSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireCronAdapter(ctx).listCronSessions(
      {
        cronId: args.cron_id,
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      },
      signal,
    ),
  );
}

async function handleCronHelp(ctx: LocalMavisCommandContext): Promise<LocalMavisOutput> {
  return success(ctx.command, {
    group: 'cron',
    summary: 'Manage local desktop scheduled tasks through LocalCronRuntime.',
    commands: [
      {
        command: 'cron list',
        args: ['agent_name?', 'cursor?', 'limit?'],
        examples: ['mavis({ command: "cron list", args: { agent_name: "me" } })'],
      },
      { command: 'cron get', args: ['cron_id'] },
      {
        command: 'cron resolve-model',
        summary: 'Resolve user-authored model text against the live model catalog without writing.',
        args: ['model'],
      },
      {
        command: 'cron create',
        summary:
          'Create recurrence requested by the user. It remains active until disabled or deleted.',
        args: [
          'agent_name (required for session.mode=new and for a dedicated conversation)',
          'cron_name',
          'schedule',
          'prompt',
          'timezone?',
          'active_hours?',
          'session (session_id:"fixed" gives the task its own reused conversation)',
          'enabled?',
          'model?',
        ],
      },
      {
        command: 'cron self',
        summary:
          'Periodically re-check external state with no completion signal; state when to report and delete it.',
        args: [
          'cron_name?',
          'every',
          'prompt',
          'timezone?',
          'quiet_on_skip?',
          'session_id?',
          'model?',
        ],
        examples: [
          'mavis({ command: "cron self", args: { cron_name: "Check CI", every: "5m", prompt: "Check CI. Running: exit quietly. Passed: report and delete this cron. Failed: summarize and delete this cron." } })',
        ],
      },
      {
        command: 'cron once',
        summary:
          'Schedule one future turn. Default to a new session with agent_name. Use sessionId with "fixed" and agent_name for a dedicated conversation, or with a real session ID when the user explicitly requests an existing conversation; then omit agent_name.',
        args: [
          'agent_name (required for session.mode=new and for a dedicated conversation)',
          'cron_name?',
          'after?',
          'at?',
          'prompt',
          'timezone?',
          'session (session_id:"fixed" gives the task its own reused conversation)',
          'model?',
        ],
        examples: [
          'mavis({ command: "cron once", args: { after: "10m", prompt: "Remind the user to review the draft.", agent_name: "me", session: { mode: "new" } } })',
        ],
      },
      {
        command: 'cron update',
        args: [
          'cron_id',
          'schedule?',
          'prompt?',
          'timezone?',
          'active_hours?',
          'session?',
          'enabled?',
        ],
      },
      { command: 'cron delete', args: ['cron_id'] },
      {
        command: 'cron trigger',
        summary: 'Create one persisted manual run and return its run_id.',
        args: ['cron_id'],
      },
      {
        command: 'cron sessions',
        summary:
          'List Cron history. V2 adapters return Runs; legacy adapters preserve Session records. Deleting a V2 Definition does not delete its Runs.',
        args: ['cron_id', 'cursor?', 'limit?'],
      },
    ],
  });
}

async function handleSessionList(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof sessionListSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const adapter = requireSessionAdapter(ctx);
  if (args.mode === 'peers') {
    const sessionId = resolveSessionId(ctx, args.session_id);
    const current = await adapter.getSession({ sessionId }, signal);
    return success(
      ctx.command,
      await adapter.listSessions({ agentName: current.session?.agentName, limit: 100 }, signal),
    );
  }

  if (args.source && args.source !== 'local') {
    // Remote agent names belong to the remote host; they are passed through as written.
    const remoteAgentName = args.agent_name?.trim();
    return success(
      ctx.command,
      await adapter.listSessions(
        {
          source: args.source,
          ...(args.device_id ? { deviceId: args.device_id } : {}),
          ...(remoteAgentName ? { agentName: remoteAgentName } : {}),
          ...(args.cursor ? { cursor: args.cursor } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
        signal,
      ),
    );
  }
  const agentName = args.agent_name
    ? await resolveAgentReadName(ctx, args.agent_name, signal)
    : undefined;
  return success(
    ctx.command,
    await adapter.listSessions(
      {
        ...(agentName ? { agentName } : {}),
        ...(args.parent_session_id
          ? { parentSessionId: resolveSessionId(ctx, args.parent_session_id) }
          : {}),
        ...(args.archive_filter ? { archiveFilter: args.archive_filter } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      },
      signal,
    ),
  );
}

async function handleSessionGet(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof sessionGetSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const sessionId = resolveSessionId(ctx, args.session_id);
  const response = await requireSessionAdapter(ctx).getSession(
    {
      sessionId,
      ...(args.source ? { source: args.source } : {}),
      ...(args.device_id ? { deviceId: args.device_id } : {}),
    },
    signal,
  );
  if (!response.session) {
    return failure(ctx.command, 'local_runtime', 'session not found', { session_id: sessionId });
  }
  return success(ctx.command, response);
}

async function handleSessionSend(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof sessionSendSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  if (!ctx.currentSessionId) {
    return failure(
      ctx.command,
      'validation',
      'session send requires a caller session in the runtime context',
      { missing: 'caller_session_id' },
    );
  }
  const sessionId = resolveSessionId(ctx, args.session_id);
  return success(
    ctx.command,
    await requireSessionAdapter(ctx).sendSession(
      {
        callerSessionId: ctx.currentSessionId,
        // The caller Turn lets the runtime attribute a new round it starts in a
        // sub-session to that Turn (Goal token accounting).
        ...(ctx.currentTurnId ? { callerTurnId: ctx.currentTurnId } : {}),
        sessionId,
        content: args.content,
        // Passed only when the caller set it, so the adapter owns the default.
        ...(Object.hasOwn(args, 'sync') ? { sync: args.sync } : {}),
        ...(args.source ? { source: args.source } : {}),
        ...(args.device_id ? { deviceId: args.device_id } : {}),
      },
      signal,
    ),
  );
}

async function handleSessionUpdate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof sessionUpdateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const sessionId = resolveSessionId(ctx, args.session_id);
  return success(
    ctx.command,
    await requireSessionAdapter(ctx).updateSession(
      {
        ...(ctx.currentSessionId ? { callerSessionId: ctx.currentSessionId } : {}),
        sessionId,
        ...(Object.hasOwn(args, 'title') ? { title: args.title } : {}),
        ...(Object.hasOwn(args, 'archived') ? { archived: args.archived } : {}),
        ...(Object.hasOwn(args, 'model') ? { model: args.model } : {}),
      },
      signal,
    ),
  );
}

async function handleSessionInterrupt(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof sessionInterruptSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  if (!ctx.currentSessionId) {
    return failure(ctx.command, 'validation', 'session interrupt requires a caller session', {
      code: 'SESSION_INTERRUPT_NO_CALLER',
    });
  }
  // The Turn making this call cannot stop itself through a tool: the result
  // would land in the Turn being torn down. The user stops it from the UI.
  if (isMeSentinel(args.session_id) || args.session_id === ctx.currentSessionId) {
    return failure(
      ctx.command,
      'validation',
      'A session cannot interrupt itself. Ask the user to stop it from the app.',
      { code: 'SESSION_INTERRUPT_SELF', session_id: ctx.currentSessionId },
    );
  }
  return success(
    ctx.command,
    await requireSessionAdapter(ctx).interruptSession(
      {
        callerSessionId: ctx.currentSessionId,
        sessionId: args.session_id,
        ...(args.turn_id ? { turnId: args.turn_id } : {}),
      },
      signal,
    ),
  );
}

async function handleSessionMessages(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof sessionMessagesSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const sessionId = resolveSessionId(ctx, args.session_id);
  const view = sessionMessagesView(args);
  const page = await requireSessionAdapter(ctx).listMessages(
    {
      sessionId,
      ...(args.source ? { source: args.source } : {}),
      ...(args.device_id ? { deviceId: args.device_id } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      ...(args.before ? { before: args.before } : {}),
      view,
      ...(ctx.currentSessionId ? { callerSessionId: ctx.currentSessionId } : {}),
    },
    signal,
  );
  // Projected here, before the caller serializes and token-counts the response,
  // so a stored multi-megabyte tool result is never copied whole.
  return success(ctx.command, projectSessionMessagesPage(page, view));
}

const SESSION_HELP = {
  group: 'session',
  summary:
    'Read and manage desktop Mavis sessions. list/get/messages/send also reach sessions on SSH projects (ssh), devices this desktop controls with Remote Control (rc) and the cloud (cloud); every other command works on local sessions only.',
  commands: [
    {
      command: 'session list',
      args: [
        'agent_name?',
        'parent_session_id? (local only)',
        'archive_filter? (local only)',
        'cursor?',
        'limit?',
        'source? (local|ssh|rc|cloud; default local)',
        'device_id? (ssh|rc)',
      ],
      summary:
        "ssh/rc without device_id lists every connected device; limit applies per device, each row carries device_id, and devices reports each device and its paging. Page one device with device_id + cursor. rc lists only the Mavis sidebar sessions of each controlled device, so agent_name is not accepted for rc; rc pages follow the device's project order (sessions sorted by activity within a page), so rows are not newest first across pages. cloud lists one agent: the account Mavis agent unless agent_name names a cloud agent (cloud agent names are the numeric agentName values in cloud rows).",
    },
    {
      command: 'session get',
      args: ['session_id', 'source? (local|ssh|rc|cloud; default local)', 'device_id? (ssh|rc)'],
      summary:
        'ssh/rc find the device holding session_id. When the same ID exists on several devices, the error lists candidates; pass one device_id.',
    },
    {
      command: 'session send',
      args: [
        'session_id',
        'content',
        'sync? (ssh|rc|cloud only; default false)',
        'source? (local|ssh|rc|cloud; default local)',
        'device_id? (ssh|rc)',
      ],
      summary:
        'Deliver a message to an existing unarchived session. Returns as soon as the message is admitted: an idle local session starts a turn with it, a busy one reads it in the turn already running. A local session that answers sends its answer back to you as a cross-session message; do not poll for it. ssh / rc / cloud targets are on another device: they receive the message as from this session but cannot send back, so read their reply with sync: true or with session messages (same source). A remote sync wait gives up after 10 minutes and returns the ACK. The cloud answers started or steered only.',
      examples: [
        'mavis({ command: "session send", args: { session_id: "mvs_target", content: "Continue with the follow-up requirement." } })',
        'mavis({ command: "session send", args: { session_id: "mvs_target", content: "What did you conclude?" } })',
        'mavis({ command: "session send", args: { session_id: "mvs_remote", source: "ssh", content: "Run the tests on the server and report.", sync: true } })',
      ],
    },
    {
      command: 'session update',
      args: ['session_id', 'title?', 'archived?', 'model?'],
    },
    {
      command: 'session interrupt',
      args: ['session_id', 'turn_id?'],
      summary:
        "Stop the target session's current turn and keep the session. Queued messages still run afterwards; background work and the goal are untouched. Returns outcome aborted or not_running. Cannot target the calling session.",
      examples: ['mavis({ command: "session interrupt", args: { session_id: "mvs_target" } })'],
    },
    {
      command: 'session messages',
      args: [
        'session_id',
        'source? (local|ssh|rc|cloud; default local)',
        'device_id? (ssh|rc)',
        'limit? (ssh/rc/cloud default 20, max 100)',
        'before?',
        'include_tool_outputs? (default false)',
        'max_output_chars? (default 2000, max 20000)',
        'include_thinking? (default false)',
      ],
      summary:
        'Message text is returned in full. Each tool call is summarized as tool_name, tool_call_id, status, parent_tool_call_id (the run_code that made a child call), args_preview (first 200 characters), args_chars and result_chars, without its result; thinking and usage statistics are omitted. include_tool_outputs: true returns args and result instead, include_thinking: true adds thinking_content, each cut to max_output_chars with *_truncated: true when cut.',
    },
  ],
};

async function handleSessionHelp(ctx: LocalMavisCommandContext): Promise<LocalMavisOutput> {
  return success(ctx.command, SESSION_HELP);
}

async function handleMcpList(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof mcpListSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireMcpAdapter(ctx).listServers(
      { ...(args.search ? { search: args.search } : {}) },
      signal,
    ),
  );
}

async function handleMcpGet(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof mcpGetSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  const response = await requireMcpAdapter(ctx).getServer({ name: args.name }, signal);
  if (!response.server) {
    return failure(ctx.command, 'local_runtime', 'MCP server not found', {
      status: 404,
      code: 'MCP_SERVER_NOT_FOUND',
    });
  }
  return success(ctx.command, response);
}

async function handleMcpCreate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof mcpCreateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireMcpAdapter(ctx).createServer(
      {
        name: args.name,
        transport: args.transport,
        ...(args.transport === 'stdio'
          ? {
              command: args.command,
              ...(args.args ? { args: args.args } : {}),
              ...(args.env ? { env: args.env } : {}),
            }
          : {
              url: args.url,
              ...(args.headers ? { headers: args.headers } : {}),
            }),
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      },
      signal,
    ),
  );
}

async function handleMcpUpdate(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof mcpUpdateSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireMcpAdapter(ctx).updateServer(
      {
        name: args.name,
        ...(args.transport !== undefined ? { transport: args.transport } : {}),
        ...(args.command !== undefined ? { command: args.command } : {}),
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(args.args !== undefined ? { args: args.args } : {}),
        ...(args.env !== undefined ? { env: args.env } : {}),
        ...(args.headers !== undefined ? { headers: args.headers } : {}),
        ...(Object.hasOwn(args, 'timeout_ms') ? { timeoutMs: args.timeout_ms } : {}),
        ...(Object.hasOwn(args, 'description') ? { description: args.description } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      },
      signal,
    ),
  );
}

async function handleMcpDelete(
  ctx: LocalMavisCommandContext,
  args: z.infer<typeof mcpDeleteSchema>,
  signal?: AbortSignal,
): Promise<LocalMavisOutput> {
  return success(
    ctx.command,
    await requireMcpAdapter(ctx).deleteServer({ name: args.name }, signal),
  );
}

async function handleMcpHelp(ctx: LocalMavisCommandContext): Promise<LocalMavisOutput> {
  return success(ctx.command, {
    group: 'mcp',
    summary:
      'Manage current-profile MCP server settings. Secret values are accepted for writes but never returned.',
    commands: [
      { command: 'mcp list', args: ['search?'] },
      { command: 'mcp get', args: ['name'] },
      {
        command: 'mcp create',
        summary:
          'stdio requires command; remote transports require url. Do not mix stdio and remote fields.',
        args: [
          'name',
          'transport',
          'command?|url?',
          'args?',
          'env?',
          'headers?',
          'timeout_ms?',
          'description?',
          'enabled?',
        ],
      },
      {
        command: 'mcp update',
        summary: 'Provide name and at least one changed field. Do not mix stdio and remote fields.',
        args: [
          'name',
          'transport?',
          'command?|url?',
          'args?',
          'env?',
          'headers?',
          'timeout_ms?',
          'description?',
          'enabled?',
        ],
      },
      { command: 'mcp delete', args: ['name'] },
    ],
  });
}

/**
 * Not a misconfiguration and not a startup failure: this runtime host has no
 * Scheduler at all. The previous "is not configured" wording sent agents off
 * probing ports, config.yaml and processes for a service that was never meant
 * to exist here.
 */
function cronUnsupportedHostError(): LocalMavisRuntimeError {
  return new LocalMavisRuntimeError(
    'Scheduled tasks are not supported on this runtime host. Cron is a desktop-app capability; ' +
      'do not retry, probe the runtime, or look for a service to start. ' +
      'Track the pending work in this conversation and ask the user to check back instead.',
    {
      code: 'CRON_UNSUPPORTED_HOST',
      status: 501,
    },
  );
}

function requireCronAdapter(ctx: LocalMavisCommandContext): LocalMavisCronAdapter {
  if (!ctx.cronAdapter) throw cronUnsupportedHostError();
  return ctx.cronAdapter;
}

function requireCronModelResolver(
  ctx: LocalMavisCommandContext,
): NonNullable<LocalMavisCronAdapter['resolveModel']> {
  const adapter = requireCronAdapter(ctx);
  if (!adapter.resolveModel) {
    throw new LocalMavisRuntimeError(
      'Cron model resolution is not supported on this legacy runtime host.',
      {
        code: 'CRON_MODEL_RESOLUTION_UNAVAILABLE',
        status: 501,
      },
    );
  }
  return adapter.resolveModel.bind(adapter);
}

function requireMcpAdapter(ctx: LocalMavisCommandContext): LocalMavisMcpAdapter {
  if (!ctx.mcpAdapter) {
    throw new LocalMavisRuntimeError('Local MCP settings service is not configured', {
      code: 'MCP_SETTINGS_UNAVAILABLE',
      status: 503,
    });
  }
  return ctx.mcpAdapter;
}

function toAdapterCronSession(
  ctx: LocalMavisCommandContext,
  session: z.infer<typeof cronSessionSchema>,
): { mode: 'new' } | { mode: 'sessionId'; sessionId: string } {
  if (session.mode === 'new') return { mode: 'new' };
  return { mode: 'sessionId', sessionId: resolveSessionId(ctx, session.session_id) };
}

function toAdapterCronCreationSession(
  ctx: LocalMavisCommandContext,
  session: z.infer<typeof cronCreationSessionSchema>,
): { mode: 'new' } | { mode: 'sessionId'; sessionId?: string } {
  if (session.mode === 'new') return { mode: 'new' };
  // `fixed` is a creation-only sentinel for a dedicated conversation. The
  // runtime already binds a missing target on the first run, so translate it
  // into the same pending shape the desktop UI sends and never persist the
  // literal or resolve it as a session.
  const { session_id: sessionId } = session;
  if (sessionId === undefined || isCronFixedSessionId(sessionId)) {
    return { mode: 'sessionId' };
  }
  return { mode: 'sessionId', sessionId: resolveSessionId(ctx, sessionId) };
}

function validateCronCreationOwnerInput(
  value: {
    agent_name?: string;
    session: z.infer<typeof cronCreationSessionSchema>;
  },
  refinement: z.RefinementCtx,
): void {
  if (value.session.mode === 'new' || !isBoundCronCreationSession(value.session)) {
    if (!value.agent_name?.trim()) {
      refinement.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agent_name'],
        message: 'agent_name is required when creating a new target session',
      });
    }
    return;
  }
  if (value.agent_name !== undefined) {
    refinement.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['agent_name'],
      message: 'agent_name must be omitted when session.mode=sessionId',
    });
  }
}

/** 只有真实会话 ID 才是已绑定目标；`fixed` 与缺 ID 都要求 `agent_name`。 */
function isBoundCronCreationSession(session: z.infer<typeof cronCreationSessionSchema>): boolean {
  return session.mode === 'sessionId' && !isCronDedicatedSessionTarget(session);
}

async function resolveCronCreationAgentName(
  ctx: LocalMavisCommandContext,
  rawAgentName: string | undefined,
  session: { mode: 'new' } | { mode: 'sessionId'; sessionId?: string },
  signal?: AbortSignal,
): Promise<string> {
  if (session.mode === 'sessionId' && session.sessionId !== undefined) {
    return resolveCronTargetAgentName(ctx, session.sessionId, signal);
  }
  if (!rawAgentName) {
    throw new LocalMavisValidationError(
      'agent_name is required when creating a new target session',
    );
  }
  return resolveAgentWriteName(ctx, rawAgentName, signal);
}

async function resolveCronTargetAgentName(
  ctx: LocalMavisCommandContext,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await requireSessionAdapter(ctx).getSession({ sessionId }, signal);
  const session = response.session;
  if (!session) {
    throw new LocalMavisValidationError(`cron target session not found: ${sessionId}`, {
      code: 'CRON_SESSION_TARGET_NOT_FOUND',
      session_id: sessionId,
    });
  }
  if (session.archived) {
    throw new LocalMavisValidationError(`cron target session is archived: ${sessionId}`, {
      code: 'CRON_SESSION_TARGET_ARCHIVED',
      session_id: sessionId,
    });
  }
  const agentName = session.agentName?.trim();
  if (!agentName) {
    throw new LocalMavisValidationError(`cron target session has no agent owner: ${sessionId}`, {
      code: 'CRON_SESSION_TARGET_AGENT_MISSING',
      session_id: sessionId,
    });
  }
  try {
    const owner = await ctx.agentAdapter.getAgent({ name: agentName, include: 'identity' }, signal);
    if (owner.agent?.name) return agentName;
  } catch (error) {
    if (!isLocalRuntimeNotFound(error)) throw error;
  }
  throw new LocalMavisValidationError(`cron target session agent not found: ${agentName}`, {
    code: 'CRON_SESSION_TARGET_AGENT_NOT_FOUND',
    session_id: sessionId,
    agent_name: agentName,
  });
}

async function validateCronUpdateTargetOwner(
  ctx: LocalMavisCommandContext,
  adapter: LocalMavisCronAdapter,
  cronId: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  const current = await adapter.getCron({ cronId }, signal);
  if (!current.task) {
    throw new LocalMavisValidationError(`cron task not found: ${cronId}`, {
      code: 'CRON_NOT_FOUND',
      cron_id: cronId,
    });
  }
  const targetAgentName = await resolveCronTargetAgentName(ctx, sessionId, signal);
  const cronAgentName = current.task.agentName?.trim();
  if (!cronAgentName) {
    throw new LocalMavisValidationError(`cron task has no agent owner: ${cronId}`, {
      code: 'CRON_AGENT_MISSING',
      cron_id: cronId,
    });
  }
  const [resolvedCronAgentName, resolvedTargetAgentName] = await Promise.all([
    resolveAgentWriteName(ctx, cronAgentName, signal),
    resolveAgentWriteName(ctx, targetAgentName, signal),
  ]);
  if (resolvedCronAgentName !== resolvedTargetAgentName) {
    throw new LocalMavisValidationError(
      `cron target session belongs to agent ${JSON.stringify(targetAgentName)}, expected ${JSON.stringify(cronAgentName)}`,
      {
        code: 'CRON_SESSION_TARGET_AGENT_MISMATCH',
        cron_id: cronId,
        session_id: sessionId,
      },
    );
  }
}

function resolveSessionId(ctx: LocalMavisCommandContext, rawSessionId: string): string {
  if (!isMeSentinel(rawSessionId)) return rawSessionId;
  if (!ctx.currentSessionId) {
    throw new LocalMavisValidationError(
      'cannot resolve "me" placeholder for session_id: runtime context has no sessionId',
      { session_id: rawSessionId, reason: 'missing_current_session' },
    );
  }
  return ctx.currentSessionId;
}

async function resolveAgentReadName(
  ctx: LocalMavisCommandContext,
  rawName: string,
  signal?: AbortSignal,
): Promise<string> {
  const name = rawName.trim();
  if (isMeSentinel(name)) {
    if (!ctx.currentAgentName) {
      throw new LocalMavisValidationError(
        'cannot resolve "me" placeholder for agent_name: runtime context has no agentName',
        { agent_name: rawName, reason: 'missing_current_agent' },
      );
    }
    return ctx.currentAgentName;
  }
  return (await ctx.agentAdapter.resolveAgentReadScope(name, signal)).canonicalName;
}

async function resolveAgentWriteName(
  ctx: LocalMavisCommandContext,
  rawName: string,
  signal?: AbortSignal,
): Promise<string> {
  const name = rawName.trim();
  if (isMeSentinel(name)) {
    if (!ctx.currentAgentName) {
      throw new LocalMavisValidationError(
        'cannot resolve "me" placeholder for agent_name: runtime context has no agentName',
        { agent_name: rawName, reason: 'missing_current_agent' },
      );
    }
    return ctx.currentAgentName;
  }
  return ctx.agentAdapter.resolveAgentWriteTarget(name, signal);
}

async function resolveAgentExactName(
  ctx: LocalMavisCommandContext,
  rawName: string,
  signal?: AbortSignal,
): Promise<string> {
  const name = rawName.trim();
  if (isMeSentinel(name)) {
    if (!ctx.currentAgentName) {
      throw new LocalMavisValidationError(
        'cannot resolve "me" placeholder for agent_name: runtime context has no agentName',
        { agent_name: rawName, reason: 'missing_current_agent' },
      );
    }
    return ctx.currentAgentName;
  }
  return ctx.agentAdapter.requireExactAgentKey(name, signal);
}

const SESSION_SOURCE_COMMANDS = new Set([
  'session list',
  'session get',
  'session messages',
  'session send',
]);

/**
 * Source and device checks that must run on the raw arguments: before `me`
 * substitution, and before a command could quietly read the local copy of a
 * remote request.
 */
function validateSessionSourceArgs(
  command: string,
  rawArgs: Record<string, unknown> | undefined,
): LocalMavisFailure | undefined {
  const source = rawArgs?.source;
  const deviceId = rawArgs?.device_id;
  if (source === undefined && deviceId === undefined) return undefined;
  if (!SESSION_SOURCE_COMMANDS.has(command)) {
    return failure(
      command,
      'validation',
      'source and device_id are supported only for session list/get/messages/send',
    );
  }
  if (source !== undefined && !(SESSION_SOURCES as readonly unknown[]).includes(source)) {
    return failure(command, 'validation', 'source must be one of local, ssh, rc, cloud');
  }
  if (deviceId !== undefined && source !== 'ssh' && source !== 'rc') {
    return failure(command, 'validation', 'device_id requires source ssh or rc');
  }
  if (source === undefined || source === 'local') return undefined;
  if (isMeSentinel(rawArgs?.session_id)) {
    return failure(
      command,
      'validation',
      'Reads and sends to ssh, rc or cloud require an explicit session_id, not me',
    );
  }
  if (command !== 'session list') return undefined;
  if (rawArgs?.mode === 'peers') {
    return failure(command, 'validation', 'peers mode lists local sessions only');
  }
  for (const field of ['parent_session_id', 'archive_filter'] as const) {
    if (rawArgs?.[field] !== undefined) {
      return failure(command, 'validation', `${field} is supported only for local session list`);
    }
  }
  if (isMeSentinel(rawArgs?.agent_name)) {
    return failure(
      command,
      'validation',
      'agent_name "me" names a local agent; pass the remote agent name or omit it',
    );
  }
  if (source !== 'cloud' && rawArgs?.cursor !== undefined && deviceId === undefined) {
    return failure(
      command,
      'validation',
      'cursor pages one device; pass the device_id the cursor came from',
    );
  }
  return undefined;
}

function substituteMe(
  value: Record<string, unknown>,
  currentAgentName: string | undefined,
  currentSessionId: string | undefined,
) {
  return substituteMeValue(value, currentAgentName, currentSessionId, '') as Record<
    string,
    unknown
  >;
}

function substituteMeValue(
  value: unknown,
  currentAgentName: string | undefined,
  currentSessionId: string | undefined,
  path: string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      substituteMeValue(item, currentAgentName, currentSessionId, `${path}[${idx}]`),
    );
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const childPath = path ? `${path}.${key}` : key;
    if (key === 'agent_name') {
      // Agent-name sentinel resolution is intentionally left to the explicit
      // read/write/exact seam; replacing it here would erase persisted-owner
      // exact semantics for `me` before the seam can see it.
      out[key] = raw;
      continue;
    }
    if ((key === 'session_id' || key === 'parent_session_id') && isMeSentinel(raw)) {
      if (!currentSessionId) {
        throw new LocalMavisValidationError(
          `cannot resolve "me" placeholder for ${childPath}: runtime context has no sessionId`,
          { field: childPath, reason: 'missing_current_session' },
        );
      }
      out[key] = currentSessionId;
      continue;
    }
    out[key] = substituteMeValue(raw, currentAgentName, currentSessionId, childPath);
  }
  return out;
}

function isMeSentinel(value: unknown): boolean {
  return isMeSessionSentinel(value);
}

/** 读取创建入口的原始 `session.session_id`，供替换与校验之前的判定使用。 */
function cronCreationSessionId(rawArgs: Record<string, unknown> | undefined): unknown {
  const session = rawArgs?.session;
  if (!session || typeof session !== 'object') return undefined;
  return (session as { session_id?: unknown }).session_id;
}

const INPUT_CONDITION_ERROR_CODES = new Set([
  'ASSIGNMENT_INVALID_WORKLINE',
  'ASSIGNMENT_NESTED_TASK',
  'ASSIGNMENT_TAKEOVER_CROSS_RUNTIME',
  'RUNTIME_CAPABILITY_MISSING',
  'ASSIGNMENT_TASK_TO_BUNNY',
  'WORKLINE_ALREADY_EXISTS',
  'SESSION_UPDATE_INVALID_FIELD',
  'SESSION_INTERRUPT_SELF',
  'SESSION_INTERRUPT_TURN_MISMATCH',
  'SESSION_CREATE_NO_CALLER',
  'SESSION_CREATE_INVALID_CONTENT',
  'SESSION_CREATE_UNKNOWN_AGENT',
  'SESSION_CREATE_INVALID_WORKSPACE',
  'SESSION_CREATE_INVALID_LOCATION',
  'SESSION_CREATE_INVALID_ARGUMENT',
  'SESSION_CREATE_UNKNOWN_PROJECT',
  'SESSION_CREATE_MODEL_UNRESOLVED',
  'SESSION_ID_AMBIGUOUS',
  'INVALID_DEVICE_ID',
  'REMOTE_DEVICE_NOT_FOUND',
  'INVALID_PAGE_SIZE',
  'INVALID_CURSOR',
  'RC_AGENT_UNSUPPORTED',
]);

/**
 * Kind for a session error code. Input and precondition codes are validation;
 * an admission failure is validation only when the same input would fail again.
 * Everything else is a runtime failure. Status is not consulted.
 */
export function sessionCommandErrorKind(
  code: string,
  reason?: string,
): 'validation' | 'local_runtime' {
  if (code === 'SESSION_CREATE_ADMISSION_FAILED') {
    return reason === 'invalid-input' ? 'validation' : 'local_runtime';
  }
  return INPUT_CONDITION_ERROR_CODES.has(code) ? 'validation' : 'local_runtime';
}

function errorToFailure(command: string, error: unknown): LocalMavisFailure {
  if (error instanceof LocalMavisValidationError) {
    return failure(command, 'validation', error.message, error.details);
  }
  if (error instanceof LocalMavisCronUnsupportedError) {
    return failure(command, 'validation', error.message, {
      code: error.code,
      parameter: error.parameter,
    });
  }
  if (error instanceof LocalMavisCronValidationError) {
    return failure(command, 'validation', error.message, { code: error.code });
  }
  if (error instanceof LocalMavisRuntimeError) {
    return failure(command, 'local_runtime', error.message, {
      status: error.status,
      code: error.code,
    });
  }
  // Checked before the runtime-error shape: a DOMException AbortError carries a
  // numeric `code` (20) that would otherwise read as a runtime failure.
  if (isCancellation(error)) return failure(command, 'unknown', 'aborted', { aborted: true });
  if (isLocalRuntimeError(error)) {
    // These codes name bad input or a precondition, even though the runtime
    // reports them with a status. Everything else with a status stays a runtime failure.
    const kind = sessionCommandErrorKind(error.code ?? '', error.reason);
    return failure(command, kind, error.message, {
      status: error.status,
      code: error.code,
      ...(error.sessionId ? { session_id: error.sessionId } : {}),
      ...(error.turnId ? { turn_id: error.turnId } : {}),
      ...(error.requestedTurnId ? { requested_turn_id: error.requestedTurnId } : {}),
      ...(error.reason ? { reason: error.reason } : {}),
      ...(error.field ? { field: error.field } : {}),
      ...(error.worklineId ? { workline_id: error.worklineId } : {}),
      // Only details a host marks as model-facing reach the output, under their own key.
      ...(isPlainRecord(error.modelDetails) ? { details: error.modelDetails } : {}),
    });
  }
  if (error instanceof Error) {
    return failure(command, 'unknown', error.message, { name: error.name });
  }
  return failure(command, 'unknown', String(error));
}

/** An AbortError; one with a string code is a runtime error that names its own cause. */
function isCancellation(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'AbortError' &&
    typeof (error as { code?: unknown }).code !== 'string'
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isLocalRuntimeError(error: unknown): error is Error & {
  status?: number;
  code?: string;
  /** Model-facing structured details, e.g. candidate devices for an ambiguous session ID; output as `error.details`. */
  modelDetails?: unknown;
  sessionId?: string;
  turnId?: string;
  requestedTurnId?: string;
  worklineId?: string;
  reason?: string;
  field?: string;
} {
  return error instanceof Error && ('status' in error || 'code' in error);
}

function isLocalRuntimeNotFound(error: unknown): boolean {
  return isLocalRuntimeError(error) && (error.status === 404 || error.code === 'AGENT_NOT_FOUND');
}

function normalizeCommand(raw: string): string {
  return normalizeMavisCommand(raw);
}

function isKnownCommand(
  command: string,
  knownCommands: readonly LocalMavisCommandName[],
): command is LocalMavisCommandName {
  return (knownCommands as readonly string[]).includes(command);
}

function suggestCommands(unknown: string, knownCommands: readonly string[]): string[] {
  const scored = knownCommands.map((name) => ({ name, score: sharedPrefixLen(name, unknown) }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 5).map((item) => item.name);
}

function sharedPrefixLen(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i += 1;
  return i;
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length ? issue.path.join('.') : '<root>';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

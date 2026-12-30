import {
  defineRuntimeTool,
  type ToolResult,
  withProgrammaticResult,
} from '@mavis/agent-core/tools';
import {
  isCoordinatorAgent,
  schedulesTargetMainConversation,
} from '@mavis/shared/agent-coordination';
import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  cronCommand,
  cronToolDefinitions,
  cronToolFailure,
  LocalSelfReminderToolDef,
} from '../cron/tool-defs.js';
import {
  DESKTOP_MANAGEMENT_MAX_TOKENS,
  currentLocalCronModel,
  dispatchLocalMavis,
  isCronCallableInRunCode,
  limitLocalManagementOutput,
} from './local-mavis.js';
import { createdTaskOriginChannel } from './local-assignment-tools.js';
import { withDesktopCompletenessReport } from './ptc-result-projection.js';
import type {
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisSessionAdapter,
  LocalRuntimeTool,
  LocalRuntimeToolContext,
} from './types.js';

export function buildLocalCronTools(deps: {
  agentAdapter: LocalMavisAgentAdapter;
  cronAdapter: LocalMavisCronAdapter;
  sessionAdapter?: LocalMavisSessionAdapter;
  workspaceRoot: string;
}): LocalRuntimeTool[] {
  const crud = cronToolDefinitions('cron_id').map(
    (def) =>
      defineRuntimeTool<TSchema, LocalRuntimeToolContext>({
        ...def,
        execute: async (ctx, input: Record<string, unknown>, signal): Promise<ToolResult> => {
          try {
            const command = cronCommand(def.name, input, 'cron_id');
            const { view: _view, ...args } = input;
            // Never use truthiness here: the string "false" must pause, not resume.
            if (args.enabled === 'true' || args.enabled === 'false') {
              args.enabled = args.enabled === 'true';
            }
            // A coordinator whose schedules target its main conversation (Bunny) always wakes
            // its own current main conversation, never another Agent or a fresh session; the
            // runtime resolves the main conversation at fire time.
            if (
              def.name === 'cron_create' &&
              ctx.agentName &&
              schedulesTargetMainConversation(ctx.coordination)
            ) {
              args.agent_name = ctx.agentName;
              args.session = { mode: 'sessionId' };
            }
            if (def.name === 'cron_create' && typeof args.model === 'string') {
              const resolution = await deps.cronAdapter.resolveModel?.(
                { model: args.model, sessionId: ctx.sessionId },
                signal,
              );
              if (!resolution || resolution.kind !== 'resolved') {
                const text = JSON.stringify({
                  ok: false,
                  error: {
                    code: 'CRON_MODEL_RESOLUTION_REQUIRED',
                    ...(resolution ?? { kind: 'not_found' }),
                  },
                });
                return {
                  tool_name: def.name,
                  text,
                  content: [{ type: 'text', text }],
                  isError: true,
                };
              }
              args.model = resolution.model;
            }
            const output = await dispatchLocalMavis(
              {
                agentAdapter: deps.agentAdapter,
                cronAdapter: deps.cronAdapter,
                sessionAdapter: deps.sessionAdapter,
                currentAgentName: ctx.agentName,
                ...(isCoordinatorAgent(ctx.coordination) ? { currentCoordinator: true } : {}),
                currentSessionId: ctx.sessionId,
                currentModel: currentLocalCronModel(ctx),
              },
              command,
              args,
              signal,
            );
            if (def.name === 'cron_create' && output.ok)
              await recordScheduleOrigin(deps.cronAdapter, ctx, createdCronId(output));
            const recovery = isCronCallableInRunCode(ctx)
              ? 'Call tools.cron_read again inside run_code with a smaller limit or exact task ID. Do not repeat successful creation or updates.'
              : 'Use mcp_invoke with cron_read and a smaller limit or exact task ID. Do not repeat successful creation or updates.';
            const limited = limitLocalManagementOutput(
              ctx,
              JSON.stringify(output),
              output,
              def.name,
              recovery,
            );
            const text = limited.text;
            return {
              tool_name: def.name,
              text,
              content: [{ type: 'text', text }],
              details: {
                command,
                output,
                ...(limited.truncated
                  ? {
                      desktop_output_truncation: {
                        truncated: true,
                        has_more: true,
                        strategy: 'head_tail_tokens',
                        original_estimated_tokens: limited.originalTokens,
                        returned_estimated_tokens: limited.returnedTokens,
                        max_tokens: DESKTOP_MANAGEMENT_MAX_TOKENS,
                      },
                    }
                  : {}),
              },
              ...(output.ok ? {} : { isError: true }),
              // Same rule as mavis: the whole object, or only ok and command after a cut.
              programmatic: {
                data: limited.truncated
                  ? { ok: output.ok, command: output.command }
                  : (JSON.parse(JSON.stringify(output)) as Record<string, unknown>),
              },
            };
          } catch (error) {
            return cronToolFailure(
              def.name,
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      }) as LocalRuntimeTool,
  );
  return [
    ...crud,
    defineRuntimeTool<typeof LocalSelfReminderToolDef.schema, LocalRuntimeToolContext>({
      ...LocalSelfReminderToolDef,
      execute: async (ctx, args, signal) => {
        if (!Value.Check(LocalSelfReminderToolDef.schema, args))
          return selfReminderFailure('Invalid self_reminder arguments.');
        const adapter = deps.cronAdapter;
        try {
          let response: Record<string, unknown>;
          if (args.action === 'cancel') {
            if (args.delay_seconds !== undefined || args.prompt !== undefined)
              return selfReminderFailure('cancel accepts only action.');
            if (!adapter.cancelSelfReminder)
              return selfReminderFailure(
                'Self reminders are unavailable on this host.',
                'SELF_REMINDER_UNAVAILABLE',
              );
            response = await adapter.cancelSelfReminder({ sessionId: ctx.sessionId }, signal);
          } else {
            if (!args.prompt?.trim()) return selfReminderFailure('prompt is required for set.');
            if (args.delay_seconds === undefined)
              return selfReminderFailure('delay_seconds is required for set.');
            if (!ctx.agentName || !ctx.toolCallId || !ctx.turnId)
              return selfReminderFailure(
                'Current agent and complete creation provenance are required.',
              );
            if (!adapter.setSelfReminder)
              return selfReminderFailure(
                'Self reminders are unavailable on this host.',
                'SELF_REMINDER_UNAVAILABLE',
              );
            response = await adapter.setSelfReminder(
              {
                sessionId: ctx.sessionId,
                turnId: ctx.turnId,
                toolCallId: ctx.toolCallId,
                agentName: ctx.agentName,
                model: currentLocalCronModel(ctx),
                project: deps.workspaceRoot,
                prompt: args.prompt,
                delaySeconds: args.delay_seconds,
              },
              signal,
            );
            const reminderId: unknown = response.reminder_id;
            if (typeof reminderId === 'string')
              await recordScheduleOrigin(adapter, ctx, reminderId);
          }
          const text = JSON.stringify({ ok: true, response });
          return withDesktopCompletenessReport(
            'self_reminder',
            {
              tool_name: 'self_reminder',
              text,
              content: [{ type: 'text', text }],
              details: { output: { ok: true, response } },
            },
            { data: { ok: true, response } },
          );
        } catch (error) {
          return selfReminderFailure(
            error instanceof Error ? error.message : String(error),
            error instanceof Error && 'code' in error && typeof error.code === 'string'
              ? error.code
              : 'SELF_REMINDER_FAILED',
          );
        }
      },
    }) as LocalRuntimeTool,
  ];
}

/**
 * A schedule a main-conversation Agent (Bunny) creates from an IM chat — or during a task
 * report/verdict Turn answering an IM chat (MCT-202612-HYU5XS0Z) — keeps that chat's
 * address, so each run's final reply also goes back there. Best-effort: a failure only
 * keeps the runs on the desktop and never changes the creation result.
 */
async function recordScheduleOrigin(
  adapter: LocalMavisCronAdapter,
  ctx: LocalRuntimeToolContext,
  cronId: string | undefined,
): Promise<void> {
  if (!cronId || !ctx.agentName || !adapter.recordScheduleOrigin) return;
  if (!schedulesTargetMainConversation(ctx.coordination)) return;
  const originChannel = createdTaskOriginChannel(ctx);
  if (!originChannel) return;
  try {
    await adapter.recordScheduleOrigin({ cronId, agentName: ctx.agentName, originChannel });
  } catch {
    // The schedule exists either way; only its IM reply is lost.
  }
}

function createdCronId(output: { readonly response?: unknown }): string | undefined {
  const response = output.response;
  if (typeof response !== 'object' || response === null) return undefined;
  const task: unknown = Reflect.get(response, 'task');
  if (typeof task !== 'object' || task === null) return undefined;
  const cronId: unknown = Reflect.get(task, 'cronId');
  return typeof cronId === 'string' && cronId ? cronId : undefined;
}

/** PTC failures of self_reminder keep only the outcome; the reason is r.error. */
function selfReminderFailure(message: string, code?: string): ToolResult {
  return withProgrammaticResult(cronToolFailure('self_reminder', message, code), {
    data: { ok: false },
  });
}

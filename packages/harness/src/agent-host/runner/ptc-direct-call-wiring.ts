/**
 * PTC direct-call wiring for a Turn's tool config: the run_code children the
 * model called by their real name. Split out of `local-agent-turn-runner.ts`
 * for the layout budget; the runner still owns attempt ordering and the safety
 * writer.
 *
 * The non-PTC Tool Search `directCall` wiring lives in
 * `policy/deferred-tool-direct-call-policy.ts`, which also chains the two
 * resolvers.
 */
import type { PiTurnRunnerOptions, RunTurnInput } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import type {
  LocalRuntimeTurnRunnerInput,
  LocalRuntimeTurnToolContext,
} from '../execution/executor.js';
import { legacyMavisToolRefusal } from './policy/mavis-moved-refusal.js';
import { ptcMcpInvokeRefusalTool } from '../assembly/local-turn-tool-ptc/ptc-unavailable-tools.js';
import {
  prepareDirectCallArguments,
  withDirectCallArguments,
} from './ptc/direct-call-arguments.js';
import {
  createDirectCallReminder,
  type DirectCallReminder,
} from './ptc/direct-call-reminder.js';

type PiRunTurnInput = RunTurnInput<LocalRuntimeTurnToolContext>;

/**
 * PTC-Turn wiring for direct calls of run_code children: the resolver, and the reminder
 * hook placed after every other after-tool hook so it ends the final result. Empty when
 * the Turn has no PTC.
 */
export function directPtcChildCallWiring(
  input: LocalRuntimeTurnRunnerInput,
  ptcTools: readonly RuntimeTool[] | undefined,
  context: LocalRuntimeTurnToolContext,
  metrics: PiTurnRunnerOptions['metricsClient'],
): {
  readonly input: Pick<PiRunTurnInput, 'hooks'>;
  readonly toolConfig: Pick<PiRunTurnInput['toolConfig'], 'ptcTools' | 'resolveMissingTool'>;
} {
  if (!ptcTools)
    return {
      input: {},
      toolConfig: {
        resolveMissingTool: (toolCall) =>
          legacyMavisToolRefusal(toolCall.name, metrics, context.coordination),
      },
    };
  const reminder = createDirectCallReminder((fields) => {
    writePtcDirectCallEvent(context, 'ptc hidden tool reminder', fields);
    context.ptcObserver?.directCallSettled(fields.tool, fields.tool_call_id, fields.appended);
  });
  return {
    input: {
      hooks: {
        ...input.hooks,
        afterToolCallHook: [...(input.hooks?.afterToolCallHook ?? []), reminder.afterToolCall],
      },
    },
    toolConfig: {
      ptcTools,
      resolveMissingTool: (toolCall) =>
        resolveDirectPtcChildTool(toolCall, ptcTools, context, { reminder, metrics }),
    },
  };
}

/**
 * A run_code child the model called directly although the top-level catalog omits it runs
 * as that native tool, as it would with PTC off, after the argument repair in
 * `ptc/direct-call-arguments.ts`; the last such call of a reply gets the reminder of
 * `ptc/direct-call-reminder.ts`. The events name the tool, the call, whether the repair
 * changed the arguments and whether the reminder was appended, never argument values or content.
 */
function resolveDirectPtcChildTool(
  toolCall: { readonly id: string; readonly name: string; readonly arguments: unknown },
  childTools: readonly RuntimeTool[],
  context: LocalRuntimeTurnToolContext,
  deps: {
    readonly reminder: DirectCallReminder;
    readonly metrics: PiTurnRunnerOptions['metricsClient'];
  },
): RuntimeTool | undefined {
  const { reminder, metrics } = deps;
  const tool = childTools.find((candidate) => candidate.def.name === toolCall.name);
  if (!tool) {
    // The composite `mavis` is in no Desktop catalog, so a top-level legacy
    // `mavis({ command })` call lands here with no tool. Answer it exactly as the
    // non-PTC resolver does: the moved refusal names the tool that replaced the
    // command, and a coordinator reads the assignment tool to use instead. Pi's
    // missing-tool error names neither.
    const legacy = legacyMavisToolRefusal(toolCall.name, metrics, context.coordination);
    if (legacy) {
      writePtcDirectCallEvent(context, 'ptc mavis called directly', {
        tool: toolCall.name,
        tool_call_id: toolCall.id,
      });
      return legacy;
    }
    // A PTC Turn has no gateway, so the other name left without a tool here is
    // answered with where its targets went instead of Pi's missing-tool error.
    if (toolCall.name !== 'mcp_invoke') return undefined;
    writePtcDirectCallEvent(context, 'ptc mcp_invoke called directly', {
      tool: toolCall.name,
      tool_call_id: toolCall.id,
    });
    return ptcMcpInvokeRefusalTool();
  }
  const call = { tool: toolCall.name, tool_call_id: toolCall.id };
  writePtcDirectCallEvent(context, 'ptc hidden tool called directly', call);
  let prepared: { readonly repaired: boolean; readonly valid: boolean };
  try {
    prepared = prepareDirectCallArguments(tool, toolCall.arguments);
  } catch {
    // The tool's own preparation threw; Pi reports that error when it prepares the call.
    prepared = { repaired: false, valid: false };
  }
  writePtcDirectCallEvent(context, 'ptc hidden tool arguments prepared', {
    ...call,
    repaired: prepared.repaired,
    valid: prepared.valid,
  });
  // Before noteResolved: an invalid call is settled (and logged) inside it.
  context.ptcObserver?.directCallResolved(toolCall.id, prepared.valid);
  reminder.noteResolved(toolCall, prepared.valid);
  return withDirectCallArguments(tool);
}

function writePtcDirectCallEvent(
  context: LocalRuntimeTurnToolContext,
  event: string,
  fields: Readonly<Record<string, unknown>>,
): void {
  try {
    context.ptcLogger?.info?.(
      { session_id: context.sessionId, turn_id: context.turnId, ...fields },
      event,
    );
  } catch {
    // Diagnostics must not change the tool call.
  }
}

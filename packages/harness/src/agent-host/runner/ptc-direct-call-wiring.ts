/**
 * PTC direct-call wiring for a Turn's tool config: the names a PTC Turn's
 * catalog keeps out of the top level are answered, never run. Split out of
 * `local-agent-turn-runner.ts` for the layout budget; the runner still owns
 * attempt ordering and the safety writer.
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
import {
  ptcHiddenToolRefusalTool,
  ptcMcpInvokeRefusalTool,
} from '../assembly/local-turn-tool-ptc/ptc-unavailable-tools.js';

type PiRunTurnInput = RunTurnInput<LocalRuntimeTurnToolContext>;

/**
 * PTC-Turn wiring for direct calls of run_code children: every name the
 * catalog keeps inside run_code is answered with a refusal that names the
 * program call form and runs nothing. Empty hooks: a refused call needs no
 * after-tool reminder, because the result already says the call did not run.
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
  return {
    input: {},
    toolConfig: {
      ptcTools,
      resolveMissingTool: (toolCall) =>
        resolveDirectPtcChildTool(toolCall, ptcTools, context, metrics),
    },
  };
}

/**
 * The top-level catalog is the only place that says which names this Turn
 * offers, so a child it omits is not a tool here: the call gets an error result
 * naming the run_code form and nothing runs. Running it as the native tool
 * instead made an invalid call succeed, and the successes it left in the
 * context outweighed any reminder to use run_code afterwards. Events name the
 * tool and the call only, never arguments or content.
 */
function resolveDirectPtcChildTool(
  toolCall: { readonly id: string; readonly name: string; readonly arguments: unknown },
  childTools: readonly RuntimeTool[],
  context: LocalRuntimeTurnToolContext,
  metrics: PiTurnRunnerOptions['metricsClient'],
): RuntimeTool | undefined {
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
  writePtcDirectCallEvent(context, 'ptc hidden tool called directly', {
    tool: toolCall.name,
    tool_call_id: toolCall.id,
  });
  context.ptcObserver?.directCallRefused(toolCall.name);
  return ptcHiddenToolRefusalTool(toolCall.name);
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

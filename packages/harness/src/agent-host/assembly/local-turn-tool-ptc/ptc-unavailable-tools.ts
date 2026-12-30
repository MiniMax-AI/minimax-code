/**
 * What a PTC Turn answers for a name it offers no tool for inside run_code.
 * Each refusal replaces QuickJS's "not a function", which names neither the
 * tool nor what to do instead, and each is a hidden child: callable, never
 * listed in the SDK, the reminder or `Object.keys(tools)`.
 */

import type { RuntimeTool, ToolResult } from '@mavis/agent-core/tools';
import { createMcpInvokeTool } from '@mavis/agent-tools/mcp-disclosure';
import {
  coordinatorHiddenToolNames,
  coordinatorHiddenToolRefusal,
} from '@mavis/agent-tools/namespaced-tools';

import type { LocalRuntimeTurnToolContext } from '../../execution/contracts.js';

/**
 * Arguments these refusals never read: they are about the name, and a call
 * that never ran has no arguments worth validating. The mcp_invoke schema is
 * borrowed as the permissive one — every property optional, extra properties
 * allowed — so whatever the model sent for the name it reached for still
 * validates and still reads the refusal instead of an argument error. Reusing
 * a real schema keeps this module inside the agent-host import boundary,
 * which admits no schema library.
 */
const REFUSAL_ARGUMENTS = createMcpInvokeTool(new Map()).def.schema;

/**
 * There is no mcp_invoke on a PTC Turn: Tool Search hands the model a
 * definition, and the tool behind it is called by its own name inside the
 * program. The same wording answers a top-level `mcp_invoke` call.
 */
export const PTC_MCP_INVOKE_UNAVAILABLE_MESSAGE = [
  'This turn has no mcp_invoke.',
  'A tool found through tool_search is called inside run_code under its own name: await tools["<tool_name>"](args).',
].join(' ');

/**
 * What a top-level call of a run_code child reads: the call did not run, where the name does
 * run, and — for `read` — where the file text is, the mistake the native tool's `output`
 * caused when a model wrote line numbers back into a file.
 */
export function ptcHiddenToolRefusalText(toolName: string): string {
  return [
    `${toolName} is not a top-level tool in this turn, so this call did not run.`,
    toolName === 'bash'
      ? 'Call it inside run_code instead: await tools.bash({ command: ... }).'
      : `Call it inside run_code instead: await tools[${JSON.stringify(toolName)}]({ ... }).`,
    ...(toolName === 'read'
      ? ['The file text is in r.data.content; r.output carries line numbers.']
      : []),
    'Put your next tool calls in one run_code program.',
  ].join(' ');
}

/**
 * The answer to a top-level call of one run_code child. The catalog is the only place that
 * says which names a Turn offers, so a call to one it omits runs nothing and says so; running
 * it as the native tool instead made an invalid call succeed, and the successes it left in the
 * context outweighed any later reminder to use run_code.
 *
 * Its schema is the permissive one below, so gateway-typed arguments (a number sent as a
 * string, an array sent as `{"item": [...]}`) still reach this answer instead of a schema
 * error, and no argument repair is needed to read it.
 */
export function ptcHiddenToolRefusalTool(toolName: string): RuntimeTool {
  const text = ptcHiddenToolRefusalText(toolName);
  return refusalTool({
    name: toolName,
    event: 'ptc hidden tool refused',
    result: () => ({
      tool_name: toolName,
      text,
      content: [{ type: 'text', text }],
      isError: true,
      // The metric label and the failure log read the bounded code from here.
      details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
    }),
  });
}

/** The hidden child and the missing-tool answer for an `mcp_invoke` call. */
export function ptcMcpInvokeRefusalTool(): RuntimeTool {
  const text = PTC_MCP_INVOKE_UNAVAILABLE_MESSAGE;
  return refusalTool({
    name: 'mcp_invoke',
    event: 'ptc mcp_invoke refused',
    result: () => ({
      tool_name: 'mcp_invoke',
      text,
      content: [{ type: 'text', text }],
      isError: true,
      // The metric label and the failure log read the bounded code from here.
      details: { ok: false, errorCode: 'INVALID_ARGUMENT' },
    }),
  });
}

/**
 * One refusal per namespaced tool a trusted coordinator must not call. The
 * result is the executor guard's own answer for that name
 * (`coordinatorHiddenToolRefusal`), so a program reads exactly what the tool
 * would have said — including the assignment tool a session command moved to,
 * and the reason the Agent roster is the user's. Without these the name is not
 * a function at all, which is what made the coordinator search for another way
 * to send.
 */
export function coordinatorHiddenToolRefusalTools(): readonly RuntimeTool[] {
  return coordinatorHiddenToolNames().map((name) =>
    refusalTool({
      name,
      event: 'ptc coordinator hidden tool refused',
      result: () => coordinatorHiddenToolRefusal(name),
    }),
  );
}

function refusalTool(input: {
  readonly name: string;
  readonly event: string;
  readonly result: () => ToolResult;
}): RuntimeTool {
  return {
    answersWithoutRunning: true,
    def: {
      name: input.name,
      description: `Refuses a ${input.name} call this turn cannot serve.`,
      schema: REFUSAL_ARGUMENTS,
    },
    source: 'builtin',
    impl: {
      execute: async (context: LocalRuntimeTurnToolContext) => {
        logRefusal(context, input.event, input.name);
        return input.result();
      },
    },
  };
}

/** One line per refused call; the tool name only, never arguments. */
function logRefusal(
  context: Pick<LocalRuntimeTurnToolContext, 'sessionId' | 'turnId' | 'ptcLogger'>,
  event: string,
  toolName: string,
): void {
  try {
    context.ptcLogger?.info?.(
      { session_id: context.sessionId, turn_id: context.turnId, tool: toolName },
      event,
    );
  } catch {
    // Diagnostics must not change the tool call.
  }
}

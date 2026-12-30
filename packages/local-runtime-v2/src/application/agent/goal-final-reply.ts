import type { AgentExtension } from '@mavis/agent-runtime';
import { unwrapMcpInvokeCall } from '@mavis/agent-tools';
import {
  createGoalFinalReplyGate,
  isAcceptedGoalCompletionResult,
  type GoalFinalReplyGateOptions,
} from '@mavis/goal';

import type { LocalTurnToolPolicyGuard } from '../../service/turn-system/index.js';

export interface GoalFinalReply {
  /** Goal's own pre-tool check; compose it first so its refusal reason wins. */
  readonly toolPolicyGuard: LocalTurnToolPolicyGuard;
  /** Records the accepted proposal, retries one empty reply, clears state at Turn end. */
  readonly extension: AgentExtension;
}

function hasPtcEnvelope(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    typeof Reflect.get(details, 'ptc') === 'object' &&
    Reflect.get(details, 'ptc') !== null
  );
}

/**
 * Normalizes a direct, `mcp_invoke`-unwrapped, or PTC outer `run_code` tool
 * result into the shape `@mavis/goal`'s `isAcceptedGoalCompletionResult`
 * expects, so live Turn hooks and historical transcript readers share one
 * exact rule.
 */
function normalizeGoalCompletionToolResult(result: {
  readonly toolName: string;
  readonly details: unknown;
  readonly isError: boolean;
}): { readonly toolName: string; readonly details: unknown; readonly isError: boolean } {
  const isPtcOuter = result.toolName === 'run_code' && hasPtcEnvelope(result.details);
  return isPtcOuter ? { toolName: 'update_goal', details: result.details, isError: false } : result;
}

export function isAcceptedGoalCompletionObservation(result: {
  readonly toolName: string;
  readonly details: unknown;
  readonly isError: boolean;
}): boolean {
  return isAcceptedGoalCompletionResult(normalizeGoalCompletionToolResult(result));
}

/**
 * The last step of a Turn whose Goal completion proposal was accepted: every
 * later tool call is refused and one empty response is retried. Nothing
 * changes before the proposal, in other Turns, or in ordinary conversations.
 * Both parts share one gate, so compose them from one instance. The guard
 * checks both the agent run's context object and the Turn identity (covering
 * PTC child calls that each use a fresh child `AgentContext`), and the
 * extension unwraps `mcp_invoke` and hoisted `run_code` proposal details.
 */
export function createGoalFinalReply(options: GoalFinalReplyGateOptions = {}): GoalFinalReply {
  const gate = createGoalFinalReplyGate(options);
  return {
    toolPolicyGuard: {
      async beforeToolCall(input) {
        return gate.refuseToolCall(input.toolContext.context, input.turn);
      },
    },
    extension: {
      id: 'local-goal-final-reply',
      description:
        'After an accepted Goal completion proposal, track the Turn for the tool guard and retry one empty final reply.',
      init(pi) {
        pi.on('after_tool_call', (input, _signal, turn) => {
          const rawArgs =
            'args' in input && input.args !== undefined
              ? input.args
              : Reflect.get(input.toolCall, 'arguments');
          const unwrapped = unwrapMcpInvokeCall(input.toolCall.name, rawArgs);
          gate.observeToolResult(
            turn,
            input.context,
            normalizeGoalCompletionToolResult({
              toolName: unwrapped.toolName,
              details: input.result.details,
              isError: input.isError,
            }),
          );
          return undefined;
        });
        pi.on('after_llm_call', (event, turn) => gate.reviewResponse(turn, event.message));
        pi.on('turn_end', (_event, turn) => gate.endTurn(turn));
      },
    },
  };
}

import { ToolCallStatus, type ToolCall } from '@mavis/agent-core/protocol/agent-message';

/**
 * Bunny answers through send_to_user, so when wrap_up closed one of its turns
 * without a visible answer, tool output cannot replace it in IM. Every other
 * Agent keeps the tool-result fallback (`quietWrapUpClose` false).
 */
export function toolOnlyChannelReply(
  calls: Map<string, ToolCall>,
  includeToolSummary: boolean,
  formatFallback: (calls: Map<string, ToolCall>) => string,
  quietWrapUpClose: boolean,
): { text: string; includeToolSummary: boolean } {
  const closed =
    quietWrapUpClose &&
    [...calls.values()].some(
      (call) => call.tool_name === 'wrap_up' && call.tool_call_status === ToolCallStatus.Finished,
    );
  return closed
    ? { text: '', includeToolSummary: false }
    : { text: formatFallback(calls), includeToolSummary };
}

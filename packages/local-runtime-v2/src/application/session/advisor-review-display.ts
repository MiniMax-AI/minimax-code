import { randomUUID } from 'node:crypto';

import { buildStreamRespEvent } from '@mavis/agent-core/event-bridge';
import type { PiBeforeLlmCallHookInput } from '@mavis/agent-core/pi-turn-runner';
import {
  MsgType,
  RespDataType,
  Role,
  ToolCallStatus,
  type RespData,
  type ToolCall,
} from '@mavis/agent-core/protocol/agent-message';

import type { ResolvedAdvisorModel } from '../../service/model-system/index.js';
import { consultationDetails, type AdvisorSettlement } from './advisor-tool.js';

/**
 * The call a review row carries. No model is offered a tool by this name: the row reuses how
 * clients show a call (running with the time waited, then a result to expand) for a review the
 * runtime ran between two steps, as the `advisor` tool row does for one the model asked for.
 */
const ADVISOR_REVIEW_DISPLAY_TOOL = 'advisor_review';
/**
 * A Turn lifecycle kind (`@mavis/shared/turn-message-kind`): the row is no step of the model,
 * never its answer, and stands for no canonical message, so a fork never anchors on it.
 */
const ADVISOR_REVIEW_KIND = 'advisor_review';
/** No arguments: the advisor reads the whole conversation. */
const NO_ARGUMENTS = '{}';

/** What a review row says the review came to. */
export interface AdvisorReviewView {
  /** How the consultation ended, or `no_concerns` when the advisor had nothing to add. */
  readonly outcome: string;
  /** The advice the user can expand, or why there is none; empty when there is nothing to read. */
  readonly text: string;
  /** No advice reached the main model; a stop reads as stopped from its text. */
  readonly failed: boolean;
}

interface AdvisorReviewRowLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

interface AdvisorReviewRow {
  /** Shows the review running, live only, as a tool call streams before its result. */
  start(): Promise<void>;
  /** Settles the row; the settled message is what history keeps. */
  settle(input: {
    readonly view: AdvisorReviewView;
    readonly settlement: AdvisorSettlement;
    readonly durationMs: number;
  }): Promise<void>;
}

/**
 * One proactive review as a row of the conversation, on the Turn's own event stream. Only the
 * settled message is stored, as for a tool call, so a review a crash cut short leaves no row
 * that runs forever. A row that cannot be written never changes the review.
 */
export function openAdvisorReviewRow(
  input: Pick<
    PiBeforeLlmCallHookInput,
    'sessionId' | 'turnId' | 'eventWriter' | 'eventIdGenerator' | 'runtimeSeqGenerator'
  >,
  facts: {
    readonly binding: ResolvedAdvisorModel;
    readonly steps: number;
    readonly nowMs: () => number;
    readonly logger?: AdvisorReviewRowLogger;
  },
): AdvisorReviewRow {
  const msgId = `msg_advisor_review_${randomUUID()}`;
  const callId = `call_advisor_review_${randomUUID()}`;
  const push = async (respData: RespData): Promise<void> => {
    if (!input.eventWriter) return;
    try {
      await input.eventWriter.pushRuntime(
        buildStreamRespEvent({
          sessionId: input.sessionId,
          turnId: input.turnId,
          eventId: input.eventIdGenerator?.(ADVISOR_REVIEW_KIND) ?? `evt_${randomUUID()}`,
          runtimeSeq: input.runtimeSeqGenerator?.() ?? facts.nowMs(),
          respData,
        }),
      );
    } catch (error) {
      facts.logger?.warn(
        {
          session_id: input.sessionId,
          turn_id: input.turnId,
          error: error instanceof Error ? error.message : String(error),
        },
        '[advisor] proactive review row not shown',
      );
    }
  };
  return {
    start: () =>
      push({
        type: RespDataType.AgentMessageChunk,
        agent_message_chunk: {
          msg_id: msgId,
          role: Role.Assistant,
          kind: ADVISOR_REVIEW_KIND,
          timestamp: facts.nowMs(),
          tool_calls: [
            {
              tool_name: ADVISOR_REVIEW_DISPLAY_TOOL,
              tool_call_id: callId,
              tool_call_status: ToolCallStatus.Start,
              tool_call_args: NO_ARGUMENTS,
            },
          ],
        },
      }),
    settle: ({ view, settlement, durationMs }) =>
      push({
        type: RespDataType.AgentMessage,
        agent_message: {
          msg_id: msgId,
          role: Role.Assistant,
          msg_type: MsgType.AgentToolCall,
          kind: ADVISOR_REVIEW_KIND,
          timestamp: facts.nowMs(),
          tool_calls: [settledCall(callId, { view, settlement, durationMs, ...facts })],
        },
      }),
  };
}

/** The settled call, its result shaped as the `advisor` tool's so clients read it the same way. */
function settledCall(
  callId: string,
  facts: {
    readonly view: AdvisorReviewView;
    readonly settlement: AdvisorSettlement;
    readonly durationMs: number;
    readonly binding: ResolvedAdvisorModel;
    readonly steps: number;
  },
): ToolCall {
  const { view } = facts;
  const result = {
    tool_name: ADVISOR_REVIEW_DISPLAY_TOOL,
    text: view.text,
    content: view.text ? [{ type: 'text', text: view.text }] : [],
    details: {
      ...consultationDetails(facts.settlement, facts),
      outcome: view.outcome,
      steps: facts.steps,
    },
    ...(view.failed ? { isError: true } : {}),
  };
  return {
    tool_name: ADVISOR_REVIEW_DISPLAY_TOOL,
    tool_call_id: callId,
    tool_call_status: view.failed ? ToolCallStatus.Failed : ToolCallStatus.Finished,
    tool_call_args: NO_ARGUMENTS,
    tool_call_result_data: JSON.stringify(result),
    tool_call_duration_ms: facts.durationMs,
  };
}

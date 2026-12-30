import {
  isAdvisorReviewMarker,
  isAdvisorReviewUserContent,
  readAdvisorReviewLag,
} from '@mavis/shared/advisor-call';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import {
  projectAgentMessagesForModel,
  resolveRequestMediaSupport,
  type PiLlmCallPreparedHookInput,
} from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';

import type { ResolvedAdvisorModel } from '../../service/model-system/index.js';
import { ADVISOR_TOOL_NAME, readAdvisorToolBinding } from '../../service/turn-system/index.js';

/** The main model's question tool; the advisor is told whether the agent could ask the user. */
const ASK_USER_TOOL_NAME = 'ask_user';

/**
 * When to call the advisor, in the System Prompt of exactly the Turns that offer the tool: both
 * follow the Turn's advisor binding. It is a runtime contribution rather than prompt-asset text,
 * so seeded and custom prompts carry it too, and it comes and goes with the tool.
 */
const ADVISOR_SYSTEM_PROMPT_GUIDANCE = `<advisor>
The advisor tool is on in this session. For a new feature, bug fix, multi-step edit or other substantive task, the FIRST tool to call for this user request is advisor. If you already read files or started work without it, call advisor NOW before any further tool or reply. Reviews from earlier requests, including those in a compaction summary, do not count.

Call advisor BEFORE substantive work, including follow-up changes. Use the top-level advisor tool directly, never inside run_code. Call with {} or a focused question such as {"question":"What could go wrong with this change?"}. Wait for the advice before acting.

This built-in reviewer receives the conversation. It is not a subagent or connector. Do not call it if the user or project forbids consultation or sharing the conversation with another model. Skip simple lookups, trivial edits and short reactive replies unless the user explicitly asks for the advisor.

For substantive tasks, also call advisor:
- When you believe the task is complete. Save and verify the result, then call advisor before delivery. The earlier review of the plan did not see the finished work.
  If the user will look at the result, look at it yourself first, the way the user will: the first screen at a desktop size and at any other screen size the request names, the rest of the page, and for anything that moves, two moments and the response to input. Use the screenshot or browser tools you have, and read the images in a step before the advisor call, because images read in the same step do not reach the advisor. If you cannot capture the result, say so in your reply.
- When errors recur, progress stalls, or you are about to change approach.

Do not repeat a review of unchanged work.

Give the advice serious weight. If a step fails empirically, or you have primary-source evidence that contradicts a specific claim, adapt. If your evidence points one way and the advisor points another, do not silently switch: state the conflict in your reply and call advisor once more.
</advisor>`;

/** Everything one `advisor` call needs, frozen when the main model issued the call. */
export interface AdvisorCallMaterial {
  readonly systemPrompt: string;
  /** Provider-visible messages, ending with the assistant message that called `advisor`. */
  readonly messages: readonly Message[];
  /**
   * Projected message indices before which earlier proactive reviews' snapshots actually ended.
   * For synchronous step-boundary reviews this is the review's own index; for asynchronous timed
   * reviews inserted after a running step finished, it points back to the snapshot's last message
   * so content-block cache breakpoints stay aligned across consultations.
   */
  readonly snapshotEndsBeforeIndices?: ReadonlySet<number>;
  /** Whether the main request offered `ask_user`. */
  readonly canAskUser?: boolean;
  /**
   * False when the main model reads no images: its projection replaced every image with a
   * placeholder, so none can reach the advisor either. Absent reads as kept.
   */
  readonly imagesKept?: boolean;
  readonly binding: ResolvedAdvisorModel;
  /**
   * The Turn's user input when it is an ordinary input Turn: the text a managed main model's input
   * review covers. Continuations, recoveries and retries have none.
   */
  readonly userInput?: string;
}

/**
 * The material for one consultation from a main request: its messages projected for the main
 * model exactly as that request is, and whether it offered `ask_user`. The `advisor` tool and the
 * proactive review both build it here, so the advisor reads the same conversation in either mode.
 */
export function buildAdvisorMaterial(input: {
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly tools: readonly { readonly name: string }[];
  readonly binding: ResolvedAdvisorModel;
  readonly userInput?: string;
}): AdvisorCallMaterial {
  const projected = projectAgentMessagesForModel(input.messages, input.model).messages;
  const snapshotEndsBeforeIndices = resolveSnapshotBreakpoints(input.messages, projected);
  return {
    systemPrompt: input.systemPrompt,
    messages: projected,
    ...(snapshotEndsBeforeIndices ? { snapshotEndsBeforeIndices } : {}),
    canAskUser: input.tools.some((tool) => tool.name === ASK_USER_TOOL_NAME),
    // The test the projection above uses, so a video-only model counts as reading no images.
    imagesKept: resolveRequestMediaSupport(input.model).image,
    binding: input.binding,
    ...(input.userInput === undefined ? {} : { userInput: input.userInput }),
  };
}

function resolveSnapshotBreakpoints(
  source: readonly AgentMessage[],
  projected: readonly Message[],
): ReadonlySet<number> | undefined {
  const lags = source.filter(isAdvisorReviewMarker).map(readAdvisorReviewLag);
  if (lags.length === 0) return undefined;
  const projectedReviewIndices: number[] = [];
  projected.forEach((message, index) => {
    if (message.role === 'user' && isAdvisorReviewUserContent(message.content)) {
      projectedReviewIndices.push(index);
    }
  });
  if (projectedReviewIndices.length !== lags.length) return undefined;
  const indices = new Set<number>();
  projectedReviewIndices.forEach((projIdx, cursor) => {
    indices.add(Math.max(0, projIdx - (lags[cursor] ?? 0)));
  });
  return indices.size > 0 ? indices : undefined;
}

interface PreparedRequestView {
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly tools: readonly { readonly name: string }[];
}

interface TurnCaptures {
  latest?: PreparedRequestView;
  userInput?: string;
  readonly calls: Map<string, AdvisorCallMaterial>;
}

/**
 * Turn-scoped material for `advisor` calls. The latest prepared main request is kept per Turn;
 * each `advisor` call freezes it with its own assistant message under its tool call id. Every
 * entry is dropped after its call and at Turn end, so nothing survives a Turn.
 */
export class AdvisorCaptureStore {
  private readonly turns = new Map<string, TurnCaptures>();

  observeUserInput(sessionId: string, turnId: string, userInput: string): void {
    this.turn(sessionId, turnId).userInput = userInput;
  }

  observePrepared(input: PiLlmCallPreparedHookInput): void {
    this.turn(input.sessionId, input.turnId).latest = {
      systemPrompt: input.systemPrompt,
      messages: input.messages,
      model: input.model,
      tools: input.tools.map((tool) => ({ name: tool.name })),
    };
  }

  captureCall(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly assistantMessage: AssistantMessage;
    readonly binding: ResolvedAdvisorModel;
  }): void {
    const turn = this.turns.get(turnKey(input.sessionId, input.turnId));
    const view = turn?.latest;
    if (!turn || !view) return;
    // The same projection the main request went through, so the advisor reads what the
    // main model's next request would see.
    turn.calls.set(
      input.toolCallId,
      buildAdvisorMaterial({
        systemPrompt: view.systemPrompt,
        messages: [...view.messages, input.assistantMessage],
        model: view.model,
        tools: view.tools,
        binding: input.binding,
        ...(turn.userInput === undefined ? {} : { userInput: turn.userInput }),
      }),
    );
  }

  read(sessionId: string, turnId: string, toolCallId: string): AdvisorCallMaterial | undefined {
    return this.turns.get(turnKey(sessionId, turnId))?.calls.get(toolCallId);
  }

  releaseCall(sessionId: string, turnId: string, toolCallId: string): void {
    this.turns.get(turnKey(sessionId, turnId))?.calls.delete(toolCallId);
  }

  releaseTurn(sessionId: string, turnId: string): void {
    this.turns.delete(turnKey(sessionId, turnId));
  }

  /** Number of Turns holding material; for tests. */
  get size(): number {
    return this.turns.size;
  }

  private turn(sessionId: string, turnId: string): TurnCaptures {
    const key = turnKey(sessionId, turnId);
    const existing = this.turns.get(key);
    if (existing) return existing;
    const created: TurnCaptures = { calls: new Map() };
    this.turns.set(key, created);
    return created;
  }
}

/**
 * The advisor tool's part of a Turn (tool mode only; a proactive Turn has neither the tool nor
 * this guidance): the System Prompt guidance on when to call it, and the capture store fed from the
 * Turn hooks (an ordinary Turn's user input, the final prepared request of
 * each main model call, the assistant message of each top-level `advisor` call, and cleanup).
 */
export function createAdvisorExtension(store: AdvisorCaptureStore): AgentExtension {
  return {
    id: 'advisor',
    description:
      'Tell the main model when to call the advisor, and capture the conversation it sees for those calls.',
    init(api) {
      api.contributeSystemPrompt((context) =>
        readAdvisorToolBinding(context.agentConfig.advisor)
          ? ADVISOR_SYSTEM_PROMPT_GUIDANCE
          : undefined,
      );
      api.on('turn_start', (event, ctx) => {
        if (event.isOrdinaryInputTurn && readAdvisorToolBinding(ctx.agentConfig.advisor)) {
          store.observeUserInput(event.sessionId, event.turnId, event.userInput.text);
        }
      });
      api.on('on_llm_call_prepared', (input, ctx) => {
        if (readAdvisorToolBinding(ctx.agentConfig.advisor)) store.observePrepared(input);
      });
      api.on('before_tool_call', (toolContext, _signal, ctx) => {
        if (toolContext.toolCall.name !== ADVISOR_TOOL_NAME || toolContext.parentToolCallId) {
          return undefined;
        }
        const binding = readAdvisorToolBinding(ctx.agentConfig.advisor);
        if (!binding) return undefined;
        store.captureCall({
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          toolCallId: toolContext.toolCall.id,
          assistantMessage: toolContext.assistantMessage,
          binding,
        });
        return undefined;
      });
      api.on('after_tool_call', (toolContext, _signal, ctx) => {
        if (toolContext.toolCall.name === ADVISOR_TOOL_NAME) {
          store.releaseCall(ctx.sessionId, ctx.turnId, toolContext.toolCall.id);
        }
        return undefined;
      });
      api.on('turn_end', (event) => {
        store.releaseTurn(event.sessionId, event.turnId);
      });
    },
  };
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}

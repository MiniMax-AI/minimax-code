import {
  defineRuntimeTool,
  TURN_STOPPING_TOOL_RESULT_DETAIL,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type ToolResult,
} from '@mavis/agent-core/tools';
import type { AgentExtension, ModelContextAssemblyCtx } from '@mavis/agent-runtime';
import {
  isNextStepAction,
  NEXT_STEP_ASK_MAX,
  NEXT_STEP_MAX_ACTIONS,
  readNextStepCard,
  type NextStepAction,
} from '@mavis/shared/next-step';
import { Type } from '@sinclair/typebox';

/** Declared reasons a question is needed; omitted closes the Turn without a card. */
const WRAP_UP_DECISIONS = [
  'user_requested',
  'unresolved_choice',
  'permission_boundary',
  'contextual_follow_up',
] as const;

type WrapUpDecision = (typeof WRAP_UP_DECISIONS)[number];

/** Why a call showed no card, kept in details so a trace says which rule applied. */
type NoCardReason = 'disabled' | 'ineligible' | 'no_question' | 'superseded' | 'unreadable';

/** Stands in for the shipped guidance; only its per-Session stability is read. */
const WRAP_UP_GUIDANCE =
  '<next-step-box>Call wrap_up once, alone, as the last step.</next-step-box>';

const WrapUpSchema = Type.Object(
  {
    recap: Type.String({ description: 'Result and what is not done or not verified.' }),
    decision: Type.Optional(
      Type.String({ description: 'Why a question is needed; omit when none remains.' }),
    ),
    ask: Type.Optional(Type.String({ description: 'One question.' })),
    actions: Type.Optional(Type.Array(Type.Any(), { maxItems: NEXT_STEP_MAX_ACTIONS })),
    blocked: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export interface TestWrapUpOptions {
  enabled(): boolean;
  /** Input the model has not seen yet: pending steering or a queued user message. */
  hasPendingUserInput(sessionId: string): boolean | Promise<boolean>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readActions(value: unknown): NextStepAction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isNextStepAction).slice(0, NEXT_STEP_MAX_ACTIONS);
}

/**
 * Test double for agent-extension's `wrapUpExtension` (a Host product module the
 * harness may not import), declared here so agent-host suites stay inside the
 * harness dependency boundary.
 *
 * It keeps the two halves of the contract those suites read, and nothing else:
 * - the registration gate, which follows `nextStepSessionEligible` alone so every
 *   Turn of a Session sends the same prompt and the same tool list;
 * - the result contract, built from the shared `readNextStepCard` reader and the
 *   shared durable Turn markers, so a card the reader would refuse is never
 *   reported and a closed Turn still reads back as closed on purpose.
 *
 * The guidance text, the argument repair heuristics and the answer-text
 * admission rules of the shipped extension are product behavior and are left out.
 */
export function testWrapUpExtension(options: TestWrapUpOptions): AgentExtension {
  // Registered per Session, not per Turn, so every Turn sends the same prefix.
  const active = (ctx: ModelContextAssemblyCtx) =>
    options.enabled() && ctx.nextStepSessionEligible === true && !ctx.plan;

  return {
    id: 'wrap-up',
    description: 'Optional end-of-turn decision card.',
    init(pi) {
      pi.contributeSystemPrompt((ctx) => (active(ctx) ? WRAP_UP_GUIDANCE : null));
      pi.registerTool((ctx) => {
        if (!active(ctx)) return null;
        return defineRuntimeTool({
          name: 'wrap_up',
          source: 'builtin',
          executionMode: 'sequential',
          schema: WrapUpSchema,
          description: 'Ends the turn as soon as it is called; nothing comes back to you.',
          execute: async (toolCtx, rawInput): Promise<ToolResult> => {
            const result = (text: string, details: Record<string, unknown>): ToolResult => ({
              tool_name: 'wrap_up',
              text,
              content: [{ type: 'text' as const, text }],
              // terminate is not persisted: the durable markers below are what a
              // later history read sees.
              details: {
                ...details,
                ...(details.waiting_for_user !== true
                  ? { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true }
                  : {}),
                [TURN_STOPPING_TOOL_RESULT_DETAIL]: true,
              },
              terminate: true,
            });
            const noCard = (reason: NoCardReason) =>
              result(`Turn closed without a next-step card (${reason}).`, {
                kind: 'wrap_up',
                suppressed: true,
                reason,
                waiting_for_user: false,
              });
            // The tool is on every Turn of the Session; not every Turn may show a card.
            if (!active(ctx)) return noCard('disabled');
            if (ctx.nextStepEligible !== true) return noCard('ineligible');
            if (await options.hasPendingUserInput(ctx.sessionId)) return noCard('superseded');

            const input: Record<string, unknown> = record(rawInput) ? rawInput : {};
            const decision = WRAP_UP_DECISIONS.find(
              (item): item is WrapUpDecision => item === input.decision,
            );
            const ask =
              typeof input.ask === 'string' &&
              input.ask.trim() &&
              [...input.ask].length <= NEXT_STEP_ASK_MAX
                ? input.ask
                : undefined;
            const actions = readActions(input.actions);
            // No card holds only a recap: without a declared decision there is nothing to ask.
            if (!decision || !ask) return noCard('no_question');

            const details = {
              kind: 'wrap_up',
              schema_version: 1,
              ...(typeof input.recap === 'string' ? { recap: input.recap } : {}),
              ask,
              ...(actions?.length ? { actions } : {}),
              blocked: false,
              waiting_for_user: false,
              turn_id: toolCtx.turnId,
            };
            // Live events and history read the card with the shared reader; never
            // report a card it would refuse.
            return readNextStepCard({ details })
              ? result('Turn closed with a next-step card.', details)
              : noCard('unreadable');
          },
        });
      });
    },
  };
}

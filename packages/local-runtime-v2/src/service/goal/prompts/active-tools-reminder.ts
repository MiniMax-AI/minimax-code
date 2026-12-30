import type { PiBeforeLlmCallHook } from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';
import { GetGoalToolDef, UpdateGoalToolDef } from '@mavis/goal';
import { findLastCompactionSummary } from '@mavis/agent-tools';
import { isPtcEnabledInAgentConfig, resolveAdmittedThreadGoalToolNames } from '@mavis/harness';

import { readSessionGoalForReminder, type GoalReminderSource } from './reminder-source.js';

type ActiveGoalToolCallForm = 'ptc' | 'mcp_invoke';

const CANDIDATE_GOAL_DEFS = [GetGoalToolDef, UpdateGoalToolDef] as const;
const CANDIDATE_GOAL_NAMES = CANDIDATE_GOAL_DEFS.map((def) => def.name);

/** @internal */
export const GOAL_ACTIVE_TOOLS_COMPACTION_CUSTOM_TYPE = 'goal_active_tools_reminder';

export interface GoalActiveToolsReminderOptions {
  /** True when raw tool assembly disabled all tools for the Turn (`input.toolsDisabled`). */
  readonly isToolsDisabledTurn?: (sessionId: string, turnId: string) => boolean;
  readonly onTurnEnd?: (sessionId: string, turnId: string) => void;
  readonly nowMs?: () => number;
}

export interface GoalActiveToolsReminder {
  readonly extension: AgentExtension;
  /** Runs after `contextCompactionHook` to restore schemas once if mid-turn compaction evicted them. */
  readonly afterCompactionHook: PiBeforeLlmCallHook;
}

interface TurnSnapshot {
  readonly agentConfig: unknown;
  readonly turnIntentKind?: string;
}

function scopedTurnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}

function escapeReminderJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&]/gu, (ch) => `\\u00${ch.charCodeAt(0).toString(16)}`);
}

function markerFor(callForm: ActiveGoalToolCallForm): string {
  return `<active-goal-tools call="${callForm}">`;
}

function renderCallGuidance(
  callForm: ActiveGoalToolCallForm,
  admittedNames: readonly string[],
): string {
  if (callForm === 'ptc') {
    const calls = admittedNames.map((name) =>
      name === 'get_goal' ? '`await tools.get_goal({})`' : '`await tools.update_goal(args)`',
    );
    return `Active Goal tools are available on demand for this session without calling \`tool_search\`. Call them inside \`run_code\` as ${calls.join(' and ')}.`;
  }
  const names = admittedNames.map((name) => `\`"${name}"\``).join(' or ');
  return `Active Goal tools are available on demand for this session without calling \`tool_search\`. Call them through \`mcp_invoke\` with \`tool_name\` set to ${names} and \`arguments\` matching \`input_schema\`.`;
}

function renderGoalActiveToolsReminder(
  callForm: ActiveGoalToolCallForm,
  admittedDefs: readonly (typeof CANDIDATE_GOAL_DEFS)[number][],
): string {
  const defs = admittedDefs.map(
    (def) =>
      `<function>${escapeReminderJson({
        name: def.name,
        description: def.description,
        input_schema: def.schema,
      })}</function>`,
  );
  return [
    '<system-reminder>',
    markerFor(callForm),
    renderCallGuidance(
      callForm,
      admittedDefs.map((def) => def.name),
    ),
    ...defs,
    '</active-goal-tools>',
    '</system-reminder>',
  ].join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    )
    .join('\n');
}

function messageCarriesReminder(
  message: Record<string, unknown>,
  marker: string,
  admittedNames: readonly string[],
): boolean {
  const isEligibleMessage =
    message.role === 'user' ||
    (message.role === 'custom' && message.customType === GOAL_ACTIVE_TOOLS_COMPACTION_CUSTOM_TYPE);
  if (!isEligibleMessage) return false;
  const text = extractTextFromContent(message.content);
  if (!text.includes(marker)) return false;
  return admittedNames.every((name) => text.includes(`"name":"${name}"`));
}

/**
 * Pure append-only check over post-compaction canonical history: once a user
 * message or post-compaction restore marker in the current compaction window
 * discloses every admitted Goal tool under the same call form, later requests
 * and turns in that window emit nothing so the prefix stays fixed.
 */
function hasActiveGoalToolsInWindow(
  history: readonly unknown[],
  callForm: ActiveGoalToolCallForm,
  admittedNames: readonly string[],
): boolean {
  const marker = markerFor(callForm);
  const summaryIndex = findLastCompactionSummary(history as never);
  const start = summaryIndex >= 0 ? summaryIndex + 1 : 0;
  for (let index = history.length - 1; index >= start; index -= 1) {
    const message = history[index];
    if (!isRecord(message)) continue;
    if (messageCarriesReminder(message, marker, admittedNames)) return true;
  }
  return false;
}

function resolveAdmittedGoalDefs(
  sessionId: string,
  turnId: string,
  agentConfig: unknown,
  options?: GoalActiveToolsReminderOptions,
): readonly (typeof CANDIDATE_GOAL_DEFS)[number][] {
  if (options?.isToolsDisabledTurn?.(sessionId, turnId) === true) return [];
  const admitted = new Set(resolveAdmittedThreadGoalToolNames(agentConfig, CANDIDATE_GOAL_NAMES));
  return CANDIDATE_GOAL_DEFS.filter((def) => admitted.has(def.name));
}

async function computeActiveGoalToolsText(
  goals: GoalReminderSource,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentConfig: unknown;
    readonly turnIntentKind?: string;
    readonly history: readonly unknown[];
  },
  options?: GoalActiveToolsReminderOptions,
): Promise<string | null> {
  const admittedDefs = resolveAdmittedGoalDefs(
    input.sessionId,
    input.turnId,
    input.agentConfig,
    options,
  );
  if (admittedDefs.length === 0) return null;
  const goal = await readSessionGoalForReminder(goals, {
    sessionId: input.sessionId,
    ...(input.turnIntentKind ? { turnIntentKind: input.turnIntentKind } : {}),
  });
  if (!goal || goal.status !== 'active') return null;
  const callForm: ActiveGoalToolCallForm = isPtcEnabledInAgentConfig(input.agentConfig)
    ? 'ptc'
    : 'mcp_invoke';
  const admittedNames = admittedDefs.map((def) => def.name);
  if (hasActiveGoalToolsInWindow(input.history, callForm, admittedNames)) return null;
  return renderGoalActiveToolsReminder(callForm, admittedDefs);
}

/**
 * Discloses admitted Goal tools (`get_goal`, `update_goal`) once per compaction
 * window while the session has an active Goal, and restores them via a single
 * durable hidden marker if mid-turn automatic compaction evicts the earlier
 * disclosure within the same Turn.
 */
export function createGoalActiveToolsReminder(
  goals: GoalReminderSource,
  options?: GoalActiveToolsReminderOptions,
): GoalActiveToolsReminder {
  const turns = new Map<string, TurnSnapshot>();
  const nowMs = options?.nowMs ?? (() => Date.now());
  const extension: AgentExtension = {
    id: 'local-goal-active-tools-reminder',
    description:
      'Provide admitted on-demand Goal tool schemas once per compaction window while a Goal is active.',
    init(pi) {
      pi.registerReminderProvider({
        name: 'goal-active-tools',
        compute: async (ctx) => {
          turns.set(scopedTurnKey(ctx.sessionId, ctx.turnId), {
            agentConfig: ctx.agentConfig,
            ...(ctx.turnIntent?.kind ? { turnIntentKind: ctx.turnIntent.kind } : {}),
          });
          if (ctx.sendsUserMessage === false) return null;
          const content = await computeActiveGoalToolsText(
            goals,
            {
              sessionId: ctx.sessionId,
              turnId: ctx.turnId,
              agentConfig: ctx.agentConfig,
              ...(ctx.turnIntent?.kind ? { turnIntentKind: ctx.turnIntent.kind } : {}),
              history: ctx.history,
            },
            options,
          );
          return content ? { content } : null;
        },
      });
      pi.on('turn_end', (_event, ctx) => {
        turns.delete(scopedTurnKey(ctx.sessionId, ctx.turnId));
        options?.onTurnEnd?.(ctx.sessionId, ctx.turnId);
      });
    },
  };
  const afterCompactionHook: PiBeforeLlmCallHook = async (hookInput) => {
    if (findLastCompactionSummary(hookInput.messages) < 0) return undefined;
    const snapshot = turns.get(scopedTurnKey(hookInput.sessionId, hookInput.turnId));
    if (!snapshot) return undefined;
    const content = await computeActiveGoalToolsText(
      goals,
      {
        sessionId: hookInput.sessionId,
        turnId: hookInput.turnId,
        agentConfig: snapshot.agentConfig,
        ...(snapshot.turnIntentKind ? { turnIntentKind: snapshot.turnIntentKind } : {}),
        history: hookInput.messages,
      },
      options,
    );
    if (!content) return undefined;
    return {
      type: 'appendMessage',
      reason: 'goal-active-tools-after-compaction',
      message: {
        role: 'custom',
        customType: GOAL_ACTIVE_TOOLS_COMPACTION_CUSTOM_TYPE,
        content,
        display: false,
        timestamp: nowMs(),
      },
    };
  };
  return { extension, afterCompactionHook };
}

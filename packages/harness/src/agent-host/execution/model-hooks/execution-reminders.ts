import type {
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookInput,
  PiTurnRunnerLogger,
  RunTurnInput,
} from '@mavis/agent-core/pi-turn-runner';
import { createExecutionBudgetReminder } from '../../runner/reminder/execution-budget-reminder.js';
import {
  preparePluginAgentsRosterReminder,
  type PluginAgentsRosterTurn,
} from '../../runner/reminder/plugin-agents-roster-reminder.js';
import type {
  BackgroundCadenceReminder,
  ExecutionBudgetReminderAdmission,
  MemorySummaryReminder,
  PtcScriptCatalogReminder,
} from '../contracts.js';

export interface TurnReminderInput {
  readonly options: {
    readonly memorySummaryReminder?: MemorySummaryReminder;
    readonly ptcScriptCatalogReminder?: PtcScriptCatalogReminder;
    readonly backgroundCadenceReminder?: BackgroundCadenceReminder;
    readonly nowMs?: () => number;
    readonly canAppendExecutionBudgetReminder?: ExecutionBudgetReminderAdmission;
    readonly logger?: Pick<PiTurnRunnerLogger, 'info'>;
  };
  readonly background: Parameters<BackgroundCadenceReminder['prepare']>[0];
  /** Lightweight mode drops memory from the provider context entirely. */
  readonly lightweightMode: boolean;
  /**
   * What this Turn does with the `<plugin-agents>` roster; absent on a Turn the
   * roster never leaves its assembly prefix.
   */
  readonly pluginAgentsRoster?: PluginAgentsRosterTurn | undefined;
  /**
   * Sessions that opt out of execution reminders get neither the budget nor the
   * background marker. The Memory summary is context, not an execution reminder,
   * so they keep it.
   */
  readonly suppressed: boolean;
  readonly executionDeadlineAtMs: number | undefined;
}

export interface PreparedTurnReminders {
  readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
  /** Run after compaction, in order. */
  readonly hooks: readonly PiBeforeLlmCallHook[];
}

/**
 * All reminders append durable hidden markers and `runBeforeLLM` accumulates
 * them, so none can starve another. The order fixes where the markers sit
 * relative to each other, identically in the request and in history: the
 * restored Memory summary comes first because it is context for everything
 * after it, the roster copy follows the two window-frozen context markers, and
 * the budget admission measures the request before the background marker is
 * registered.
 */
export async function prepareTurnReminders(
  input: TurnReminderInput,
): Promise<PreparedTurnReminders> {
  const { options } = input;
  const memorySummary =
    input.lightweightMode || !options.memorySummaryReminder
      ? { beforeUserMessages: [], hooks: [] }
      : await options.memorySummaryReminder.prepare({ hookInput: input.background.hookInput });
  // Lightweight mode drops it entirely, like the Memory summary; a Turn without
  // PTC has no run_code, so its loader withdraws the copies instead.
  const ptcScripts =
    input.lightweightMode || !options.ptcScriptCatalogReminder
      ? { beforeUserMessages: [], hooks: [] }
      : await options.ptcScriptCatalogReminder.prepare({ hookInput: input.background.hookInput });
  // The roster is context, not an execution reminder: it rides with the two
  // window-frozen context markers and stays out of the suppression below.
  const pluginAgents = preparePluginAgentsRosterReminder({
    turn: input.pluginAgentsRoster,
    hookInput: withPreparedBeforeUserMessages(input.background.hookInput, [
      ...memorySummary.beforeUserMessages,
      ...ptcScripts.beforeUserMessages,
    ]),
    ...(options.canAppendExecutionBudgetReminder
      ? { canAppend: options.canAppendExecutionBudgetReminder }
      : {}),
  });
  const context = {
    beforeUserMessages: [
      ...memorySummary.beforeUserMessages,
      ...ptcScripts.beforeUserMessages,
      ...pluginAgents.beforeUserMessages,
    ],
    hooks: [...memorySummary.hooks, ...ptcScripts.hooks, ...pluginAgents.hooks],
  };
  if (input.suppressed) return context;
  const background = await options.backgroundCadenceReminder?.prepare(input.background);
  const budgetReminder = createExecutionBudgetReminder(
    input.executionDeadlineAtMs,
    options.nowMs,
    options.canAppendExecutionBudgetReminder,
    options.logger,
  );
  return {
    beforeUserMessages: [...context.beforeUserMessages, ...(background?.beforeUserMessages ?? [])],
    hooks: [
      ...context.hooks,
      ...(budgetReminder ? [budgetReminder] : []),
      ...(background ? [background.hook] : []),
    ],
  };
}

/**
 * The request view the roster admission has to measure.
 *
 * The Memory summary and the PTC catalog are already admitted for this Turn, so
 * their hidden messages are part of the request the roster would join. Measuring
 * the raw hook input let each of the three pass alone and still send a request
 * that overflows the provider input limit together.
 *
 * `canonicalMessages` stays untouched: the window boundary and the announcement
 * scan must keep reading the durable history this Turn started with.
 */
function withPreparedBeforeUserMessages(
  hookInput: PiBeforeLlmCallHookInput,
  prepared: NonNullable<RunTurnInput['beforeUserMessages']>,
): PiBeforeLlmCallHookInput {
  if (prepared.length === 0) return hookInput;
  return { ...hookInput, messages: [...hookInput.messages, ...prepared] };
}

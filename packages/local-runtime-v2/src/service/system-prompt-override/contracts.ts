/**
 * Development-only System Prompt override: one profile-global file in the data
 * directory that main-Agent Turns of local Desktop Sessions read again every
 * Turn. Production and Inside builds never apply it (`beta.promptOverride`).
 */

import type { SystemPromptLayerSwitches } from '@mavis/harness';

/**
 * `modules` keeps the default prompt, leaves out the layers switched off and
 * adds the body after the identity layer. `raw` sends the body as the whole
 * system prompt.
 */
export const SYSTEM_PROMPT_OVERRIDE_MODES = ['modules', 'raw'] as const;
export type SystemPromptOverrideMode = (typeof SYSTEM_PROMPT_OVERRIDE_MODES)[number];

/**
 * The harness's layer switches, all set. A layer added or removed on either side
 * fails to compile here (see `ALL_LAYERS_ON`).
 */
export type SystemPromptHarnessLayers = {
  readonly [K in keyof Required<SystemPromptLayerSwitches>]: boolean;
};

/**
 * `true` keeps the layer: the harness layers, plus the prompts extensions put
 * before the system prompt when a request is sent.
 */
export type SystemPromptOverrideLayers = SystemPromptHarnessLayers & {
  readonly extensionPrompts: boolean;
};
type SystemPromptLayerName = keyof SystemPromptOverrideLayers;

/** Every layer kept. Being exhaustive, its keys are the layer names. */
export const ALL_LAYERS_ON: SystemPromptOverrideLayers = Object.freeze({
  runtimeRules: true,
  instructions: true,
  environment: true,
  memory: true,
  skills: true,
  extensionPrompts: true,
});

export const SYSTEM_PROMPT_LAYER_NAMES = Object.keys(
  ALL_LAYERS_ON,
) as readonly SystemPromptLayerName[];

export interface SystemPromptOverrideDocument {
  /** `false` keeps the file but applies nothing. */
  readonly enabled: boolean;
  readonly mode: SystemPromptOverrideMode;
  /** `modules`: text after the identity layer, may be empty. `raw`: the whole system prompt. */
  readonly body: string;
  /** Applies in `modules` mode only. */
  readonly layers: SystemPromptOverrideLayers;
  /** Reminder source ids from `SYSTEM_PROMPT_REMINDER_SOURCES` that new Turns leave out. */
  readonly remindersOff: readonly string[];
}

type SystemPromptReminderGroup = 'context' | 'memory' | 'output' | 'catalog' | 'notification';

export interface SystemPromptReminderSource {
  readonly id: string;
  readonly group: SystemPromptReminderGroup;
  /** The tag the block opens with, when fixed; the editor finds the source in captured requests. */
  readonly tag?: string;
}

/**
 * Reminder sources an override may leave out of new Turns. Ids of the system
 * reminder registry are its provider names without the `Provider` suffix; the
 * rest name the product producer. Projections of the user's own input
 * (attachments, `/skill`, selections) have no switch.
 */
export const SYSTEM_PROMPT_REMINDER_SOURCES: readonly SystemPromptReminderSource[] = [
  { id: 'agentContext', group: 'context', tag: '<agent-context>' },
  { id: 'peersUpdate', group: 'context', tag: '<peers_update>' },
  { id: 'activePlanReminder', group: 'context', tag: '<active-plan-reminder>' },
  { id: 'personaMissing', group: 'context', tag: '<persona_missing>' },
  { id: 'branchNotification', group: 'context', tag: '<branch-finish-alert>' },
  { id: 'bootstrap', group: 'context', tag: '<bootstrap_check>' },
  { id: 'worktreeReminder', group: 'context', tag: '<worktree-reminder>' },
  { id: 'identityUpdate', group: 'context', tag: '<identity_update>' },
  { id: 'configUpdate', group: 'context', tag: '<config_update>' },
  { id: 'inboundMeta', group: 'context', tag: '# Inbound Message Context' },
  { id: 'skillEvolutionChannels', group: 'context', tag: '<skill-evolution-channels>' },
  { id: 'browserTurnReminder', group: 'context' },
  { id: 'mcodeToolsMasterReminder', group: 'context', tag: '<mcode-tools-master-reminder>' },
  { id: 'memorySkillReminder', group: 'memory', tag: '<memory-skill-reminder>' },
  { id: 'proactiveMemory', group: 'memory', tag: '<proactive-memory>' },
  { id: 'memoryTopics', group: 'memory', tag: '<available_memory_topics>' },
  { id: 'cliSunsetMemoryNotice', group: 'memory', tag: '<cli-sunset-memory-notice>' },
  { id: 'teamMemory', group: 'memory', tag: '<team_memory>' },
  { id: 'userMemoryUpdate', group: 'memory', tag: '<user_memory_update>' },
  { id: 'agentMemoryUpdate', group: 'memory', tag: '<agent_memory_update>' },
  { id: 'memorySummaryUpdate', group: 'memory', tag: '<memory_summary_update>' },
  { id: 'dailyMemoryUpdate', group: 'memory', tag: '<daily_memory_update>' },
  { id: 'mediaOutputReminder', group: 'output', tag: '<media-output-reminder>' },
  { id: 'deferred-tool-catalog', group: 'catalog', tag: '<deferred-tool-catalog>' },
  { id: 'plugin-agents', group: 'catalog', tag: '<plugin-agents>' },
  { id: 'pendingSessionReminders', group: 'notification' },
];

/**
 * What one Turn applies, derived from an enabled document. Memory off also
 * leaves out every memory reminder source, so the Turn behaves as recall off.
 */
export interface SystemPromptOverrideDecision {
  /** `raw` mode: the whole system prompt. */
  readonly rawSystemPrompt?: string;
  /** `modules` mode: text after the identity layer. */
  readonly appendSystemPrompt?: string;
  readonly layers: SystemPromptHarnessLayers;
  /** The Turn's requests leave out the prompts extensions put before the system prompt. */
  readonly extensionPromptsOff: boolean;
  readonly remindersOff: readonly string[];
  /** sha256 of the document bytes, recorded with each Turn's prompt metadata. */
  readonly digest: string;
  readonly mode: SystemPromptOverrideMode;
}

export type SystemPromptOverrideFileState =
  | { readonly status: 'absent' }
  | { readonly status: 'invalid'; readonly revision: string; readonly error: string }
  | {
      readonly status: 'ok';
      readonly revision: string;
      readonly document: SystemPromptOverrideDocument;
    };

type SystemPromptOverrideErrorCode =
  | 'SYSTEM_PROMPT_OVERRIDE_UNAVAILABLE'
  | 'SYSTEM_PROMPT_OVERRIDE_CONFLICT'
  | 'SYSTEM_PROMPT_OVERRIDE_INVALID';

export class SystemPromptOverrideError extends Error {
  constructor(
    readonly code: SystemPromptOverrideErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SystemPromptOverrideError';
  }
}

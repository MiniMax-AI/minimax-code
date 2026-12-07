import type { PiHistoryChangedHookInput, RunTurnInput } from '@mavis/agent-core/pi-turn-runner';

export interface AgentHostPluginHookTranscript {
  readonly path: string;
  readonly codexPath: string;
  apply(change: PiHistoryChangedHookInput): Promise<void>;
  cleanup(): Promise<void>;
}

/**
 * Host factory of the vendor (Compatible / Codex) transcript projections handed
 * to Plugin Hooks; desktop passes `PluginHookTranscript.create`.
 */
export type AgentHostPluginHookTranscriptFactory = (input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly messages: NonNullable<RunTurnInput['history']>;
}) => Promise<AgentHostPluginHookTranscript>;

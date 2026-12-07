/** The development System Prompt override as one Turn's build reads it. */
import type { SystemPromptLayerSwitches, SystemPromptOverrides } from '@mavis/harness';

export interface SystemPromptOverrideFacts {
  /** Raw mode: the whole system prompt. */
  readonly rawSystemPrompt?: string;
  readonly appendSystemPrompt?: string;
  /** Every harness layer switch, set: a layer the harness adds must be decided here too. */
  readonly layers: Required<SystemPromptLayerSwitches>;
  /** Requests leave out the prompts extensions put before the system prompt. */
  readonly extensionPromptsOff: boolean;
  readonly remindersOff: readonly string[];
  readonly digest: string;
  readonly mode: string;
}

/** Reads the override for a Session; undefined when none applies to it. */
export interface SystemPromptOverrideReader {
  decisionFor(session: {
    readonly sessionId: string;
    readonly sessionKind?: string;
    readonly agentName: string;
  }): Promise<SystemPromptOverrideFacts | undefined>;
}

/**
 * Launch flags (TUI `--system-prompt*`) win over the override file for the
 * prompt text, a raw file prompt included; the file's layer switches apply
 * either way.
 */
export function mergePromptOverrides(
  launch: SystemPromptOverrides | undefined,
  file: SystemPromptOverrideFacts | undefined,
): SystemPromptOverrides | undefined {
  if (!file) return launch;
  const customPrompt = launch?.customPrompt?.trim() ? launch.customPrompt : undefined;
  const launchAppend = launch?.appendSystemPrompt?.trim() ? launch.appendSystemPrompt : undefined;
  if (file.rawSystemPrompt && !customPrompt && !launchAppend) {
    return { rawSystemPrompt: file.rawSystemPrompt, layers: file.layers };
  }
  const appendSystemPrompt = launchAppend ?? file.appendSystemPrompt;
  return {
    ...(customPrompt ? { customPrompt } : {}),
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
    layers: file.layers,
  };
}

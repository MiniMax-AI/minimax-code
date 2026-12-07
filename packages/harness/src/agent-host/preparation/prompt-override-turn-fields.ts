/**
 * The development System Prompt override's per-Turn facts, carried on the
 * built AgentConfig from Turn preparation to the Turn's tool catalog and
 * reminder owners. Written and read only here, so a renamed field cannot leave
 * a switch silently off.
 */

/** What the AgentConfig carries for the override. */
export interface PromptOverrideTurnFields {
  /** Reminder source ids this Turn leaves out. */
  readonly promptOverrideRemindersOff?: readonly string[];
  /** Memory is off: recall behaves as off for this Turn. */
  readonly promptOverrideMemoryOff?: true;
  /** The Turn's requests send the prepared system prompt without extension prompts. */
  readonly promptOverrideExtensionPromptsOff?: true;
}

/** The AgentConfig key the Turn assembly context keeps (see `AGENT_CONFIG_ALLOWLIST`). */
export const PROMPT_OVERRIDE_REMINDERS_OFF_KEY =
  'promptOverrideRemindersOff' as const satisfies keyof PromptOverrideTurnFields;

export interface PromptOverrideTurnFacts {
  readonly remindersOff: ReadonlySet<string>;
  readonly memoryOff: boolean;
  readonly extensionPromptsOff: boolean;
}

/** The AgentConfig fields for an applied override; none without one. */
export function promptOverrideTurnFields(
  override:
    | {
        readonly remindersOff: readonly string[];
        readonly memoryOff: boolean;
        readonly extensionPromptsOff: boolean;
      }
    | undefined,
): PromptOverrideTurnFields {
  if (!override) return {};
  return {
    promptOverrideRemindersOff: [...override.remindersOff],
    ...(override.memoryOff ? { promptOverrideMemoryOff: true as const } : {}),
    ...(override.extensionPromptsOff ? { promptOverrideExtensionPromptsOff: true as const } : {}),
  };
}

/** Reads the fields back from a built AgentConfig. */
export function readPromptOverrideTurnFacts(
  agentConfig: Readonly<Record<string, unknown>>,
): PromptOverrideTurnFacts {
  const off = agentConfig.promptOverrideRemindersOff;
  return {
    remindersOff: new Set(
      Array.isArray(off) ? off.filter((id): id is string => typeof id === 'string') : [],
    ),
    memoryOff: agentConfig.promptOverrideMemoryOff === true,
    extensionPromptsOff: agentConfig.promptOverrideExtensionPromptsOff === true,
  };
}

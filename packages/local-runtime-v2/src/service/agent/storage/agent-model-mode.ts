/**
 * The Agent model tier shared by Agent storage, its projections and the Agents UI.
 *
 * `follow` pins a sub-Agent to the model of the parent Session and opts it out of
 * the subagent model substitution rules. It is a separate field instead of a
 * sentinel `model` value because `model` must stay `provider/model`.
 */
export const AGENT_MODEL_MODE_FOLLOW = 'follow';

export type AgentModelMode = typeof AGENT_MODEL_MODE_FOLLOW;

/** Fail-closed check for the one accepted value; anything else is a config error. */
export function isAgentModelMode(value: unknown): value is AgentModelMode {
  return value === AGENT_MODEL_MODE_FOLLOW;
}

/** `model` and `modelMode` are two different tiers; a definition may never name both. */
export function namesBothModelTiers(
  model: string | undefined,
  modelMode: AgentModelMode | undefined,
): boolean {
  return model !== undefined && modelMode !== undefined;
}

/**
 * The three fields that make up the Agent model tier, written only when set.
 *
 * The shape is spelled out instead of `Pick<CanonicalAgentConfig, ...>` on
 * purpose: this module stays a leaf. `canonical-agent-config.ts` imports it, so
 * importing that codec back — even as a type — would make the pair circular.
 */
export function modelTierFrontmatter(config: {
  readonly model?: string;
  readonly effort?: string;
  readonly modelMode?: AgentModelMode;
}): Record<string, unknown> {
  return {
    ...(config.model ? { model: config.model } : {}),
    ...(config.effort ? { effort: config.effort } : {}),
    ...(config.modelMode ? { modelMode: config.modelMode } : {}),
  };
}

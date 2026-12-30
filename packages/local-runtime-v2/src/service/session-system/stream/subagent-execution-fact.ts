const SUBAGENT_EXECUTION_STATUSES = [
  'started',
  'completed',
  'failed',
  'aborted',
  'interrupted',
] as const;
export type SubagentExecutionStatus = (typeof SUBAGENT_EXECUTION_STATUSES)[number];

/** Display-only parent timeline fact for one child Turn. */
export interface SubagentExecutionFact {
  eventType: 'subagent.execution';
  parent_session_id: string;
  child_session_id: string;
  turn_id: string;
  agent_name: string;
  agent_display_name?: string;
  plugin_name?: string;
  plugin_icon_url?: string;
  plugin_dark_icon_url?: string;
  status: SubagentExecutionStatus;
  /** Frozen `<providerId>/<modelId>` of the child Turn, when known. */
  sub_model?: string;
  /** Frozen `<providerId>/<modelId>` of the parent Session at child start, when known. */
  parent_model?: string;
  /** Provenance when `sub_model` was substituted by an Apollo subagent rule. */
  sub_model_source?: 'subagent_model_rule';
}

const IDENTITY_FIELDS = ['parent_session_id', 'child_session_id', 'turn_id', 'agent_name'] as const;

function optionalNonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function sanitizeOptionalFactFields(
  fact: Record<string, unknown>,
): Pick<
  SubagentExecutionFact,
  | 'agent_display_name'
  | 'plugin_name'
  | 'plugin_icon_url'
  | 'plugin_dark_icon_url'
  | 'sub_model'
  | 'parent_model'
  | 'sub_model_source'
> {
  const agentDisplayName = optionalNonEmpty(fact.agent_display_name);
  const pluginName = optionalNonEmpty(fact.plugin_name);
  const pluginIconUrl = optionalNonEmpty(fact.plugin_icon_url);
  const pluginDarkIconUrl = optionalNonEmpty(fact.plugin_dark_icon_url);
  const subModel = optionalNonEmpty(fact.sub_model);
  const parentModel = optionalNonEmpty(fact.parent_model);
  const subModelSource =
    fact.sub_model_source === 'subagent_model_rule' ? ('subagent_model_rule' as const) : undefined;
  return {
    ...(agentDisplayName ? { agent_display_name: agentDisplayName } : {}),
    ...(pluginName ? { plugin_name: pluginName } : {}),
    ...(pluginIconUrl ? { plugin_icon_url: pluginIconUrl } : {}),
    ...(pluginDarkIconUrl ? { plugin_dark_icon_url: pluginDarkIconUrl } : {}),
    ...(subModel ? { sub_model: subModel } : {}),
    ...(parentModel ? { parent_model: parentModel } : {}),
    ...(subModelSource ? { sub_model_source: subModelSource } : {}),
  };
}

/**
 * The single validity rule shared by the writer's recovery markers and the bound
 * Turn stream filter: a frame the writer persists is never dropped by the stream.
 * Optional display fields are sanitized rather than rejecting the execution fact.
 */
export function parseSubagentExecutionFact(value: unknown): SubagentExecutionFact | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const fact = value as Record<string, unknown>;
  if (fact.eventType !== 'subagent.execution') return undefined;
  if (!(SUBAGENT_EXECUTION_STATUSES as readonly unknown[]).includes(fact.status)) return undefined;
  if (!IDENTITY_FIELDS.every((key) => typeof fact[key] === 'string' && fact[key])) return undefined;
  if (fact.parent_session_id === fact.child_session_id) return undefined;
  return {
    eventType: 'subagent.execution',
    parent_session_id: fact.parent_session_id as string,
    child_session_id: fact.child_session_id as string,
    turn_id: fact.turn_id as string,
    agent_name: fact.agent_name as string,
    status: fact.status as SubagentExecutionStatus,
    ...sanitizeOptionalFactFields(fact),
  };
}

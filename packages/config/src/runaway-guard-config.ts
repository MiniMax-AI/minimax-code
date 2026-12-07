/** Runtime policy; the extension itself never reads files or Apollo. */
export interface RunawayGuardSettings {
  readonly enabled: boolean;
  /**
   * Refuse Bunny's counted tool calls from the 6th counted round of a Turn.
   * Local config.yaml only, default false; the round count, its single
   * reminder and the turn summary run regardless. Independent of `enabled`.
   */
  readonly bunnyRoundBudgetBlock?: boolean;
}

export interface RunawayGuardOverride {
  readonly enabled?: boolean;
}

/** Missing/invalid remote values mean no override, not enabled=true. */
export function parseRunawayGuardOverride(raw: unknown): RunawayGuardOverride {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const enabled = (raw as Record<string, unknown>).enabled;
  return typeof enabled === 'boolean' ? { enabled } : {};
}

export function resolveRunawayGuardConfig(local: unknown, remote?: unknown): RunawayGuardSettings {
  return {
    enabled:
      parseRunawayGuardOverride(remote).enabled ?? parseRunawayGuardOverride(local).enabled ?? true,
    bunnyRoundBudgetBlock: readLocalBoolean(local, 'bunnyRoundBudgetBlock') ?? false,
  };
}

function readLocalBoolean(raw: unknown, key: string): boolean | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === 'boolean' ? value : undefined;
}

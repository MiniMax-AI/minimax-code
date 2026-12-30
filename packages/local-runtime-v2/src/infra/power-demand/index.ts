/**
 * Folds the Runtime's local work into one edge-triggered signal: a running Turn or an armed
 * scheduled job means this computer should stay awake. Awake policy stays with the host.
 */
export interface RuntimePowerDemand {
  setActiveTurnCount(count: number): void;
  setActiveScheduledJobCount(count: number): void;
}

export function createRuntimePowerDemand(
  onChanged: ((active: boolean) => void) | undefined,
): RuntimePowerDemand {
  let activeTurnCount = 0;
  let activeScheduledJobCount = 0;
  let active = false;

  const publish = (): void => {
    const next = activeTurnCount > 0 || activeScheduledJobCount > 0;
    if (next === active) return;
    active = next;
    try {
      onChanged?.(next);
    } catch {
      // Power policy is best-effort and must never affect Turn or Scheduler behavior.
    }
  };

  return {
    setActiveTurnCount: (count) => {
      activeTurnCount = count;
      publish();
    },
    setActiveScheduledJobCount: (count) => {
      activeScheduledJobCount = count;
      publish();
    },
  };
}

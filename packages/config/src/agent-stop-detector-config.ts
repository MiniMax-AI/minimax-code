/**
 * `AgentStopDetector` runtime tunables — wired into the daemon at boot
 * via the runtime container so operators can tune the debounce window
 * and active-span backstop without rebuilding the binary.
 *
 * ```yaml
 * agentStop:
 *   debounceMs: 500           # 0 disables debouncing entirely
 *   maxActiveSpanMs: 1800000  # 30 min; 0 disables the backstop
 * ```
 */
export interface AgentStopDetectorConfig {
  /**
   * Window in ms for coalescing terminal `session.*` events before the
   * detector evaluates AgentStop gates. Default 500ms. Setting `0`
   * effectively disables debouncing — every terminal event triggers a
   * synchronous re-evaluation, which is generally only useful in tests.
   */
  debounceMs: number;
  /**
   * Maximum continuous producer-active span (in ms) before the detector
   * forces an `AgentStop` even when the inbox is non-empty. Default 30
   * minutes. Set to `0` to disable the backstop entirely (the detector
   * still fires on natural idle).
   */
  maxActiveSpanMs: number;
}

/** Default tunables. config.ts spreads this so each resolve starts from a fresh object. */
export const AGENT_STOP_DETECTOR_DEFAULTS: Readonly<AgentStopDetectorConfig> = {
  debounceMs: 500,
  maxActiveSpanMs: 30 * 60 * 1000, // 30 min
};

// ── AgentStop detector config parsing ───────────────────────────

export function parseAgentStopDetectorConfig(
  raw: Record<string, unknown>,
): AgentStopDetectorConfig {
  const defaults = AGENT_STOP_DETECTOR_DEFAULTS;
  const obj = raw.agentStop;
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ...defaults };
  }
  const o = obj as Record<string, unknown>;
  const rawDebounce = o.debounceMs;
  const rawSpan = o.maxActiveSpanMs;
  // `0` is a meaningful operator opt-out for both knobs (no debounce, no
  // active-span backstop). Reject negatives / non-finite values back to
  // defaults so a malformed config can't silently disable the detector.
  return {
    debounceMs:
      typeof rawDebounce === 'number' && Number.isFinite(rawDebounce) && rawDebounce >= 0
        ? rawDebounce
        : defaults.debounceMs,
    maxActiveSpanMs:
      typeof rawSpan === 'number' && Number.isFinite(rawSpan) && rawSpan >= 0
        ? rawSpan
        : defaults.maxActiveSpanMs,
  };
}

// ── Bunny beta switch (config.yaml `bunny`) ──────────────────────

/**
 * The user's own choice for the Bunny beta. Apollo `force_disabled: true`
 * overrides it to off. Absent means the user never chose; `resolveBunnyEnabled` turns that into the effective value (Apollo
 * allowlist / rollout bucket, then the remote default, then the build default:
 * on outside prod, off in prod). Off pauses Bunny entry points and background work
 * without deleting any Bunny data.
 */
export interface BunnyConfig {
  enabled?: boolean;
  /**
   * Local-only switch for Bunny's own memory, off unless set to `true` in config.yaml: the idle
   * timer, capture, daily lint, the `<bunny-memory>` block and memory paragraphs of the prompt, the
   * `remember` tool and the memory settings page. Settings never write it. Off leaves the memory
   * files on disk untouched and keeps them out of every Turn's context.
   */
  memory?: { enabled?: boolean };
  /**
   * Local-only switch for Bunny's read-only verification helper sub-agent, on unless set to `false`
   * in config.yaml: gives Bunny's main conversation the read-only verifier sub-agent (foreground
   * `task`) and the prompt paragraphs that steer verification to it. Settings never write it; a
   * Bench profile sets it directly.
   */
  helperAgents?: boolean;
  /**
   * Local-only switch for the async review gate, off unless set to `true` in config.yaml.
   * On, a task Bunny dispatched a review for (`assignment_create(review_of=...)`) can only be
   * concluded once that review reported a verdict and Bunny read it. Off, `review_of` and
   * `assignment_claim_verdict` are omitted from the tool surface, nothing writes the review link,
   * the gate never holds anything, and Bunny verifies through read-only sub-agents instead of
   * opening a separate review assignment.
   *
   * One flag covers the whole feature: the gate, the review-dispatch paragraphs of the prompt and
   * the tool surface that steers Bunny into dispatching review assignments. Settings never write it.
   *
   * The default is not here. This field records what config.yaml said, and "never chose" stays
   * distinct from an explicit boolean so {@link isBunnyVerdictGateEnabledInConfig} owns the default.
   */
  verdictGate?: boolean;
  /** 关闭后保留已有外部任务的历史和删除能力。 */
  externalHarness?: boolean;
  /** 只由 Runtime 从 Apollo 填入，不接受 config.yaml 覆盖。 */
  readonly externalAssistantIds?: readonly string[];
  readonly recommendedExternalAssistantIds?: readonly string[];
  /**
   * `bunny.reviewChecks`: the `<review-checks>` block on task reports (review tier and typed
   * completion checks' results, as hints only). On unless config.yaml sets it to false.
   */
  reviewChecks?: boolean;
}

export function parseBunnyConfig(raw: Record<string, unknown>): BunnyConfig {
  const value = raw.bunny;
  const record =
    value != null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const memory = record.memory;
  const memoryRecord =
    memory != null && typeof memory === 'object' && !Array.isArray(memory)
      ? (memory as Record<string, unknown>)
      : {};
  // "Never chose" stays distinct from an explicit `false`, as for prompt
  // suggestion: the effective default depends on the remote policy.
  return {
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    // Only an explicit `true` turns Bunny memory on; a missing or malformed value reads as off.
    ...(typeof memoryRecord.enabled === 'boolean'
      ? { memory: { enabled: memoryRecord.enabled } }
      : {}),
    ...(typeof record.helperAgents === 'boolean' ? { helperAgents: record.helperAgents } : {}),
    ...(typeof record.verdictGate === 'boolean' ? { verdictGate: record.verdictGate } : {}),
    ...(typeof record.externalHarness === 'boolean'
      ? { externalHarness: record.externalHarness }
      : {}),
    ...(typeof record.reviewChecks === 'boolean' ? { reviewChecks: record.reviewChecks } : {}),
  };
}

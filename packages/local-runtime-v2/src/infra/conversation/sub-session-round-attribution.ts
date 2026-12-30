/**
 * Who a Session round started by another Turn belongs to.
 *
 * A Turn can start a round in another Session: a subagent task (foreground,
 * background, the verifier), a `task_append` that activates a new round, a
 * hosted code review, or a `session send` to one of its sub-sessions. The
 * local-runtime-v2 Goal owner charges such rounds to the Goal whose Turn
 * started them, so it must learn the pairing before the round sends its first
 * request; afterwards neither the parent Turn nor the Goal Turn history may
 * still exist. Local runtime only reports the pairing; whether a Goal owns it
 * is decided by the bound owner.
 */
export interface SubSessionRoundAttribution {
  /**
   * `parentTurnId` in `parentSessionId` asked for the round `childTurnId`.
   * Awaited before the round is delivered; implementations never throw.
   */
  attributeRound(input: {
    readonly parentSessionId: string;
    readonly parentTurnId: string;
    readonly childSessionId?: string;
    readonly childTurnId: string;
    /** The background task kind when the round belongs to a task row (subagent, workflow, …). */
    readonly kind?: string;
  }): Promise<void>;
  /** The requested round never started as its own Turn (merged into another, or rejected). */
  forgetRound(childTurnId: string): void;
}

import type { PiBeforeLlmCallHook, PiBeforeLlmCallPhase } from '@mavis/agent-core/pi-turn-runner';

/**
 * One Tool Search context hook registered at two places in the before-LLM
 * pipeline. It only rewrites the request (never history), inserting the
 * catalog right after the latest compaction summary:
 * - `iteration` goes first, ahead of the execution reminders
 *   (`prepareTurnReminders`);
 * - `initial` goes after every other hook of the Turn's first request,
 *   `afterCompactionBeforeLlmCallHooks`, the generic execution reminders and
 *   the request-only reminder included. The runner's placement of the Memory
 *   summary, background and session identity markers before the current user
 *   tolerates a request-only insertion either way, so this slot is not
 *   required for correctness.
 *
 * The catalog lands in the same place in both phases: right after the latest
 * compaction summary, ahead of any durable post-compaction markers (such as
 * `session_identity_reminder` and `ptc_compaction_reminder`), so subsequent
 * iterations, later Turns and the shared-prefix checkpoint share one prefix.
 */
export interface ToolSearchContextHooks {
  readonly iteration: PiBeforeLlmCallHook;
  readonly initial: PiBeforeLlmCallHook;
}

export function toolSearchContextHooks(hook: PiBeforeLlmCallHook): ToolSearchContextHooks {
  const inPhase =
    (phase: PiBeforeLlmCallPhase): PiBeforeLlmCallHook =>
    (input) =>
      input.phase === phase ? hook(input) : undefined;
  return { iteration: inPhase('iteration'), initial: inPhase('initial') };
}

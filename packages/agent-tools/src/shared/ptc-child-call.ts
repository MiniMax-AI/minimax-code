/**
 * True for a tool call made from inside a run_code program (PTC). Agent Core
 * puts `parentToolCallId` only on the context of such a child call
 * (agent-core pi-turn-runner/ptc-tool-executor.ts); top-level calls never
 * carry it.
 *
 * The Desktop output caps (desktop/output-limit.ts, and the token caps of
 * mavis, memory and web_fetch) exist to keep the model's context small. A
 * child result goes to the program, not to the model: only run_code's return
 * value reaches the model, and that is cut at 64 KiB (harness runner/ptc
 * run-code-tool.ts). So child calls skip these caps and the program gets the
 * whole result; with a cut copy it had to page the same data in many small
 * calls (MCT-202610-WU32LQU4: 92 reads of one session). The size of a child
 * result is bounded by the PTC bridge instead (16 MiB per result, harness
 * execution/ptc/contracts.ts). Without `parentToolCallId` every tool keeps
 * its caps, text and details unchanged.
 *
 * It lives in `shared/` because both the Desktop and the cloud tool layers
 * read it; `desktop/output-limit.ts` re-exports it for existing callers.
 */
export function isPtcChildCall(ctx: { readonly parentToolCallId?: string }): boolean {
  return typeof ctx.parentToolCallId === 'string' && ctx.parentToolCallId.length > 0;
}

/**
 * Reasoning the output limit cut off before any visible text, which output-limit recovery keeps
 * and continues, so it is not a final response. agent-host may not import
 * `@mavis/context-manager` (agent-host-boundary architecture test), so the check lives here; a
 * test pins it to that package's `isOutputLimitCutOff`, which decides what recovery continues.
 * A leaf module with no imports, so both the final-response test and Bunny's ending follow-up can
 * use it without an import cycle.
 */
export function isOutputLimitCutOffResponse(message: {
  readonly stopReason: string;
  readonly content: readonly { readonly type: string; readonly text?: unknown }[];
}): boolean {
  return (
    message.stopReason === 'length' &&
    !message.content.some(
      (block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '',
    )
  );
}

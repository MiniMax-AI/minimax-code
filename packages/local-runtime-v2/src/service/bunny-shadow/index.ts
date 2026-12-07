export function readShadowOverlay(_sessionId?: unknown): undefined {
  return undefined;
}
export function readShadowConclusions(_sessionId?: unknown): readonly never[] {
  return [];
}
export function preForkConclusions(
  _sessionId?: unknown,
): { readonly concludedAt: (sessionId: string) => number | undefined; readonly conclusions: readonly never[] } | undefined {
  return undefined;
}
export function shadowShownTime(_nowMs?: unknown): ((ms: number) => number) | undefined {
  return undefined;
}
export interface BunnyShadowCaseOverlay {
  readonly conclusions?: readonly never[];
}

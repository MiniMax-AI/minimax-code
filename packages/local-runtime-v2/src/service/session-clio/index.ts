export type LocalEvalReporterFactory = any;
export type SessionClioCompositionOverrides = any;
export type SessionClioOwnerOptions = any;
export type RuntimeSessionClioOptions = any;
export interface SessionClioComposition {
  readonly capture?: any;
  start(): void;
  close(): Promise<void>;
}
export function initializeSessionClio(..._args: any[]): SessionClioComposition | undefined { return undefined; }
export function composeOwnerSessionClio(..._args: any[]): SessionClioComposition | undefined { return undefined; }
export function sessionClioSteeringQueryId(..._args: any[]): string { return ""; }
export function sessionClioQueuedQueryId(..._args: any[]): string { return ""; }
export function sessionClioDirectQueryId(..._args: any[]): string { return ""; }
export function beginLocalEvalTurn(..._args: any[]): any { return undefined; }
export function finishLocalEvalTurn(..._args: any[]): void {}
export function observeApprovedLocalEvalAssistantMessages(..._args: any[]): () => void { return () => {}; }
export function withLocalEvalReporting(...args: any[]): any {
  const fn = args.find((a) => typeof a === "function");
  return fn ? fn() : undefined;
}

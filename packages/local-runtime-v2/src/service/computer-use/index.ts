export const COMPUTER_USE_TOOL_NAMES: readonly string[] = [];
export interface ComputerUseSelectionResolver {
  resolveComputerUseSelection?(input: { readonly sessionId: string; readonly selection?: boolean }): Promise<boolean>;
}
export function createComputerUseTaskGrantStore(
  _facts?: ComputerUseSelectionResolver,
): { save(sessionId: string): Promise<boolean> } | undefined {
  return undefined;
}
export interface ComputerUseTurnToolSafetyGuard {
  beforeToolCall(input: any, signal?: AbortSignal): Promise<any>;
  afterToolCall(input: any, signal?: AbortSignal): Promise<any>;
}
export function createComputerUseTurnToolSafetyGuard(): ComputerUseTurnToolSafetyGuard {
  return {
    beforeToolCall: async () => undefined,
    afterToolCall: async () => undefined,
  };
}

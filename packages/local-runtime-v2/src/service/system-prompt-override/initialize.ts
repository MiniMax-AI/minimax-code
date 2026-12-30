import { SystemPromptOverrideService } from './service.js';
import type { SystemPromptOverrideServiceOptions } from './service.js';

/**
 * The development System Prompt override reaches only local Desktop
 * conversations: the SSH app-server, TUI and CLI owners compose nothing (the
 * TUI keeps its `--system-prompt` flags).
 */
export function initializeSystemPromptOverride(
  options: SystemPromptOverrideServiceOptions & { readonly runtimeOwnerKind?: string },
): SystemPromptOverrideService | undefined {
  if (options.runtimeOwnerKind !== 'electron') return undefined;
  return new SystemPromptOverrideService(options);
}

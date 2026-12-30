export { AgentShellService } from './agent-shell.service.js';
export { initializeAgentShellService, bindAgentShellService } from './initialize.js';
export { parseResolvedAgentShell } from './shell-snapshot.js';
export { parseAgentShellPreference, toPermissionShellFamily } from './contracts.js';
export type {
  AgentShellCapture,
  AgentShellFamily,
  AgentShellPreference,
  AgentShellStatus,
  ResolvedAgentShell,
} from './contracts.js';

export { normalizeWindowsShellBase } from './shell-prompt.js';

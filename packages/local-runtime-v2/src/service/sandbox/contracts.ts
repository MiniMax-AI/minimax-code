import type {
  LocalSandboxBashExecutionPort,
  LocalSandboxBashOperationsFactory,
} from '@mavis/agent-tools/desktop';

import type { ResolvedAgentShell } from '../agent-shell/index.js';

export type SessionShellBinding = Pick<ResolvedAgentShell, 'family' | 'executablePath'>;

export interface DeferredLocalSandboxBashOperationsFactory extends LocalSandboxBashExecutionPort {
  resolveShell(sessionId: string): Promise<SessionShellBinding | undefined>;
  bindShellResolver(resolve: (sessionId: string) => Promise<SessionShellBinding | undefined>): void;
  bind(factory: LocalSandboxBashOperationsFactory): void;
}

import { AgentShellService, type AgentShellServiceOptions } from './agent-shell.service.js';
import { createWindowsShellDetector } from './windows-shell-detector.js';
import {
  toPermissionShellFamily,
  type AgentShellCapture,
  type ResolvedAgentShell,
} from './contracts.js';
import type { AppDb } from '../../infra/db/client.js';
import { readPreferenceValue, upsertPreferenceValue } from '../../infra/db/preference-values.js';

export function bindAgentShellService(
  service: AgentShellService,
  ports: {
    readonly sessions: Parameters<AgentShellService['bindSessions']>[0]['get'];
    readonly records: {
      mutateSession(
        sessionId: string,
        fields: { agentShell: ResolvedAgentShell },
      ): Promise<unknown>;
      bindAgentShellCapture(capture: (parent?: string | null) => Promise<AgentShellCapture>): void;
    };
    readonly preparation: {
      bindAgentShellResolver(
        resolve: (id: string) => Promise<ResolvedAgentShell | undefined>,
      ): void;
    };
    readonly bindPermissions?: (
      resolve: (id: string) => Promise<'posix' | 'powershell' | undefined>,
    ) => void;
  },
): void {
  service.bindSessions({
    get: ports.sessions,
    save: (id, shell) => ports.records.mutateSession(id, { agentShell: shell }),
  });
  ports.records.bindAgentShellCapture((parent) => service.captureNew(parent));
  ports.preparation.bindAgentShellResolver((id) => service.resolveSession(id));
  ports.bindPermissions?.(async (id) => {
    const shell = await service.ensureSession(id);
    return shell ? toPermissionShellFamily(shell) : undefined;
  });
  // No discovery before the Runtime is ready: a probe that takes the process down would
  // otherwise fail startup. Session creation, chat preparation and Bash still start the
  // background discovery on demand.
}

export function initializeAgentShellService(
  options: Pick<AgentShellServiceOptions, 'nowMs' | 'onDiscoveryActivityChanged'> & {
    readonly db: AppDb;
  },
): AgentShellService {
  return new AgentShellService({
    ...options,
    preferences: {
      get: async (key) => readPreferenceValue(options.db, key),
      set: async (key, value) => upsertPreferenceValue(options.db, key, value),
    },
    platform: process.platform,
    detector: createWindowsShellDetector(),
  });
}

import type { AppDb } from '../../infra/db/client.js';
import type { HostProcessConnectorGateway } from '../host-connector-system/index.js';
import type { MiniAppAgentGateway } from './agent/contracts.js';
import { HostMiniAppPortRegistry } from './process/node-runtime/port-registry.js';
import { DrizzleMiniAppStateStore } from './supervisor/state.repository.js';
import type { MiniAppCandidate, MiniAppSupervisor, MiniAppToolGateway } from './contracts.js';
import type { MiniAppGrants, MiniAppGrantWaits } from './grant/index.js';
import type { MiniAppHostRequestActivity } from './memory/index.js';
import { createMiniAppHostConnectorSessionFactory } from './process/host-connector/host-connector.js';
import { createMiniAppNodeRuntimeAdapter } from './process/node-runtime/node-runtime.js';
import { DefaultMiniAppSupervisor } from './supervisor/supervisor.js';

export interface InitializeMiniAppSupervisorOptions {
  readonly db: AppDb;
  readonly connectorGateway: HostProcessConnectorGateway;
  /** Without a tool gateway, declared tool access returns `TOOL_UNAVAILABLE`. */
  readonly toolGateway?: MiniAppToolGateway;
  /** Absent keeps every Mini App on deny-all Agent access (`NOT_PERMITTED`). */
  readonly agentGateway?: MiniAppAgentGateway;
  /** The user's grants, judged by the Connector session at every call. Absent: all allowed. */
  readonly grants?: MiniAppGrants;
  /** Where backend calls needing a grant not chosen yet wait. Absent: they fail at once. */
  readonly grantWaits?: MiniAppGrantWaits;
  /** Hears every request a backend sends the Host and when it ends (the memory manager's `active`). */
  readonly hostRequestActivity?: MiniAppHostRequestActivity;
  readonly logger?: {
    warn(fields: Record<string, unknown>, message: string): void;
    error(fields: Record<string, unknown>, message: string): void;
    info?(fields: Record<string, unknown>, message: string): void;
  };
  readonly verifyCandidate: (candidate: MiniAppCandidate) => Promise<boolean>;
  readonly materializePackage: (input: {
    readonly sourceRoot: string;
    readonly targetRoot: string;
  }) => Promise<void>;
  readonly resolvePluginDataDir: (pluginId: string) => string | Promise<string>;
  readonly productReservedPorts?: ReadonlySet<number>;
  readonly nowMs?: () => number;
  readonly closeTimeoutMs?: number;
  readonly logCapacity?: number;
}

/** Host-only production assembly seam. Recovery starts later through RuntimeServices.ready(). */
export function initializeMiniAppSupervisor(
  options: InitializeMiniAppSupervisorOptions,
): MiniAppSupervisor {
  const ports = new HostMiniAppPortRegistry(options.productReservedPorts);
  const nodeRuntime = createMiniAppNodeRuntimeAdapter({
    resolvePluginDataDir: options.resolvePluginDataDir,
    verifyCandidate: options.verifyCandidate,
    materializePackage: options.materializePackage,
    isPortReserved: (input) => ports.isReserved(input),
    reservePort: (input) => ports.reserve(input),
    hostConnectorSessionFactory: createMiniAppHostConnectorSessionFactory({
      gateway: options.connectorGateway,
      ...(options.agentGateway ? { agentGateway: options.agentGateway } : {}),
      ...grantOptions(options),
      ...(options.toolGateway ? { toolGateway: options.toolGateway } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.hostRequestActivity ? { activity: options.hostRequestActivity } : {}),
    }),
  });
  const supervisor = new DefaultMiniAppSupervisor({
    stateStore: new DrizzleMiniAppStateStore(options.db),
    nodeRuntime,
    ...(options.logger ? { logger: options.logger } : {}),
    verifyCandidate: options.verifyCandidate,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    ...(options.closeTimeoutMs ? { closeTimeoutMs: options.closeTimeoutMs } : {}),
    ...(options.logCapacity ? { logCapacity: options.logCapacity } : {}),
  });
  return supervisor;
}

function grantOptions({
  grants,
  grantWaits,
}: InitializeMiniAppSupervisorOptions): Pick<
  InitializeMiniAppSupervisorOptions,
  'grants' | 'grantWaits'
> {
  return { ...(grants ? { grants } : {}), ...(grantWaits ? { grantWaits } : {}) };
}

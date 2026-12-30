import type { RuntimeConversation, ConversationModelSelection } from '@mavis/conversation-contract';

import type { LocalAgentService } from '../../service/agent/index.js';
import type { BunnyWorklineService } from '../../service/bunny/index.js';
import {
  createPeerRuntimeRegistry,
  type PeerRuntimeHost,
  type PeerRuntimeRegistry,
} from '../../service/peer-runtime/index.js';
import type { SessionSystemOwner } from '../../service/session-system/index.js';
import {
  ExternalAssignmentExecutor,
  RemoteAssignmentCoordinator,
  routeAssignmentAssets,
  routeAssignmentFacts,
  SshAssignmentGate,
  TaskFilesService,
  type AssignmentOptions,
  type RemoteReportSignal,
} from '../../service/assignment/index.js';
import { servesDesktopClients } from './runtime-client-capabilities.js';

export function composeExternalAssignmentExecutor(deps: {
  readonly runtimeOwnerKind?: string;
  readonly bunnyDb: ConstructorParameters<typeof ExternalAssignmentExecutor>[0]['bunnyDb'];
  readonly bunnyStore: {
    readonly unavailable?: string;
    hasData(): boolean;
    open?: () => void;
    whenOpened?: (listener: () => void) => void;
  };
  readonly sessionSystem: SessionSystemOwner;
  readonly conversation: RuntimeConversation;
  readonly eventBus: AssignmentOptions['events'];
  readonly facts: AssignmentOptions['facts'];
  readonly assets: AssignmentOptions['assets'];
  readonly taskAgent: AssignmentOptions['agents']['taskAgent'];
  readonly taskModelCheck?: (model: ConversationModelSelection) => Promise<void>;
  readonly listAvailableSkills?: (projectDir: string) => Promise<readonly string[]>;
  readonly logger: AssignmentOptions['logger'];
  readonly nowMs: () => number;
}): ExternalAssignmentExecutor | undefined {
  if (deps.runtimeOwnerKind !== undefined && !servesDesktopClients(deps.runtimeOwnerKind)) {
    return undefined;
  }
  const executor = new ExternalAssignmentExecutor({
    bunnyDb: deps.bunnyDb,
    acceptPermissionSnapshot: deps.runtimeOwnerKind === 'app-server',
    storeGate: {
      get unavailable() {
        return deps.bunnyStore.unavailable;
      },
      hasData: () => deps.bunnyStore.hasData(),
      open: () => deps.bunnyStore.open?.(),
    },
    sessions: deps.sessionSystem.repositories.sessions,
    records: deps.sessionSystem.sessions.records,
    conversation: deps.conversation,
    facts: deps.facts,
    assets: deps.assets,
    events: deps.eventBus,
    agents: { taskAgent: deps.taskAgent },
    ...(deps.taskModelCheck ? { checkModel: deps.taskModelCheck } : {}),
    ...(deps.listAvailableSkills ? { listAvailableSkills: deps.listAvailableSkills } : {}),
    logger: deps.logger,
    nowMs: deps.nowMs,
  });
  deps.bunnyStore.whenOpened?.(() => executor.tasks.initializeIndex());
  return executor;
}

export function composeRemoteCoordinator(deps: {
  readonly peerRuntimeHost?: PeerRuntimeHost;
  readonly questions: ConstructorParameters<typeof RemoteAssignmentCoordinator>[0]['questions'];
  readonly permission: NonNullable<
    ConstructorParameters<typeof RemoteAssignmentCoordinator>[0]['permission']
  >;
  readonly bunnyDb: ConstructorParameters<typeof RemoteAssignmentCoordinator>[0]['bunnyDb'];
  readonly sessionSystem: SessionSystemOwner;
  readonly worklines: BunnyWorklineService;
  readonly agentService: LocalAgentService;
  readonly localFacts: AssignmentOptions['facts'];
  readonly localAssets: AssignmentOptions['assets'];
  readonly logger: AssignmentOptions['logger'];
  readonly nowMs: () => number;
  readonly onRemoteReport: (signal: RemoteReportSignal) => Promise<void>;
  readonly onTaskChanged: (sessionId: string) => void;
  readonly onRemoteSlotReleased: NonNullable<
    ConstructorParameters<typeof RemoteAssignmentCoordinator>[0]['onRemoteSlotReleased']
  >;
  readonly onRemoteTurnStarted: NonNullable<
    ConstructorParameters<typeof RemoteAssignmentCoordinator>[0]['onRemoteTurnStarted']
  >;
  readonly onClosedBackgroundTasks: NonNullable<
    ConstructorParameters<typeof RemoteAssignmentCoordinator>[0]['onClosedBackgroundTasks']
  >;
}) {
  if (!deps.peerRuntimeHost) {
    return {
      peerRegistry: undefined,
      remoteCoordinator: undefined,
      facts: deps.localFacts,
      assets: deps.localAssets,
    };
  }
  const peerRegistry = createPeerRuntimeRegistry(deps.peerRuntimeHost);
  const remoteCoordinator = new RemoteAssignmentCoordinator({
    bunnyDb: deps.bunnyDb,
    registry: peerRegistry,
    permission: deps.permission,
    questions: deps.questions,
    tasks: deps.sessionSystem.repositories.assignmentTasks,
    worklines: deps.worklines,
    agents: {
      displayName: async (name) => (await deps.agentService.get(name)).displayName,
    },
    onRemoteReport: deps.onRemoteReport,
    onTaskChanged: deps.onTaskChanged,
    onRemoteTurnStarted: deps.onRemoteTurnStarted,
    onRemoteSlotReleased: deps.onRemoteSlotReleased,
    onClosedBackgroundTasks: deps.onClosedBackgroundTasks,
    logger: deps.logger,
    nowMs: deps.nowMs,
  });
  return {
    peerRegistry,
    remoteCoordinator,
    facts: routeAssignmentFacts({
      local: deps.localFacts,
      remote: remoteCoordinator.facts,
      tasks: deps.sessionSystem.repositories.assignmentTasks,
    }),
    assets: routeAssignmentAssets({
      local: deps.localAssets,
      remote: remoteCoordinator.facts,
      tasks: deps.sessionSystem.repositories.assignmentTasks,
    }),
  };
}

export function buildSshBunnyServices(deps: {
  readonly sessionSystem: SessionSystemOwner;
  readonly assignmentExecutor?: ExternalAssignmentExecutor;
  readonly peerRegistry?: PeerRuntimeRegistry;
  readonly remoteCoordinator?: RemoteAssignmentCoordinator;
}) {
  const { sessionSystem, assignmentExecutor, peerRegistry, remoteCoordinator } = deps;
  const taskFiles = new TaskFilesService({
    sessions: sessionSystem.repositories.sessions,
    tasks: sessionSystem.repositories.assignmentTasks,
    ...(peerRegistry ? { registry: peerRegistry } : {}),
    ...(remoteCoordinator ? { remoteFacts: remoteCoordinator.facts } : {}),
  });
  const sshAssignmentGate = new SshAssignmentGate({
    sessions: sessionSystem.repositories.sessions,
    tasks: sessionSystem.repositories.assignmentTasks,
    ...(peerRegistry ? { peerRegistry } : {}),
    ...(remoteCoordinator ? { remoteFacts: remoteCoordinator.facts } : {}),
  });
  return {
    taskFiles,
    sshAssignmentGate,
    ...(assignmentExecutor ? { assignmentExecutor, externalTasks: assignmentExecutor.tasks } : {}),
    ...(peerRegistry ? { peerRegistry } : {}),
    ...(remoteCoordinator ? { remoteCoordinator } : {}),
  };
}

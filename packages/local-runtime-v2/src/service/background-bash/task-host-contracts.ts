import type {
  ConversationPluginAgentDefinition,
  ConversationTaskModelSelection,
  ConversationTaskToolEntry,
  RuntimeConversation,
} from '@mavis/conversation-contract';
import type { MetricsClient } from '../../infra/logging/metrics.js';
import type { LocalBashCompletion } from '../../infra/observability/bash-completion-correlation.js';
import type { AgentReferenceResolver, SubagentTelemetryHost } from '../agent/index.js';
import type { LocalBackgroundTaskService, BackgroundTaskRuntime } from '@mavis/agent-tools/desktop';
import type { LocalRuntimeConfig } from '../../infra/config/types.js';
import type { LocalSessionRecord } from '../../infra/conversation/session-record.js';
import type { MatrixToolLogger } from '@mavis/agent-tools/desktop';

/** Product capabilities used by Task and background Bash adapters. */
export interface LocalTaskRunnerHost extends SubagentTelemetryHost {
  readonly agentResolver: AgentReferenceResolver;
  readonly getSessionAgentDefinition?: (
    sessionId: string,
  ) => Promise<{ readonly definition?: object } | undefined>;
  readonly runtimeConversation?: RuntimeConversation;
  /**
   * Trusted host capability. Electron enables direct admission for a newly
   * created task child; other local runners retain queue-compatible submission.
   */
  readonly useImmediateTaskAdmission?: boolean;
  readonly agentRoutes: {
    createSession(input: {
      agentName?: string;
      workspaceDir: string;
      sessionType?: 'root' | 'branch';
      sessionKind?: 'task';
      title?: string | null;
      parentSessionId?: string | null;
      visibility?: 'visible' | 'hidden';
      purpose?: string;
      runLocation?: LocalSessionRecord['runLocation'];
      appMode?: LocalSessionRecord['appMode'];
      isDefaultWorkspace?: LocalSessionRecord['isDefaultWorkspace'];
      effectiveModel?: LocalSessionRecord['effectiveModel'];
      effectiveModelVariant?: LocalSessionRecord['effectiveModelVariant'];
      taskModelSelection?: ConversationTaskModelSelection;
      /** Set only by the Task tool execution chain; other task-kind creators leave it unset. */
      taskToolEntry?: ConversationTaskToolEntry;
      pluginAgentDefinition?: ConversationPluginAgentDefinition;
    }): Promise<LocalSessionRecord>;
    listLocalAgents(): Promise<Array<{ name: string; displayName: string }>>;
    getLocalAgent?(
      name: string,
      options?: { readonly includeContent?: boolean },
    ): Promise<{ displayName?: string } | undefined>;
  };
  readonly backgroundTaskService: LocalBackgroundTaskService;
  readonly backgroundTasks: BackgroundTaskRuntime;
  /** Re-dispatch a Session queue a terminal task stopped blocking. */
  wakeSessionQueueAfterDependencyRelease(sessionId: string): void;
  readonly metricsClient?: MetricsClient;
  readonly matrixLogger?: MatrixToolLogger;
  readonly recordSessionBashCompletion?: (
    sessionId: string,
    completion: LocalBashCompletion,
  ) => void;
  configGetter(): LocalRuntimeConfig;
  nowMs(): number;
  resolveDefaultWorkspaceDir(): string;
}

export interface LocalTaskRunnerHostWithSessionLookup extends LocalTaskRunnerHost {
  getSessionById(sessionId: string): Promise<LocalSessionRecord | undefined>;
}

import type { RuntimeConversation } from '@mavis/conversation-contract';
import type {
  BackgroundTask,
  BackgroundTaskPatch,
  BackgroundTaskReminderSnapshot,
  BackgroundTaskCheckpointSnapshot,
  TaskQuery,
  TaskListResult,
  TaskOutputChunk,
  TaskOutputRef,
} from '@mavis/background-task/local';
import type {
  LocalRuntimeToolContext,
  LocalTaskOutputReadOptions,
  LocalTaskOutputReadResult,
  LocalBashAdapter,
  LocalBackgroundBashExecutor,
} from './types.js';
import type { MatrixToolLogger } from '../cloud/matrix-tools/types.js';

export interface BackgroundTaskSession {
  sessionId: string;
  workspaceDir?: string;
  sessionType?: string;
  parentSessionId?: string | null;
  sessionKind?: string;
  visibility?: string;
  purpose?: string;
  archived?: boolean;
}
export function isBackgroundTaskChildSession(session: BackgroundTaskSession): boolean {
  if (!session.parentSessionId) return false;
  if (session.sessionKind === 'task') return true;
  return (
    session.sessionType === 'branch' &&
    session.visibility === 'hidden' &&
    (session.sessionKind === undefined ||
      ['local-task:', 'local-background-task:', 'team-plan:'].some((prefix) =>
        session.purpose?.trim().startsWith(prefix),
      ))
  );
}
export interface BackgroundTaskRuntimeOwner {
  readonly ownerId: string;
  isOwnerAlive(ownerId: string): boolean | undefined;
}
export interface LocalBackgroundTaskService {
  bindRuntimeOwner(owner: BackgroundTaskRuntimeOwner): void;
  create(task: BackgroundTask): Promise<BackgroundTask>;
  get(
    ctxOrTaskId: LocalRuntimeToolContext | string,
    maybeTaskId?: string,
  ): Promise<BackgroundTask | undefined>;
  list(
    ctxOrQuery: LocalRuntimeToolContext | TaskQuery,
    maybeQuery?: TaskQuery,
  ): Promise<TaskListResult>;
  reminderSnapshot(
    session: string | BackgroundTaskSession,
  ): Promise<BackgroundTaskReminderSnapshot>;
  waitForTaskChange(
    ownerSessionId: string,
    taskIds: readonly string[],
    signal: AbortSignal,
  ): Promise<void>;
  captureCheckpointSnapshot(
    ownerSessionId: string,
  ): Promise<BackgroundTaskCheckpointSnapshot | undefined>;
  markDelivered(ownerSessionId: string, taskIds: string[]): Promise<BackgroundTask[]>;
  reconcileStartupLostTasks(options?: {
    reason?: string;
    createdBeforeMs?: number;
    recoveredTurnIds?: readonly string[];
  }): Promise<BackgroundTask[]>;
  hasPendingStartupRecovery(): boolean;
  pollStartupLostTasks(): Promise<boolean>;
  readOutput(
    ctxOrTaskId: LocalRuntimeToolContext | string,
    taskIdOrOptions?: string | LocalTaskOutputReadOptions,
    readOptions?: LocalTaskOutputReadOptions,
  ): Promise<LocalTaskOutputReadResult>;
  stop(
    ctxOrTaskId: LocalRuntimeToolContext | string,
    taskIdOrReason?: string,
    reason?: string,
  ): Promise<BackgroundTask | undefined>;
  patch(taskId: string, patch: BackgroundTaskPatch): Promise<BackgroundTask>;
  patchIfNotTerminal(
    taskId: string,
    patch: BackgroundTaskPatch,
  ): Promise<{ task: BackgroundTask; patched: boolean }>;
  appendOutput(
    chunk: TaskOutputChunk,
    options?: { persistProgress?: boolean },
  ): Promise<TaskOutputRef>;
  finalizeOutput(taskId: string, summary?: string): Promise<void>;
}
export interface BackgroundTaskAdmission {
  bind(settled: Promise<void>): void;
  release(): void;
  identify(taskId: string): void;
}
/**
 * Receives which parent Turn asked for a task row's child round, so the Goal
 * owner can charge that round before its first model request. Implementations
 * never throw.
 */
export interface BackgroundTaskRoundAttribution {
  attributeRound(input: {
    readonly parentSessionId: string;
    readonly parentTurnId: string;
    readonly childSessionId?: string;
    readonly childTurnId: string;
    readonly kind?: string;
  }): Promise<void>;
}
export interface BackgroundTaskHost {
  readonly backgroundTaskService: LocalBackgroundTaskService;
  readonly backgroundTasks: BackgroundTaskRuntime;
  readonly runtimeConversation?: RuntimeConversation;
  readonly matrixLogger?: MatrixToolLogger;
  readonly metricsClient?: {
    counter(name: string, value: number, labels?: Record<string, string>): void;
    histogram(name: string, value: number, labels?: Record<string, string>): void;
  };
  readonly recordSessionBashCompletion?: (
    sessionId: string,
    completion: { endedAt: number; durationMs: number },
  ) => void;
  getSessionById(sessionId: string): Promise<BackgroundTaskSession | undefined>;
  configGetter(): { dataDir: string };
  nowMs(): number;
  resolveDefaultWorkspaceDir(): string;
  wakeSessionQueueAfterDependencyRelease(sessionId: string): void;
  /** Late-bound Goal owner; read on every task row creation. */
  readonly subSessionRoundAttribution?: BackgroundTaskRoundAttribution;
}
export function requireBackgroundTaskConversation(host: BackgroundTaskHost): RuntimeConversation {
  if (!host.runtimeConversation)
    throw new Error('Background tasks require the RuntimeConversation owner');
  return host.runtimeConversation;
}
export interface UserStopAbortResult {
  readonly status: 'aborted' | 'released' | 'abort-timeout' | 'not-running' | 'turn-mismatch';
  readonly turnId?: string;
}
export interface UserStopCascadeHandle {
  accept(how: 'controller_accepted' | 'not_running'): Promise<void>;
  markBoundary(source: 'released' | 'not_running'): void;
  complete(result: UserStopAbortResult): void;
  cancel(reason: string): void;
}
export interface UserStopCascade {
  begin(sessionId: string): UserStopCascadeHandle | undefined;
}
export function backgroundTaskNotificationReceiptId(taskId: string): string {
  return `background-task-notification:${taskId}`;
}

export interface BackgroundTaskRuntime {
  readonly service: LocalBackgroundTaskService;
  buildBashAdapter(
    session: BackgroundTaskSession,
    executor?: LocalBackgroundBashExecutor,
  ): LocalBashAdapter;
  admit(abort?: (reason: string) => void): BackgroundTaskAdmission;
  scheduleDelivery(taskId: string): void;
  isDeliverySuppressed(taskId: string): boolean;
  beginShutdown(): void;
  drain(): Promise<void>;
  createUserStopCascade(pauseActiveGoal: (sessionId: string) => Promise<void>): UserStopCascade;
  createChildBashLifecycle(input: { sessionId: string; turnId: string; signal: AbortSignal }): {
    hasPending(): Promise<boolean>;
    poll(options: {
      wait: boolean;
      readTaskIds: ReadonlySet<string>;
      steeringSignal?: AbortSignal;
      onWaitingChanged?: (waiting: boolean) => void;
    }): Promise<string | undefined>;
    close(): Promise<void>;
  };
}

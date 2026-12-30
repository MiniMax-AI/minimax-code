import type { ConversationModelSelection } from '@mavis/conversation-contract';
import { BUNNY_EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX } from '@mavis/shared/bunny-assignment-purpose';

export interface ExternalAssignmentCoordinator {
  readonly coordinatorId: string;
  readonly deviceName: string;
  readonly sessionId: string;
  readonly agentName: string;
  readonly agentDisplayName: string;
  /** Local admission marker in coordinatorJson. Never copied from the incoming coordinator. */
  readonly permissionSnapshotVersion?: 1;
}

export interface ExternalAssignmentReminder {
  readonly title: string;
  readonly doneWhen: readonly string[];
  readonly userWords?: string;
  readonly worklineName?: string;
  readonly reviewOfTitle?: string;
  readonly overallGoal?: string;
  readonly conventions?: string;
  readonly contextExcerpt?: string;
  readonly globalConstraints?: readonly string[];
}

export type ExternalAssignmentTaskState = 'running' | 'closed' | CloseAssignmentState;

export interface ExternalAssignmentTask {
  readonly sessionId: string;
  readonly coordinatorId: string;
  readonly coordinator: ExternalAssignmentCoordinator;
  readonly projectDir: string;
  readonly workspaceDir: string;
  readonly runLocation: string;
  readonly permissionMode?: string;
  readonly reminder: ExternalAssignmentReminder;
  readonly skills: readonly string[];
  readonly state: ExternalAssignmentTaskState;
  readonly createdAtMs: number;
  readonly closedAtMs?: number;
}

/**
 * Read-only port consumed by execution reminder, nested-task refusal and permission decisions
 * so those guardrails never depend on executor orchestration internals or open an empty store.
 */
export interface ExternalAssignmentTasksReader {
  /** Synchronous membership check; never creates or opens bunny.sqlite when no data exists. */
  hasSync(sessionId: string): boolean;
  has(sessionId: string): Promise<boolean>;
  get(sessionId: string): Promise<ExternalAssignmentTask | undefined>;
}

export type AssignmentExecutorOutboxKind =
  | 'turn_started'
  | 'turn_finished'
  | 'needs_user'
  | 'needs_user_cleared'
  | 'interrupted_by_restart'
  | 'background_finished_after_close'
  | 'session_gone';

export interface AssignmentExecutorOutboxEvent {
  readonly seq: number;
  readonly coordinatorId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly kind: AssignmentExecutorOutboxKind;
  readonly atMs: number;
  readonly payloadJson: string;
}

export interface ExecuteExternalAssignmentInput {
  readonly sessionId: string;
  readonly coordinator: ExternalAssignmentCoordinator;
  readonly projectDir: string;
  readonly runLocation?: 'current' | 'new-worktree';
  readonly title: string;
  readonly content: string;
  readonly reminder: ExternalAssignmentReminder;
  readonly agentName?: string;
  readonly model?: ConversationModelSelection;
  readonly permissionMode?: string;
  readonly attachmentPaths?: readonly string[];
  readonly userUploadReceipts?: string;
  readonly skills?: readonly string[];
  readonly reuseWorkspaceDir?: string;
}

export interface ExecuteExternalAssignmentResult {
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly runLocation: string;
  readonly reused: boolean;
  readonly executorId: string;
}

export type ContinueAssignmentDelivery = 'steer' | 'queue';
type ContinueAssignmentMode = 'started' | 'steered' | 'queued' | 'duplicate';

export interface ContinueExternalAssignmentInput {
  readonly sessionId: string;
  readonly content: string;
  readonly delivery: ContinueAssignmentDelivery;
  readonly idempotencyKey: string;
  readonly attachmentPaths?: readonly string[];
  readonly userUploadReceipts?: string;
  readonly reminder?: ExternalAssignmentReminder;
}

export interface ContinueExternalAssignmentResult {
  readonly mode: ContinueAssignmentMode;
  readonly turnId?: string;
}

export type CloseAssignmentState = 'completed' | 'cancelled' | 'taken_over';

export interface CloseExternalAssignmentInput {
  readonly sessionId: string;
  readonly state: CloseAssignmentState;
  readonly interrupt: boolean;
}

export interface CloseExternalAssignmentResult {
  readonly closed: boolean;
  readonly interrupted: boolean;
}

export interface PullExternalAssignmentEventsInput {
  readonly coordinatorId: string;
  readonly afterSeq: number;
  readonly limit: number;
}

export interface PullExternalAssignmentEventsResult {
  readonly events: readonly AssignmentExecutorOutboxEvent[];
  readonly gap: boolean;
  readonly lastSeq: number;
  readonly executorId: string;
}

export interface AckExternalAssignmentEventsInput {
  readonly coordinatorId: string;
  readonly upToSeq: number;
}

export interface AssignmentExecutionSnapshot {
  readonly sessionId: string;
  readonly sessionStatus: string;
  readonly archived: boolean;
  readonly title: string;
  readonly workspaceDir: string;
  readonly state: string;
  readonly pendingPermissionCount: number;
  readonly pendingQuestionCount: number;
  readonly waitingDetail?: string;
  readonly turnStartedAt?: number;
  readonly turnEndedAt?: number;
  readonly error?: string;
  readonly runningBackgroundTask: boolean;
  readonly closed: boolean;
  readonly gitBranch?: string;
  readonly gitAheadCount?: number;
  readonly gitDirtyCount?: number;
}

export interface GetExternalAssignmentExecutionResult {
  readonly executions: readonly AssignmentExecutionSnapshot[];
  readonly executorId: string;
}

export type AssignmentExecutorErrorCode =
  | 'ASSIGNMENT_EXECUTOR_UNAVAILABLE'
  | 'ASSIGNMENT_NOT_FOUND'
  | 'ASSIGNMENT_CLOSED'
  | 'ASSIGNMENT_INVALID_ARGUMENT'
  | 'ASSIGNMENT_ATTACHMENT_REFUSED'
  | 'ASSIGNMENT_CLOSE_UNCONFIRMED'
  | 'RUNTIME_CAPABILITY_MISSING'
  | 'MODEL_UNAVAILABLE';

export class AssignmentExecutorError extends Error {
  readonly code: AssignmentExecutorErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: AssignmentExecutorErrorCode,
    message: string,
    status: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AssignmentExecutorError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const USER_UPLOAD_HEADER = 'x-mavis-assignment-user-uploads';

export const EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX = BUNNY_EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX;

export function createExternalAssignmentPurpose(
  coordinator: Pick<ExternalAssignmentCoordinator, 'coordinatorId' | 'sessionId'>,
): string {
  return `${EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX}${coordinator.coordinatorId}:${coordinator.sessionId}`;
}

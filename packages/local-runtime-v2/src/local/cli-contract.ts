import type {
  GetPendingQuestionnaireResp,
  ReplyPermissionReq,
} from '@mavis/protocol/local';
import {
  PermissionReply,
  QuestionnairePurpose,
  QuestionnaireReopenReason,
  QuestionnaireSelectionMode,
  QuestionnaireStatus,
} from '@mavis/protocol/local';
import type { LocalRuntimeApplication } from '../application/session/process-local-application-contract.js';

/** The Session facts a dispatched-task read carries, structurally typed. */
interface CliDispatchedTaskSessionRecord {
  readonly sessionId: string;
  readonly agentName: string;
  readonly title?: string | null;
  readonly sessionType: 'root' | 'branch';
  readonly sessionKind?: string;
  readonly purpose?: string;
  readonly archived?: boolean;
  readonly workspaceDir?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly status: string;
  readonly errorMessage?: string;
}

/**
 * The delivered-file catalog, narrowed to what a terminal surface lists.
 *
 * `spaceId` lists one space's library; `sessionId` lists what a single Session
 * delivered, which is how a dispatched task's output is read back.
 */
export interface CliArtifactQuery {
  readonly limit?: number;
  readonly cursor?: string;
  readonly spaceId?: string;
  readonly sessionId?: string;
}

interface CliArtifact {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly extension: string;
  readonly category: string;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly workspaceDir: string;
  readonly deliveredAtMs: number;
  readonly spaceId?: string;
}

export interface CliArtifactPage {
  readonly artifacts: readonly CliArtifact[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  /** True while older messages are still being indexed; the page is then partial. */
  readonly indexing: boolean;
  readonly indexErrorCount: number;
  readonly spaces: readonly {
    readonly id: string;
    readonly name: string;
    readonly count: number;
  }[];
}

type CliBunnyAssignmentState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'waiting_approval'
  | 'waiting_answer'
  | 'review_failed';

export interface CliBunnyAssignmentPort {
  list(
    agentName: string,
    limit?: number,
  ): Promise<
    readonly {
      session: { sessionId: string; title?: string | null };
      assignment?: { completion?: unknown };
      state: CliBunnyAssignmentState;
      worklineId?: string;
    }[]
  >;
  /** The coordinator Session that dispatched this one, or undefined when it runs no task. */
  assignerSessionOf(sessionId: string): Promise<string | undefined>;
  /** Tasks these assigner Sessions dispatched, open first, newest assigned first. */
  listDispatched(
    assignerSessionIds: readonly string[],
    limit?: number,
  ): Promise<
    readonly {
      sessionId: string;
      assignerSessionId: string;
      session: CliDispatchedTaskSessionRecord;
      completionState?: 'completed' | 'failed' | 'stopped';
    }[]
  >;
}

interface CliArtifactCatalogPort {
  list(query: CliArtifactQuery): Promise<CliArtifactPage>;
}

export interface CliSessionSystemPort {
  readonly artifactCatalog?: CliArtifactCatalogPort;
}

export interface CliBunnySpace {
  readonly id: string;
  readonly name: string;
}

export interface CliBunnyAssignment {
  readonly sessionId: string;
  readonly title: string;
  readonly state: CliBunnyAssignmentState;
  readonly spaceId?: string;
}

/** Tasks linked by the authoritative assignment graph, including parentless Sessions. */
export interface CliDispatchedTaskSession {
  readonly assignmentCompletionState?: 'completed' | 'failed' | 'stopped';
  readonly sessionId: string;
  /** The coordinator Session that dispatched this round. */
  readonly assignerSessionId: string;
  readonly agentName: string;
  readonly title?: string;
  readonly sessionType: 'root' | 'branch';
  readonly sessionKind?: string;
  readonly purpose?: string;
  readonly archived?: boolean;
  readonly workspaceDir?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly status: string;
  readonly errorMessage?: string;
}

export type RuntimeProcessDrainResult =
  | {
      readonly accepted: true;
      readonly activeTurnCount: number;
      readonly pendingAdmissionCount: number;
      readonly activeBackgroundTaskCount: number;
      readonly idle: Promise<void>;
    }
  | {
      readonly accepted: false;
      readonly activeTurnCount: number;
      readonly pendingAdmissionCount: number;
      readonly activeBackgroundTaskCount: number;
    };

export interface RuntimeProcessLifecycle {
  beginDrain(): {
    readonly activeTurnCount: number;
    readonly pendingAdmissionCount: number;
    readonly activeBackgroundTaskCount?: number;
    readonly idle: Promise<void>;
  };
  tryBeginDrainIfIdle():
    | {
        readonly acquired: false;
        readonly activeTurnCount: number;
        readonly pendingAdmissionCount: number;
        readonly activeBackgroundTaskCount?: number;
      }
    | {
        readonly acquired: true;
        readonly drain: {
          readonly activeTurnCount: number;
          readonly pendingAdmissionCount: number;
          readonly activeBackgroundTaskCount?: number;
          readonly idle: Promise<void>;
        };
      };
}

export function toPermissionDecision(
  reply: ReplyPermissionReq['reply'],
): 'allowAlways' | 'allowOnce' | 'deny' {
  switch (reply) {
    case PermissionReply.AllowOnce:
      return 'allowOnce';
    case PermissionReply.AllowAlways:
      return 'allowAlways';
    case PermissionReply.Deny:
      return 'deny';
    default:
      throw new Error(`Unsupported permission reply: ${String(reply)}`);
  }
}

export type QuestionnaireApplicationRequest = NonNullable<
  Awaited<ReturnType<NonNullable<LocalRuntimeApplication['questionnaires']>['getPending']>>
>;

type QuestionnaireRequestView = NonNullable<GetPendingQuestionnaireResp['request']>;

export function toQuestionnaireRequestView(
  request: QuestionnaireApplicationRequest,
): QuestionnaireRequestView {
  return {
    schemaVersion: request.schemaVersion,
    id: request.id,
    ...(request.title ? { title: request.title } : {}),
    ...(request.tool
      ? {
          tool: {
            messageId: request.tool.message_id,
            callId: request.tool.call_id,
          },
        }
      : {}),
    ...(request.requester ? { requester: { ...request.requester } } : {}),
    presentation: { ...request.presentation },
    steps: request.steps.map(toQuestionnaireStepView),
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
    ...(request.purpose === 'goal' ? { purpose: QuestionnairePurpose.Goal } : {}),
    ...(request.status ? { status: toQuestionnaireStatus(request.status) } : {}),
    ...(request.createdAt !== undefined ? { createdAt: request.createdAt } : {}),
    mode: request.mode ?? 'questionnaire',
    ...(request.modePayload
      ? { modePayload: toQuestionnaireModePayloadView(request.modePayload) }
      : {}),
    ...toQuestionnaireLifecycleView(request),
  };
}

function toQuestionnaireLifecycleView(
  request: QuestionnaireApplicationRequest,
): Partial<QuestionnaireRequestView> {
  return {
    ...(request.responseMode ? { responseMode: request.responseMode } : {}),
    ...(request.countdownSeconds !== undefined
      ? { countdownSeconds: request.countdownSeconds }
      : {}),
    ...(request.syncWaiting !== undefined ? { syncWaiting: request.syncWaiting } : {}),
    ...(request.originTurnRunning !== undefined
      ? { originTurnRunning: request.originTurnRunning }
      : {}),
    ...(request.answeredAt !== undefined ? { answeredAt: request.answeredAt } : {}),
    ...(request.injectedAt !== undefined ? { injectedAt: request.injectedAt } : {}),
    ...(request.reopenReason === 'content_recall'
      ? { reopenReason: QuestionnaireReopenReason.ContentRecall }
      : {}),
    ...(request.prefillAnswers ? { prefillAnswers: request.prefillAnswers } : {}),
  };
}

function toQuestionnaireStepView(
  step: QuestionnaireApplicationRequest['steps'][number],
): QuestionnaireRequestView['steps'][number] {
  return {
    ...step,
    selectionMode:
      step.selectionMode === 'multiple'
        ? QuestionnaireSelectionMode.Multiple
        : QuestionnaireSelectionMode.Single,
    options: step.options.map((option) => ({
      ...option,
      ...(option.image ? { image: { ...option.image } } : {}),
    })),
    ...(step.image ? { image: { ...step.image } } : {}),
  };
}

function toQuestionnaireModePayloadView(
  modePayload: NonNullable<QuestionnaireApplicationRequest['modePayload']>,
): NonNullable<QuestionnaireRequestView['modePayload']> {
  return {
    ...modePayload,
    ...(modePayload.planReview ? { planReview: { ...modePayload.planReview } } : {}),
  };
}

export function toQuestionnaireStatus(
  status: 'pending' | 'answered' | 'expired' | 'superseded' | 'dismissed',
): (typeof QuestionnaireStatus)[keyof typeof QuestionnaireStatus] {
  switch (status) {
    case 'pending':
      return QuestionnaireStatus.Pending;
    case 'answered':
      return QuestionnaireStatus.Answered;
    case 'expired':
      return QuestionnaireStatus.Expired;
    case 'superseded':
      return QuestionnaireStatus.Superseded;
    case 'dismissed':
      return QuestionnaireStatus.Dismissed;
  }
}

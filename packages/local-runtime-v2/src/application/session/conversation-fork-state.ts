import type {
  CopyPendingQuestionnaireForForkInput,
  PreparedQuestionnaireForkSource,
  QuestionnaireRequestRecord,
} from '../../service/questionnaire/index.js';
import type { AskQuestionnaireRequest } from '@mavis/shared/questionnaire';

import type { ForkSessionStatePort } from './conversation-fork-contracts.js';

interface ForkStateOwners {
  readonly diff: { deleteSession(sessionId: string): Promise<void> };
  readonly questionnaires: {
    copyPendingForFork(input: CopyPendingQuestionnaireForForkInput): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
  readonly plan?: {
    readonly documents: {
      copyForFork(input: {
        readonly sourceSessionId: string;
        readonly targetSessionId: string;
      }): Promise<{ readonly canonicalPath: string; readonly copied: boolean }>;
    };
    readonly modes: {
      setPlan(sessionId: string): Promise<string>;
    };
  };
  readonly permissions: {
    copyForFork(input: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
    }): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
  /**
   * PTC session values. The copy takes every record of the source and lets the
   * child's first use filter it down to the Turns its copied history kept; the
   * compensation removes the child's directory again.
   *
   * `throughAssistantMessageId` says where the Fork stopped, so the owner can
   * leave out a Turn the Fork cut in half: that Turn still has source messages
   * the child never received, and whatever the source stored after the boundary
   * is not part of the child's history.
   */
  readonly ptcStore?: {
    copySession(input: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
      readonly throughAssistantMessageId?: string;
    }): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
  /**
   * 新版 GenUI 的 widget 状态。复制父会话的整份记录；子会话没有的 widget 在发送时
   * 按“只带仍存在的 widget”过滤，不需要在这里按边界裁剪。
   */
  readonly genUi?: {
    copyForFork(input: {
      readonly sourceSessionId: string;
      readonly targetSessionId: string;
    }): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
  };
}

/** Adapts owner-level state capabilities into the Application Fork participant. */
export function createForkState(owners: ForkStateOwners): ForkSessionStatePort {
  return {
    copy: async (forkInput) => {
      const {
        operationId,
        sourceSessionId,
        targetSessionId,
        latestBoundary,
        planState,
      } = forkInput;
      const throughAssistantMessageId = (forkInput as { throughAssistantMessageId?: string }).throughAssistantMessageId;
      const planCopy = planState
        ? await requirePlanOwner(owners).documents.copyForFork({
            sourceSessionId,
            targetSessionId,
          })
        : undefined;
      if (latestBoundary) {
        await owners.questionnaires.copyPendingForFork({
          operationId,
          sourceSessionId,
          targetSessionId,
          ...(planState
            ? {
                prepareSource: preparePlanQuestionnaireFork(
                  planCopy?.copied ? planCopy.canonicalPath : undefined,
                ),
              }
            : {}),
        });
      }
      if (planState?.interactionMode === 'plan') {
        const transition = await requirePlanOwner(owners).modes.setPlan(targetSessionId);
        if (transition !== 'updated' && transition !== 'already-plan') {
          throw new Error(`Cannot copy Plan interaction mode to Fork child: ${transition}`);
        }
      }
      await owners.permissions.copyForFork({ sourceSessionId, targetSessionId });
      await owners.ptcStore?.copySession({
        sourceSessionId,
        targetSessionId,
        ...(throughAssistantMessageId ? { throughAssistantMessageId } : {}),
      });
      await owners.genUi?.copyForFork({ sourceSessionId, targetSessionId });
    },
    compensate: async ({ targetSessionId }) => {
      await Promise.all([
        owners.diff.deleteSession(targetSessionId),
        owners.questionnaires.deleteSession(targetSessionId),
        owners.permissions.deleteSession(targetSessionId),
        owners.ptcStore?.deleteSession(targetSessionId) ?? Promise.resolve(),
        owners.genUi?.deleteSession(targetSessionId) ?? Promise.resolve(),
      ]);
    },
  };
}

function preparePlanQuestionnaireFork(targetPlanPath: string | undefined) {
  return (source: QuestionnaireRequestRecord): PreparedQuestionnaireForkSource | undefined => {
    if (source.request.mode !== 'plan') return undefined;
    const review = source.request.modePayload?.planReview;
    if (review && !targetPlanPath) {
      throw new Error('Plan Questionnaire Fork requires a copied child plan.md');
    }
    return {
      request: review
        ? withTargetPlanReview(source.request, review, requireCopiedPlanPath(targetPlanPath))
        : source.request,
      preserveExecutionIdentity: false,
    };
  };
}

function withTargetPlanReview(
  request: AskQuestionnaireRequest,
  review: NonNullable<NonNullable<AskQuestionnaireRequest['modePayload']>['planReview']>,
  targetPlanPath: string,
): AskQuestionnaireRequest {
  return {
    ...request,
    modePayload: {
      ...request.modePayload,
      planReview: { ...review, path: targetPlanPath },
    },
  };
}

function requireCopiedPlanPath(path: string | undefined): string {
  if (path) return path;
  throw new Error('Plan Questionnaire Fork requires a copied child plan.md');
}

function requirePlanOwner(owners: ForkStateOwners): NonNullable<ForkStateOwners['plan']> {
  if (owners.plan) return owners.plan;
  throw new Error('Plan Fork state owner is unavailable');
}

import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import type {
  SessionCommittedFact,
  SessionCompactionFact,
  SessionConversationFact,
  SessionSystemFactPorts,
  SessionSystemOwner,
} from '../../service/session-system/index.js';
import type { GlobalEventPublisher } from '../events.js';
import { QueueCommittedEventProjector } from '../queue/queue-application.js';
import { SessionLifecycleEventProjector } from './lifecycle-application.js';
import type {
  ModelProviderSessionPort,
  ModelProviderSessionView,
  ReplacedModelReference,
} from './model-provider-contracts.js';
import { RootArchiveTitleEventProjector } from './root-application.js';

export interface CreateApplicationFactPortsOptions {
  readonly publish: GlobalEventPublisher;
  /** 问卷服务：重开时由它先发 `questionnaire.ask`，再发布撤回事件。 */
  readonly questionnaires?: {
    reopenAfterSafetyRecall(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly requestId: string;
    }): Promise<string | undefined>;
  };
  /** 目标服务：删目标时由它先发 `thread_goal.cleared`，再发布撤回事件。 */
  readonly goals?: {
    deleteGoalAfterKickoffRecall(input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly goalId: string;
      readonly objectiveDigest: string;
    }): Promise<ClearedGoal | undefined>;
  };
  readonly logger?: Pick<PluginServiceLogger, 'warn'>;
  /** Background owners (worktree cleanup) observing committed Session facts after projection. */
  readonly observeSession?: (fact: SessionCommittedFact) => void;
}

interface ClearedGoal {
  readonly goalId: string;
  readonly tokenBudget?: number;
}

type TurnRetractedFact = Extract<SessionConversationFact, { readonly kind: 'turn-retracted' }>;

export function modelRepairRecords(
  records: Pick<SessionSystemOwner['sessions']['records'], 'mutateSession'>,
): typeof records {
  return {
    mutateSession: (sessionId, fields, expected) =>
      records.mutateSession(sessionId, { ...fields, preserveBunnyModelPlan: true }, expected),
  };
}

type ModelProviderSessionUpdate =
  | Parameters<ModelProviderSessionPort['update']>[1]
  | { readonly advisor: Parameters<ModelProviderSessionPort['updateAdvisor']>[1] };

/** Preserves write-before-event ordering for model selection composed before SessionLifecycleService. */
export function createCommittedModelProviderSessionPort<
  TSession extends ModelProviderSessionView,
>(input: {
  readonly get: (sessionId: string) => Promise<TSession | undefined>;
  readonly update: (sessionId: string, fields: ModelProviderSessionUpdate) => Promise<TSession>;
  readonly onCommittedUpdate: (session: TSession, replacedFrom?: ReplacedModelReference) => void;
}): ModelProviderSessionPort {
  return {
    get: input.get,
    update: async (sessionId, fields, notice) => {
      const updated = await input.update(sessionId, fields);
      input.onCommittedUpdate(updated, notice?.replacedFrom);
      return updated;
    },
    // SessionInfo carries the advisor selection, so clients refresh the Session on the same event.
    updateAdvisor: async (sessionId, advisor) => {
      const updated = await input.update(sessionId, { advisor });
      input.onCommittedUpdate(updated);
      return updated;
    },
  };
}

export function publishSessionCompactionFact(
  publish: GlobalEventPublisher,
  fact: SessionCompactionFact,
): void {
  const display = fact.display === false ? { display: false as const } : {};
  if (fact.kind === 'started') {
    publish({
      type: 'session.compaction.started',
      payload: { sessionId: fact.sessionId, compactionId: fact.attemptId, ...display },
    });
    return;
  }
  if (fact.kind === 'completed') {
    publish({
      type: 'session.compaction.completed',
      payload: {
        sessionId: fact.sessionId,
        compactionId: fact.attemptId,
        messagesBefore: fact.messagesBefore,
        messagesAfter: fact.messagesAfter,
        tokensBefore: fact.tokensBefore,
        tokensAfter: fact.tokensAfter,
        ...(fact.tokenUsage === undefined ? {} : { tokenUsage: fact.tokenUsage }),
        ...display,
      },
    });
    return;
  }
  publish({
    type: 'session.compaction.failed',
    payload: {
      sessionId: fact.sessionId,
      compactionId: fact.attemptId,
      ...(fact.tokenUsage === undefined ? {} : { tokenUsage: fact.tokenUsage }),
      ...display,
    },
  });
}

/** Projects v2-owned committed facts directly into the v2 EventBus. */
export function createApplicationFactPorts(
  options: CreateApplicationFactPortsOptions,
): SessionSystemFactPorts {
  const sessionEvents = new SessionLifecycleEventProjector({ publish: options.publish });
  const queueEvents = new QueueCommittedEventProjector({ publish: options.publish });
  const archiveTitleEvents = new RootArchiveTitleEventProjector({ publish: options.publish });
  return {
    session: {
      handle: (fact) => {
        sessionEvents.handle(fact);
        try {
          options.observeSession?.(fact);
        } catch (error) {
          options.logger?.warn(
            { kind: fact.kind, reason: error instanceof Error ? error.message : String(error) },
            'session fact observer failed',
          );
        }
      },
    },
    queue: {
      handle: (facts) => queueEvents.handle(facts),
    },
    conversation: {
      handle: async (fact) => {
        if (fact.kind === 'attempt-recalled') {
          options.publish({
            type: 'message.rewind',
            payload: { sessionId: fact.sessionId, contextReset: true },
          });
          return;
        }
        if (fact.kind === 'reply-withdrawn') {
          // 只删了被拦的那一条回复：只提示，不发 message.rewind，也不带要放回输入框的原话。
          options.publish({
            type: 'content.retry.exceeded',
            payload: { sessionId: fact.sessionId, turnId: fact.turnId, variant: 'reply' },
          });
          return;
        }
        if (fact.kind === 'network-stopped') {
          options.publish({
            type: 'content.retry.exceeded',
            payload: {
              sessionId: fact.sessionId,
              turnId: fact.turnId,
              variant: 'network',
              ...(fact.slowNetworkRead ? { slowNetworkRead: true } : {}),
            },
          });
          return;
        }
        const reopenedQuestionnaireRequestId = await reopenWithdrawnQuestionnaire(options, fact);
        const clearedGoal = await deleteWithdrawnGoal(options, fact);
        options.publish({
          type: 'content.retry.exceeded',
          payload: retractionPayload(fact, reopenedQuestionnaireRequestId, clearedGoal),
        });
        options.publish({
          type: 'message.rewind',
          payload: { sessionId: fact.sessionId, contextReset: true },
        });
      },
    },
    archiveTitle: {
      observe: async (fact) => {
        archiveTitleEvents.observe(fact);
      },
    },
  };
}

/**
 * 普通问卷的回答因内容违规被撤回时，重开问卷让用户再答一次，不往输入框里填。
 * 网络和鉴权导致的停止沿用各自的恢复方式。重开失败就退回成普通的「已撤回」提示：
 * 撤回事件本身必须照常送到客户端。
 */
async function reopenWithdrawnQuestionnaire(
  options: CreateApplicationFactPortsOptions,
  fact: TurnRetractedFact,
): Promise<string | undefined> {
  if (fact.variant !== 'content' || !fact.questionnaireRequestId) return undefined;
  const input = {
    sessionId: fact.sessionId,
    turnId: fact.turnId,
    requestId: fact.questionnaireRequestId,
  };
  try {
    return await options.questionnaires?.reopenAfterSafetyRecall(input);
  } catch (error) {
    options.logger?.warn(
      { ...input, reason: error instanceof Error ? error.message : String(error) },
      'safety recall questionnaire reopen failed',
    );
    return undefined;
  }
}

/**
 * 目标第一轮因内容违规被撤回时删掉这个目标，客户端就能把 `/goal` 放回输入框修改；
 * 这一轮之后被替换或改过描述的目标不删。删除失败就保留目标，退回成普通的「已撤回」
 * 提示：撤回事件本身必须照常送到客户端。
 */
async function deleteWithdrawnGoal(
  options: CreateApplicationFactPortsOptions,
  fact: TurnRetractedFact,
): Promise<ClearedGoal | undefined> {
  if (fact.variant !== 'content' || !fact.goalKickoff) return undefined;
  const input = { sessionId: fact.sessionId, turnId: fact.turnId, ...fact.goalKickoff };
  try {
    return await options.goals?.deleteGoalAfterKickoffRecall(input);
  } catch (error) {
    options.logger?.warn(
      { ...input, reason: error instanceof Error ? error.message : String(error) },
      'safety recall goal deletion failed',
    );
    return undefined;
  }
}

function retractionPayload(
  fact: TurnRetractedFact,
  reopenedQuestionnaireRequestId: string | undefined,
  clearedGoal: ClearedGoal | undefined,
) {
  // 目标第一轮只有在目标删掉后才以 `/goal` 放回；目标还在，客户端就没有可放回的。
  const lastUserContent = fact.goalKickoff && !clearedGoal ? undefined : fact.lastUserContent;
  return {
    sessionId: fact.sessionId,
    variant: fact.variant,
    turnId: fact.turnId,
    ...(fact.lastUserMsgId ? { lastUserMsgId: fact.lastUserMsgId } : {}),
    ...(lastUserContent !== undefined ? { lastUserContent } : {}),
    ...(fact.slowNetworkRead ? { slowNetworkRead: true } : {}),
    ...(reopenedQuestionnaireRequestId ? { reopenedQuestionnaireRequestId } : {}),
    ...(clearedGoal ? { clearedGoal } : {}),
  };
}

import type { AppDb } from '../../infra/db/client.js';
import type { SubscriptionQuotaReader } from '../subscription-quota/index.js';
import type {
  QuotaAutoResumeLogger,
  QuotaAutoResumePorts,
  QuotaAutoResumeService,
  QuotaAutoResumeSessionFacts,
  QuotaAutoResumeStateChangeEvent,
} from './contracts.js';
import { QuotaAutoResumeTurnObserver } from './observer.js';
import { QuotaAutoResumePlanStore } from './plan-store.js';
import { QuotaAutoResumeServiceImpl } from './service.js';

/** @internal Ports that only exist once the Session, Goal and Turn owners are initialized. */
export interface QuotaAutoResumeRuntimePorts {
  readonly sessions: QuotaAutoResumePorts['sessions'];
  readonly goals: QuotaAutoResumePorts['goals'];
  readonly continuation: QuotaAutoResumePorts['continuation'];
  readonly isMiniAppRunning?: (pluginId: string) => boolean;
  readonly onPlansChanged?: (plannedSessionIds: ReadonlySet<string>) => void;
}

export interface InitializeQuotaAutoResumeInput {
  readonly db: AppDb;
  readonly nowMs: () => number;
  /** The user setting; absent means enabled. */
  readonly enabled: () => boolean;
  readonly desktopHost: boolean;
  readonly quota: SubscriptionQuotaReader;
  readonly usesBuiltinAccountModel: (modelName: string) => boolean;
  readonly onStateChanged?: (event: QuotaAutoResumeStateChangeEvent) => void;
  readonly logger?: QuotaAutoResumeLogger;
  readonly timers?: QuotaAutoResumePorts['timers'];
  readonly random?: () => number;
}

/** What the runtime composition wires from the single auto-resume owner. */
export interface QuotaAutoResumeCapability {
  readonly service: QuotaAutoResumeService;
  /** AgentHost lifecycle facts plus the post-settlement participant. */
  readonly turnObserver: QuotaAutoResumeTurnObserver;
  /** Late-bound: Session, Goal, Plugin and Turn owners exist only after composition. */
  bindRuntime(ports: QuotaAutoResumeRuntimePorts): void;
}

export function initializeQuotaAutoResume(
  input: InitializeQuotaAutoResumeInput,
): QuotaAutoResumeCapability {
  let runtime: QuotaAutoResumeRuntimePorts | undefined;
  const ports: QuotaAutoResumePorts = {
    nowMs: input.nowMs,
    enabled: input.enabled,
    desktopHost: input.desktopHost,
    quota: input.quota,
    usesBuiltinAccountModel: input.usesBuiltinAccountModel,
    isMiniAppRunning: (pluginId) =>
      runtime?.isMiniAppRunning ? runtime.isMiniAppRunning(pluginId) : false,
    ...(input.onStateChanged ? { onStateChanged: input.onStateChanged } : {}),
    onPlansChanged: (plannedSessionIds) => {
      runtime?.onPlansChanged?.(plannedSessionIds);
    },
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.timers ? { timers: input.timers } : {}),
    ...(input.random ? { random: input.random } : {}),
    // Before the owners exist, every read answers "nothing to do", so no plan
    // can be recorded and no retry can be submitted.
    sessions: {
      get: async (sessionId, turnId): Promise<QuotaAutoResumeSessionFacts | undefined> =>
        runtime?.sessions.get(sessionId, turnId),
      latestTurnId: async (sessionId) => runtime?.sessions.latestTurnId(sessionId),
    },
    goals: {
      hasUnfinishedGoal: async (sessionId) =>
        (await runtime?.goals.hasUnfinishedGoal(sessionId)) ?? true,
      inspect: async (sessionId) => {
        if (!runtime) return { kind: 'other-unfinished' };
        if (runtime.goals.inspect) return runtime.goals.inspect(sessionId);
        return (await runtime.goals.hasUnfinishedGoal(sessionId))
          ? { kind: 'other-unfinished' }
          : { kind: 'none' };
      },
      consumeQuotaStopTurn: (sessionId, turnId) =>
        runtime?.goals.consumeQuotaStopTurn?.(sessionId, turnId) === true,
      resumeFromQuota: async (resumeInput) =>
        (await runtime?.goals.resumeFromQuota?.(resumeInput)) ?? { accepted: false },
      applySetting: async (enabled) => {
        await runtime?.goals.applySetting?.(enabled);
      },
    },
    continuation: {
      inspect: async (sessionId) =>
        (await runtime?.continuation.inspect(sessionId)) ?? 'unavailable',
      open: async (sessionId, options) =>
        (await (options === undefined
          ? runtime?.continuation.open(sessionId)
          : runtime?.continuation.open(sessionId, options))) ?? { accepted: false },
      cancelOpening: (sessionId) => {
        runtime?.continuation.cancelOpening?.(sessionId);
      },
      abortRunning: async (sessionId, turnId) => {
        await runtime?.continuation.abortRunning(sessionId, turnId);
      },
    },
  };
  const service = new QuotaAutoResumeServiceImpl(ports, new QuotaAutoResumePlanStore(input.db));
  return {
    service,
    turnObserver: new QuotaAutoResumeTurnObserver(service),
    bindRuntime: (runtimePorts) => {
      runtime = runtimePorts;
    },
  };
}

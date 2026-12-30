import { isBunnyEnabledInConfig } from '@mavis/config';

import type { ChannelSystemOwner } from '../../service/channel-system/index.js';
import type { AssignmentQuotaAutoResumePort } from '../../service/assignment/index.js';
import type { QuotaAutoResumeCapability } from '../../service/quota-auto-resume/index.js';

import type { bindLateBunnyOwners } from './bunny-composition.js';
import { composeBunnyWithMemory } from './bunny-memory-composition.js';
import { startupRecoveryControls } from './runtime-services-lifecycle.js';

type ResolvedCreateRuntimeServicesOptions = Record<string, any>;
import { bindBunnyStateHistory } from '../../service/bunny-state-history/index.js';
import { bindBunnyStepSnapshots } from '../../service/bunny-step-snapshot/index.js';

/** Bunny's state history and step snapshots; each only records in the builds its gate opens. */
export function bindBunnyCaptures(
  options: ResolvedCreateRuntimeServicesOptions,
  config: () => unknown,
  nowMs: () => number,
): void {
  const input = {
    dataDir: options.dataDir,
    db: options.db,
    bunnyStore: options.bunnyStore,
    config,
    eventBus: options.eventBus,
    nowMs,
  };
  bindBunnyStateHistory({
    ...input,
    warn: (error) =>
      options.logger?.warn({ error: String(error) }, 'bunny state history capture failed'),
  });
  bindBunnyStepSnapshots({
    ...input,
    warn: (error) =>
      options.logger?.warn({ error: String(error) }, 'bunny step snapshot capture failed'),
  });
}

type BunnyComposition = ReturnType<typeof composeBunnyWithMemory>;

/** `unavailable` is set by the store opener when this run could not open the Bunny store. */
type BunnyStoreState = {
  readonly unavailable?: string;
  readonly unavailableKind?: 'schema_incompatible' | 'schema_mismatch' | 'open_error';
  hasData(): boolean;
  open(): void;
};

/**
 * Bunny for this run, or Bunny turned off when its store could not be opened.
 *
 * The store opens here, before Bunny is composed, when Bunny is on or the store already holds
 * data; otherwise (Bunny off and nothing stored, the production default) it stays closed and
 * the file is not created until Bunny is turned on and first used. Bunny's startup steps that
 * read the store skip a store that holds nothing.
 *
 * Turned off, no Bunny owner exists: its routes are not mounted and fall through to the v1
 * host, which refuses them; the runtime gets ready through the MiniApp owners alone and closes
 * the other owners as usual. Bunny's late-bound ports stay unbound, so a leftover Bunny
 * session's tool calls ask the user instead of following Bunny's permission mode. A store that
 * first fails later in the run is refused by the Bunny routes themselves with 503.
 */
export function composeBunnyUnlessUnavailable(
  ...args: Parameters<typeof composeBunnyWithMemory>
): Omit<BunnyComposition, 'services'> & {
  readonly services: Partial<BunnyComposition['services']>;
} {
  const [input, , close] = args;
  const store = input.options.bunnyStore as BunnyStoreState;
  if (isBunnyEnabledInConfig(input.product.preparation.configBuilder.config()) || store.hasData())
    store.open();
  if (store.unavailable === undefined) return composeBunnyWithMemory(...args);
  return {
    services: { bunnyStoreState: input.options.bunnyStore },
    ready: () => input.owners.miniAppComposition.ready(),
    // Assignment tasks live in the Bunny store; an unavailable store has none to recover.
    recoverAssignments: async () => undefined,
    recovery: (lifecycle, beginClose) => startupRecoveryControls(lifecycle, close, beginClose),
  };
}

function toAssignmentQuotaAutoResumePort(
  capability: QuotaAutoResumeCapability | undefined,
): AssignmentQuotaAutoResumePort | undefined {
  const service = capability?.service;
  if (!service?.waitForTurnAutoResumePlan || !service.hasPendingAutoResumePlan) return undefined;
  return {
    waitForTurnAutoResumePlan: (turn) => service.waitForTurnAutoResumePlan!(turn),
    hasPendingAutoResumePlan: (sessionId, turnId) =>
      service.hasPendingAutoResumePlan!(sessionId, turnId),
    getPlan: (sessionId) => {
      const fullPlan = service.getPlan?.(sessionId);
      return fullPlan
        ? {
            turnId: fullPlan.turnId,
            resumeAtMs: fullPlan.resumeAtMs,
            interruptedAtMs: fullPlan.interruptedAtMs,
            autoRetryCount: fullPlan.autoRetryCount,
            modelName: fullPlan.modelName,
          }
        : undefined;
    },
    forgetSession: (sessionId) => service.forgetSession(sessionId, 'bunny-task-closed'),
  };
}

/** Runtime options as the Bunny composition takes them, with the late-bound Bunny ports. */
export function bunnyCompositionOptions<
  Route,
  Options extends {
    readonly prepared: {
      readonly backgroundTasks: {
        readonly service: unknown;
        readonly bindClosedTaskRoute: (route: Route) => void;
        readonly isDeliverySuppressed?: (taskId: string) => boolean;
      };
    };
  },
>(
  options: Options,
  lateBunny: Pick<ReturnType<typeof bindLateBunnyOwners>, 'userInputTurns' | 'mayCoordinate'>,
  quotaAutoResume?: QuotaAutoResumeCapability,
) {
  const { backgroundTasks } = options.prepared;
  const quotaPort = toAssignmentQuotaAutoResumePort(quotaAutoResume);
  return {
    ...options,
    userInputTurns: lateBunny.userInputTurns,
    mayCoordinate: lateBunny.mayCoordinate,
    backgroundTasks: backgroundTasks.service as Options['prepared']['backgroundTasks']['service'],
    ...(backgroundTasks.isDeliverySuppressed
      ? {
          isBackgroundTaskDeliverySuppressed: (taskId: string) =>
            backgroundTasks.isDeliverySuppressed!(taskId),
        }
      : {}),
    bindClosedTaskBackgroundRoute: (route: Route) => backgroundTasks.bindClosedTaskRoute(route),
    ...(quotaPort ? { quotaAutoResume: quotaPort } : {}),
  };
}

/** What the coordinator takes from the channel system: the creator check and the final replies. */
export function coordinatorChannelPorts(channelSystem: any | undefined) {
  return {
    ...coordinatorChannelCreatorCheck(channelSystem),
    ...(channelSystem ? { finalReplies: channelSystem.finalReplies } : {}),
  };
}

/**
 * An IM Computer Use grant's sender check, for the Bunny composition: the address a task kept
 * from an admitted direct message must still belong to a coordinator Bot and to that Bot's
 * verified creator. Only Feishu and WeChat Bots carry a creator proof.
 */
const GRANT_CHANNEL_PLATFORMS = new Set<
  'feishu' | 'telegram' | 'qq' | 'wechat' | 'wecom' | 'dingtalk' | 'slack' | 'discord'
>(['feishu', 'telegram', 'qq', 'wechat', 'wecom', 'dingtalk', 'slack', 'discord']);

function toGrantChannelPlatform(
  value: string,
):
  | 'feishu'
  | 'telegram'
  | 'qq'
  | 'wechat'
  | 'wecom'
  | 'dingtalk'
  | 'slack'
  | 'discord'
  | undefined {
  return GRANT_CHANNEL_PLATFORMS.has(value as never)
    ? (value as
        | 'feishu'
        | 'telegram'
        | 'qq'
        | 'wechat'
        | 'wecom'
        | 'dingtalk'
        | 'slack'
        | 'discord')
    : undefined;
}

function coordinatorChannelCreatorCheck(channelSystem: any | undefined): {
  verifyCoordinatorChannelCreator?: (channel: {
    readonly platform: string;
    readonly clientName: string;
    readonly chatId: string;
    readonly chatType: string;
    readonly senderId?: string;
  }) => Promise<boolean>;
} {
  if (!channelSystem) return {};
  const infra = channelSystem.subsystem.wired.channelBridgeInfra;
  return {
    verifyCoordinatorChannelCreator: async (channel) => {
      const platform = toGrantChannelPlatform(channel.platform);
      if (!platform || !channel.senderId) return false;
      return infra.isVerifiedCoordinatorCreator({
        platform,
        clientName: channel.clientName,
        chatId: channel.chatId,
        chatType: channel.chatType,
        senderId: channel.senderId,
      });
    },
  };
}

/**
 * The replay engine, 「先看第一步」 and 影子 Bunny with the gate of their routes. The runtime config
 * is read for production parity, which closes 影子 Bunny like a production build.
 */

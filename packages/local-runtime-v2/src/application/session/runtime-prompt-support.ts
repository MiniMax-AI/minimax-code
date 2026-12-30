import type { PptPreviewRenderHost } from '@mavis/shared/ppt-preview';
import { getRuntimeRegion, getRuntimeBuildEnv } from '@mavis/config';
import { publishBestEffort } from '../events.js';
import { createAgentSessionPorts } from '../agent/agent-application.js';
import {
  createRuntimeSessionComposition,
  createRuntimeAgentReferenceProjection,
} from './runtime-services-composition.js';
import { GlobalInstructions } from '../../service/turn-system/index.js';
import { channelModelInvalidReceiptText } from '../../service/channel-system/index.js';
import { initializeComputerUseProductCapabilities } from '../../service/computer-use/index.js';
import { resolveRuntimeMiniAppOptions } from '../../service/miniapp/index.js';
import { initializeQuotaAutoResume } from '../../service/quota-auto-resume/index.js';
import { createSubscriptionQuota } from '../../service/subscription-quota/index.js';
import { resolvePluginServiceLogger } from './plugin-service-logger.js';
import { readCoordinatorRoster } from './coordinator-roster.js';
import type { CoordinatorRoster } from '../../service/session-system/index.js';

export async function createRuntimePromptSessionSupport(input: {
  // IM MR3: `formatChannelModelInvalid` is injected below from the v2
  // channel system copy, so callers no longer carry the product option.
  readonly options: Omit<
    Parameters<typeof createRuntimeSessionComposition>[0]['options'],
    'formatChannelModelInvalid'
  > & {
    readonly pptPreviewRenderHost?: PptPreviewRenderHost;
    readonly computerUsePreferences: Parameters<
      typeof initializeComputerUseProductCapabilities
    >[0]['preferences'];
    readonly computerUseClient?: Parameters<
      typeof initializeComputerUseProductCapabilities
    >[0]['client'];
    readonly logger?: Parameters<typeof resolvePluginServiceLogger>[0];
  } & Parameters<typeof resolveRuntimeMiniAppOptions>[0];
  readonly safety: Parameters<typeof createRuntimeSessionComposition>[0]['dependencies']['safety'];
  readonly modelAccess?: Parameters<
    typeof createRuntimeSessionComposition
  >[0]['dependencies']['modelAccess'];
  readonly nowMs: () => number;
  readonly writeGlobalEvent: Parameters<
    typeof createRuntimeSessionComposition
  >[0]['dependencies']['publishGlobalEvent'];
  readonly inspector: Parameters<
    typeof createRuntimeSessionComposition
  >[0]['dependencies']['inspector'];
  readonly browserUse: Parameters<
    typeof createRuntimeSessionComposition
  >[0]['dependencies']['browserUse'];
  readonly turnCapabilities?: Parameters<
    typeof createRuntimeSessionComposition
  >[0]['dependencies']['turnCapabilities'];
}) {
  const { options, safety, nowMs, writeGlobalEvent, inspector, browserUse } = input;
  const globalInstructions = new GlobalInstructions(options.dataDir);
  const agentSessionPorts = createAgentSessionPorts(options.agentService);
  const serviceLogger = resolvePluginServiceLogger(options.logger);
  const configGetter = options.compatibility.agentHost.preparation.configBuilder.config;
  const subscriptionQuota = createSubscriptionQuota({
    ...options.compatibility.sessionHandoff.cloud,
    nowMs,
  });
  const usesBuiltinAccountModel = (modelName: string) =>
    modelName.startsWith('minimax/') && configGetter().minimaxModelSource !== 'minimax_api_key';
  const quotaAutoResume = initializeQuotaAutoResume({
    db: options.db,
    nowMs,
    // Absent means on; only an explicit `false` turns the setting off.
    enabled: () => configGetter().quotaAutoResume?.enabled !== false,
    desktopHost: options.runtimeOwnerKind === 'electron',
    quota: subscriptionQuota,
    usesBuiltinAccountModel,
    onStateChanged: (payload) =>
      publishBestEffort(writeGlobalEvent, { type: 'quota.auto_resume.updated', payload }),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  const coordinatorRoster = await readCoordinatorRoster(options.agentService, serviceLogger);
  const productionSessionComposition = closeRosterIfThrown(coordinatorRoster, () =>
    createRuntimeSessionComposition({
      // IM MR2/MR3: the pre-queue channel model rejection text is owned by the
      // v2 channel system copy; products no longer inject a v1 formatter.
      options: { ...options, formatChannelModelInvalid: channelModelInvalidReceiptText },
      dependencies: {
        baseProduct: {
          ...options.compatibility.agentHost,
          ...initializeComputerUseProductCapabilities({
            baseToolSources: options.compatibility.agentHost.toolSources,
            preferences: options.computerUsePreferences,
            selectionScope: () => {
              const principalId = options.compatibility.plugin
                .authContextGetter()
                ?.realUserID?.trim();
              return principalId
                ? { principalId, deployment: `${getRuntimeRegion()}-${getRuntimeBuildEnv()}` }
                : undefined;
            },
            client: options.computerUseClient,
            desktopHost: options.runtimeOwnerKind === 'electron',
            readSessionTitle: async (sessionId): Promise<string | null | undefined> =>
              (await productionSessionComposition.sessionSystem.sessions.repository.get(sessionId))
                ?.title,
            logger: options.logger,
          }),
        },
        safety,
        modelAccess: input.modelAccess,
        logger: serviceLogger,
        nowMs,
        publishGlobalEvent: writeGlobalEvent,
        agentSessionPorts,
        coordinatorRoster,
        agentReferenceProjection: createRuntimeAgentReferenceProjection(
          options.compatibility,
          options.agentService,
          serviceLogger,
        ),
        inspector,
        miniappAvailable: resolveRuntimeMiniAppOptions(options) !== undefined,
        pptPreviewAvailable: options.pptPreviewRenderHost !== undefined,
        browserUse,
        globalInstructions,
        quotaAutoResume: quotaAutoResume.turnObserver,
        subscriptionQuota,
        usesBuiltinAccountModel,
        ...(input.turnCapabilities ? { turnCapabilities: input.turnCapabilities } : {}),
      },
    }),
  );
  return {
    globalInstructions,
    productionSessionComposition,
    agentSessionPorts,
    quotaAutoResume,
  };
}

/**
 * The roster's background retries end with the Session System's close once it
 * is composed; a composition that throws first ends them here.
 */
function closeRosterIfThrown<T>(roster: CoordinatorRoster, compose: () => T): T {
  try {
    return compose();
  } catch (error) {
    roster.close?.();
    throw error;
  }
}

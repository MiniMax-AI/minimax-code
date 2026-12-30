import { resolveBetaFeature } from '@mavis/config';
import { createLocalRuntimeHostV2, getDefaultLocalRuntimeConfig } from '@mavis/local-runtime-v2';
import type {
  CreateLocalRuntimeHostOptions,
  CreatedLocalRuntimeHost,
} from '@mavis/local-runtime-v2/process-local';
import type { CliService } from '@mavis/local-runtime-v2/cli-service';
import { guardTuiRuntimeOwner } from './owner-guard.js';
import { resolveTuiReviewPromptDir } from './review-assets.js';
import type { ProductBuildIdentity } from '@mavis/shared/product-build-identity';
import { isMcodeAdvisorAvailable, resolveMcodeBuildIdentity } from '../auth/environment.js';

export { getTuiRuntimeOwnerConflict, type TuiRuntimeOwnerConflict } from './owner-guard.js';

export type EmbeddedRuntimeHostOptions = Omit<
  CreateLocalRuntimeHostOptions,
  | 'runtimeOwnerKind'
  | 'runtimeMode'
  | 'legacyOpencodeEnabled'
  | 'enableLiveMcp'
  | 'capabilityProfile'
  | 'isContextWindowUsageEnabled'
> & {
  buildIdentity?: McodeBuildIdentity;
  productCapabilities?: {
    mcodeTools: boolean;
  };
  /** Standalone protocol servers own an embedded Runtime lease. */
  runtimeOwnerKind?: 'tui' | 'cli' | 'app-server';
};

export type EmbeddedRuntimeHostFactory = (
  options: CreateLocalRuntimeHostOptions,
) => CreatedLocalRuntimeHost | Promise<CreatedLocalRuntimeHost>;

export type EmbeddedRuntimeHost = CreatedLocalRuntimeHost & {
  cliService: CliService;
};

type EmbeddedRuntimeConfig = ReturnType<NonNullable<CreateLocalRuntimeHostOptions['configGetter']>>;
type McodeBuildIdentity = Pick<ProductBuildIdentity, 'isInternalBuild'> &
  Partial<Pick<ProductBuildIdentity, 'buildEnv'>>;

/**
 * Agent model access ships in dev, test and preview (staging) packages only. The
 * `prod:internal` package talks to the production backend, where model access is
 * never delivered, so the internal variant alone does not turn it on.
 */
function resolveMcodeModelAccess(buildIdentity: McodeBuildIdentity): boolean {
  if (buildIdentity.buildEnv === 'prod') return false;
  return resolveBetaFeature('modelAccess', undefined, {
    ...(buildIdentity.buildEnv ? { buildEnv: buildIdentity.buildEnv } : {}),
    internalBuild: buildIdentity.isInternalBuild,
  });
}

export function projectEmbeddedRuntimeConfig(
  config: EmbeddedRuntimeConfig,
  buildIdentity: McodeBuildIdentity = resolveMcodeBuildIdentity(),
  mcodeToolsEnabled = false,
): EmbeddedRuntimeConfig {
  return {
    ...config,
    beta: {
      ...config.beta,
      codexOAuth: buildIdentity.isInternalBuild,
      mcodeTools: mcodeToolsEnabled && config.beta?.mcodeTools === true,
      modelAccess: resolveMcodeModelAccess(buildIdentity),
      // The package identity decides whether this build ships the advisor at all; now that every
      // channel does, an explicit `beta.advisor: false` in config.yaml is the remaining off switch
      // and must reach the embedded Runtime too.
      advisor: isMcodeAdvisorAvailable(config.beta?.advisor, buildIdentity),
    },
    memory: {
      ...config.memory,
      enabled: false,
    },
    // The TUI offers next-message suggestions by default in every build; an
    // explicit `promptSuggestion.enabled` in config.yaml still wins.
    promptSuggestion:
      typeof config.promptSuggestion?.enabled === 'boolean'
        ? config.promptSuggestion
        : { ...config.promptSuggestion, enabled: true },
  };
}

/**
 * The app-server branch of the embedded config, so the Runtime an app-server host runs resolves the
 * advisor exactly as the CLI projection does: the package rollout is the ceiling and an explicit
 * `beta.advisor: false` turns it off. The `session.advisor` declaration is computed separately in
 * run-app-server-command from the same rule.
 */
export function projectAppServerRuntimeConfig(
  config: EmbeddedRuntimeConfig,
  buildIdentity: McodeBuildIdentity = resolveMcodeBuildIdentity(),
  mcodeToolsEnabled = false,
): EmbeddedRuntimeConfig {
  return {
    ...config,
    beta: {
      ...config.beta,
      mcodeTools: mcodeToolsEnabled && config.beta?.mcodeTools === true,
      advisor: isMcodeAdvisorAvailable(config.beta?.advisor, buildIdentity),
    },
  };
}

const INTERNAL_DEFAULT_MARKETPLACE_SOURCES: readonly string[] = [];

export async function createEmbeddedRuntimeHost(
  options: EmbeddedRuntimeHostOptions,
  factory: EmbeddedRuntimeHostFactory = createLocalRuntimeHostV2,
): Promise<EmbeddedRuntimeHost> {
  if (process.env.MAVIS_LOCAL_RUNTIME_V2_FORCE_LEGACY === '1') {
    throw new Error(
      'Minimax Code embedded Runtime requires the local-runtime-v2 front door; legacy fallback is disabled.',
    );
  }
  // Runs before `factory(...)` so this process has not written its own Runtime owner lease
  // yet and the scan only sees leases belonging to other processes. It reports a live foreign
  // owner only with explicit `MCODE_TUI_RUNTIME_OWNER_GUARD=warn|strict`; default startup skips it.
  await guardTuiRuntimeOwner({ dataDir: options.dataDir });
  const { buildIdentity: buildIdentityOverride, productCapabilities, ...runtimeOptions } = options;
  const resolveIdentity = () => buildIdentityOverride ?? resolveMcodeBuildIdentity();
  const buildIdentity = resolveIdentity();
  const configGetter = runtimeOptions.configGetter ?? getDefaultLocalRuntimeConfig;
  const runtimeOwnerKind = options.runtimeOwnerKind ?? 'tui';
  const host = await factory({
    // The process env carries no package flags here, so the Bunny default reads
    // the embedded package variant; npm packages have no inside variant.
    bunnyBuildVariant: {
      internalBuild: buildIdentity.isInternalBuild,
      insideBuild: false,
    },
    ...(buildIdentity.isInternalBuild
      ? { internalDefaultMarketplaceSources: INTERNAL_DEFAULT_MARKETPLACE_SOURCES }
      : {}),
    workspaceEvalTurnCaptures: buildIdentity.isInternalBuild && runtimeOwnerKind === 'tui',
    ...runtimeOptions,
    reviewPromptDir: runtimeOptions.reviewPromptDir ?? resolveTuiReviewPromptDir(),
    configGetter: () => {
      const config = configGetter();
      if (runtimeOwnerKind === 'app-server') {
        return projectAppServerRuntimeConfig(
          config,
          resolveIdentity(),
          productCapabilities?.mcodeTools === true,
        );
      }
      return projectEmbeddedRuntimeConfig(
        config,
        resolveIdentity(),
        productCapabilities?.mcodeTools === true,
      );
    },
    runtimeOwnerKind,
    runtimeMode: 'clean',
    legacyOpencodeEnabled: false,
    enableLiveMcp: true,
    ...(runtimeOwnerKind === 'app-server' ? {} : { capabilityProfile: 'cli' as const }),
    isContextWindowUsageEnabled: () => true,
    capabilities: {
      ...runtimeOptions.capabilities,
      cliEmbedded: true,
    },
  });

  try {
    await host.ready;
    if (!host.cliService) {
      throw new Error('Minimax Code embedded Runtime does not expose CliService.');
    }
    await host.apiHost.ensureBuiltinAgents();
    return host as EmbeddedRuntimeHost;
  } catch (error) {
    try {
      await host.apiHost.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Embedded Runtime startup cleanup failed.');
    }
    throw error;
  }
}

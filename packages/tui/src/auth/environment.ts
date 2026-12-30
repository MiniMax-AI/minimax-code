import { join } from 'node:path';
import {
  getRuntimeBuildEnv,
  readExplicitBetaFeatureFromFile,
  resolveBetaFeature,
  type MavisBuildEnv,
  type MavisRegion,
} from '@mavis/config';
import {
  resolveProductBuildIdentity,
  type ProductBuildIdentity,
} from '@mavis/shared/product-build-identity';

export type TuiBuildEnvironment = 'test' | 'staging' | 'prod';
export type TuiBuildVariant = 'standard' | 'internal';
export type McodeDataEnvironment = TuiBuildEnvironment | 'dev';

declare const __TUI_BUILD_ENV__: TuiBuildEnvironment | undefined;
declare const __TUI_BUILD_VARIANT__: TuiBuildVariant | undefined;

export interface ResolveMcodeAuthEnvironmentOptions {
  readonly embeddedBuildEnvironment?: TuiBuildEnvironment;
  readonly embeddedBuildVariant?: TuiBuildVariant;
  readonly runtimeRegion?: MavisRegion;
  readonly runtimeBuildEnv?: MavisBuildEnv;
  readonly timeZone?: string;
}

const MAINLAND_CHINA_TIME_ZONES = new Set([
  'asia/shanghai',
  'asia/chongqing',
  'asia/harbin',
  'asia/urumqi',
  'asia/kashgar',
  'asia/beijing',
  'prc',
]);

function normalizeTimeZoneName(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/^:/u, '').trim();
  return trimmed || undefined;
}

export function inferMcodeRegionFromTimeZone(timeZone?: string): MavisRegion {
  const candidate = normalizeTimeZoneName(timeZone);
  if (candidate && MAINLAND_CHINA_TIME_ZONES.has(candidate.toLowerCase())) {
    return 'cn';
  }
  try {
    const resolved = Intl.DateTimeFormat(undefined, candidate ? { timeZone: candidate } : undefined)
      .resolvedOptions()
      .timeZone?.trim()
      .toLowerCase();
    if (resolved && MAINLAND_CHINA_TIME_ZONES.has(resolved)) {
      return 'cn';
    }
  } catch {
    // Non-IANA or unknown TZ strings outside mainland China zones fall back to Global.
  }
  return 'en';
}

function readProcessRuntimeRegion(): MavisRegion | undefined {
  const value = process.env.MAVIS_REGION;
  return value === 'cn' || value === 'en' ? value : undefined;
}

export interface McodeAuthEnvironment {
  readonly region: MavisRegion;
  readonly buildEnv: MavisBuildEnv;
}

let startupBuildEnvironment: TuiBuildEnvironment | undefined;

export function setMcodeStartupBuildEnvironment(
  environment: TuiBuildEnvironment | undefined,
): void {
  startupBuildEnvironment = environment;
}

export function getMcodeStartupBuildEnvironment(): TuiBuildEnvironment | undefined {
  return startupBuildEnvironment;
}

export function resolveMcodeBuildIdentity(
  options: ResolveMcodeAuthEnvironmentOptions = {},
): ProductBuildIdentity {
  const embeddedBuildEnvironment =
    options.embeddedBuildEnvironment ?? readEmbeddedBuildEnvironment();
  const embeddedBuildVariant = options.embeddedBuildVariant ?? readEmbeddedBuildVariant();
  const runtimeBuildEnv = options.runtimeBuildEnv ?? getRuntimeBuildEnv();

  return resolveProductBuildIdentity({
    buildEnv: embeddedBuildEnvironment ?? normalizeRuntimeBuildEnvironment(runtimeBuildEnv),
    internalBuild:
      embeddedBuildVariant === 'internal' || process.env.__MAVIS_BUILD_INTERNAL === 'true',
    insideBuild:
      embeddedBuildVariant !== 'internal' &&
      process.env.__MAVIS_BUILD_INTERNAL !== 'true' &&
      process.env.__MAVIS_BUILD_INSIDE === 'true',
  });
}

/**
 * Compute Connector internal-beta gate for TUI/CLI: enabled strictly in local dev,
 * `test` builds (`@minimax/code@test`), and `internal` preview packages (`@minimax/code@preview`);
 * disabled in `inside` (insider), standalone non-internal `staging`, and all formal `prod` releases
 * (both `@minimax-ai/code@latest` and `@minimax/code@latest`).
 */
export function isMcodeComputeConnectorEnabled(
  buildIdentity: Pick<
    ProductBuildIdentity,
    'isDev' | 'isTest' | 'isInternalBuild' | 'isInsideBuild'
  > &
    Partial<Pick<ProductBuildIdentity, 'isProd'>> = resolveMcodeBuildIdentity(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (buildIdentity.isInsideBuild || buildIdentity.isProd || env.__MAVIS_BUILD_INSIDE === 'true') {
    return false;
  }
  return Boolean(buildIdentity.isDev || buildIdentity.isTest || buildIdentity.isInternalBuild);
}

/**
 * Resolves package-level feature availability from the build identity when the process env
 * does not carry the internal-package flag.
 */
export function isMcodeInternalFeatureReleased(
  feature: 'advisor',
  buildIdentity: Pick<ProductBuildIdentity, 'isInternalBuild'> &
    Partial<Pick<ProductBuildIdentity, 'buildEnv'>> = resolveMcodeBuildIdentity(),
): boolean {
  return resolveBetaFeature(feature, undefined, {
    ...(buildIdentity.buildEnv ? { buildEnv: buildIdentity.buildEnv } : {}),
    internalBuild: buildIdentity.isInternalBuild,
  });
}

/**
 * The advisor as this process offers it: the package rollout is the ceiling, and an explicit
 * `beta.advisor: false` in config.yaml turns it off. The embedded Runtime projection and the TUI
 * entry share it, so a visible `/advisor` never disagrees with what the action can do.
 */
export function isMcodeAdvisorAvailable(
  configured: boolean | undefined,
  buildIdentity: Pick<ProductBuildIdentity, 'isInternalBuild'> &
    Partial<Pick<ProductBuildIdentity, 'buildEnv'>> = resolveMcodeBuildIdentity(),
): boolean {
  return isMcodeInternalFeatureReleased('advisor', buildIdentity) && configured !== false;
}

/**
 * The explicit `beta.advisor` from config.yaml, read from the raw document so a resolved default
 * never passes for the user's own choice. An absent, unreadable or shapeless config leaves the
 * package rollout in charge; only an explicit `false` turns the advisor off.
 */
export function readMcodeAdvisorConfigured(dataDir: string): boolean | undefined {
  try {
    return readExplicitBetaFeatureFromFile(join(dataDir, 'config.yaml'), 'advisor');
  } catch {
    return undefined;
  }
}

export function resolveMcodeAuthEnvironment(
  options: ResolveMcodeAuthEnvironmentOptions = {},
): McodeAuthEnvironment {
  const buildIdentity = resolveMcodeBuildIdentity(options);
  const inheritedRegion = options.timeZone === undefined ? readProcessRuntimeRegion() : undefined;

  return {
    region:
      options.runtimeRegion ?? inheritedRegion ?? inferMcodeRegionFromTimeZone(options.timeZone),
    buildEnv: startupBuildEnvironment ?? buildIdentity.buildEnv ?? 'test',
  };
}

export function resolveMcodeDataEnvironment(
  embeddedBuildEnvironment: TuiBuildEnvironment | undefined = readEmbeddedBuildEnvironment(),
): McodeDataEnvironment {
  return startupBuildEnvironment ?? embeddedBuildEnvironment ?? 'dev';
}

function readEmbeddedBuildEnvironment(): TuiBuildEnvironment | undefined {
  if (typeof __TUI_BUILD_ENV__ === 'undefined') return undefined;
  return __TUI_BUILD_ENV__;
}

function readEmbeddedBuildVariant(): TuiBuildVariant | undefined {
  if (typeof __TUI_BUILD_VARIANT__ === 'undefined') return undefined;
  return __TUI_BUILD_VARIANT__;
}

function normalizeRuntimeBuildEnvironment(environment: MavisBuildEnv): MavisBuildEnv {
  return environment === 'dev' ? 'test' : environment;
}

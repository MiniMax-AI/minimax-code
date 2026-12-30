import fs from 'node:fs';

import { createAuthNamespace, type AuthStatus } from '@mavis/oauth-core';
import {
  setLegacyByokProviderMigrationEnabled,
  setManagedPresetBaseUrlSyncEnabled,
} from '@mavis/config';
import { resolveManagedBackendLaneFromEnv } from '@mavis/agent-tools/desktop/managed-routing';

import {
  inferMcodeRegionFromTimeZone,
  resolveMcodeAuthEnvironment,
  setMcodeStartupBuildEnvironment,
  type McodeAuthEnvironment,
  type ResolveMcodeAuthEnvironmentOptions,
  type TuiBuildEnvironment,
} from '../auth/environment.js';
import { readTuiRegionPreference } from '../auth/region-preference.js';

const MANAGED_BACKEND_LANE_PATTERN = /^[A-Za-z0-9._-]+$/u;
const STARTUP_ENVIRONMENT_OPTION = '--env';
const ROOT_OPTIONS_WITH_REQUIRED_VALUES = new Set([
  '--lane',
  '--profile',
  '--resume',
  '--tui-mode',
  '-m',
  '--model',
  '--advisor',
  '--system-prompt',
  '--system-prompt-file',
  '--append-system-prompt',
  '--append-system-prompt-file',
]);
const STARTUP_ENVIRONMENT_ALIASES: Readonly<Record<string, TuiBuildEnvironment>> = Object.freeze({
  test: 'test',
  pre: 'staging',
  staging: 'staging',
  prod: 'prod',
});

const inheritedParentRuntimeManaged = process.env.__MAVIS_RUNTIME_MANAGED === '1';
let managedProcessDataDir: string | undefined;
let managedProcessRegion: McodeAuthEnvironment['region'] | undefined;

export function isTuiManagedProcessRegion(environment: {
  readonly MAVIS_REGION?: string;
  readonly MINIMAX_DATA_DIR?: string;
  readonly MAVIS_DATA_DIR?: string;
}): boolean {
  if (environment !== process.env || !managedProcessRegion) return false;
  if (managedProcessDataDir && !isTuiManagedProcessDataDir(environment)) return false;
  return readRuntimeRegion(environment.MAVIS_REGION) === managedProcessRegion;
}

export function resetTuiManagedProcessEnvironmentForTest(): void {
  managedProcessDataDir = undefined;
  managedProcessRegion = undefined;
}

export function isInheritedParentRuntimeManaged(environment: {
  readonly __MAVIS_RUNTIME_MANAGED?: string;
}): boolean {
  if (environment === process.env) return inheritedParentRuntimeManaged;
  return environment.__MAVIS_RUNTIME_MANAGED === '1';
}

export function isTuiManagedProcessDataDir(environment: {
  readonly MINIMAX_DATA_DIR?: string;
  readonly MAVIS_DATA_DIR?: string;
}): boolean {
  if (environment !== process.env || !managedProcessDataDir) return false;
  const minimax = environment.MINIMAX_DATA_DIR?.trim();
  const mavis = environment.MAVIS_DATA_DIR?.trim();
  if (!minimax && !mavis) return false;
  return (
    (!minimax || minimax === managedProcessDataDir) && (!mavis || mavis === managedProcessDataDir)
  );
}

export function getTuiManagedProcessDataDir(environment: {
  readonly MINIMAX_DATA_DIR?: string;
  readonly MAVIS_DATA_DIR?: string;
}): string | undefined {
  return isTuiManagedProcessDataDir(environment) ? managedProcessDataDir : undefined;
}

export interface ConfigureTuiRuntimeEnvironmentOptions extends ResolveMcodeAuthEnvironmentOptions {
  readonly target?: Record<string, string | undefined>;
  readonly dataDir?: string;
  readonly startupBuildEnvironment?: TuiBuildEnvironment;
}

export function configureTuiRuntimeEnvironment(
  options: ConfigureTuiRuntimeEnvironmentOptions = {},
): McodeAuthEnvironment {
  setLegacyByokProviderMigrationEnabled(false);
  setManagedPresetBaseUrlSyncEnabled(false);
  const { target = process.env, dataDir, startupBuildEnvironment, ...environmentOptions } = options;
  if (startupBuildEnvironment) setMcodeStartupBuildEnvironment(startupBuildEnvironment);
  const buildEnvironment = resolveMcodeAuthEnvironment(environmentOptions);
  const preferredRegion = dataDir
    ? readTuiRegionPreference(dataDir, buildEnvironment.buildEnv)
    : undefined;
  const sharedAuthScope = dataDir
    ? readSharedAuthScope(dataDir, buildEnvironment.buildEnv)
    : undefined;
  const rawTargetRegion = readRuntimeRegion(target.MAVIS_REGION);
  if (target === process.env && rawTargetRegion === undefined) {
    managedProcessRegion = undefined;
  }
  const hadExplicitUserRegion =
    rawTargetRegion !== undefined && !isTuiManagedProcessRegion(target);
  const inheritedRegion = hadExplicitUserRegion ? rawTargetRegion : undefined;
  const fallbackTimeZone = environmentOptions.timeZone ?? target.TZ;
  const environment = resolveMcodeAuthEnvironment({
    ...environmentOptions,
    runtimeRegion:
      environmentOptions.runtimeRegion ??
      inheritedRegion ??
      preferredRegion ??
      sharedAuthScope?.region ??
      inferMcodeRegionFromTimeZone(fallbackTimeZone),
  });
  if (dataDir) {
    const hadExplicitUserDataDir =
      target === process.env &&
      Boolean(target.MINIMAX_DATA_DIR?.trim() || target.MAVIS_DATA_DIR?.trim()) &&
      !isTuiManagedProcessDataDir(target);
    target.MINIMAX_DATA_DIR = dataDir;
    target.MAVIS_DATA_DIR = dataDir;
    if (target === process.env && !hadExplicitUserDataDir) {
      managedProcessDataDir = dataDir;
    }
  }
  target.MAVIS_REGION = environment.region;
  if (target === process.env) {
    managedProcessRegion =
      hadExplicitUserRegion || environmentOptions.runtimeRegion !== undefined
        ? undefined
        : environment.region;
  }
  target.MAVIS_BUILD_ENV = environment.buildEnv;
  target.__MAVIS_RUNTIME_MANAGED = '1';
  return environment;
}

export function parseTuiStartupEnvironment(value: string): TuiBuildEnvironment {
  const environment = STARTUP_ENVIRONMENT_ALIASES[value.trim()];
  if (!environment) {
    throw new Error('--env must be test, staging, pre, or prod.');
  }
  return environment;
}

export function resolveTuiStartupEnvironmentOption(
  argv: readonly string[],
  internalPackage: boolean,
): TuiBuildEnvironment | undefined {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--') break;
    if (argument === STARTUP_ENVIRONMENT_OPTION) {
      const value = argv[index + 1];
      if (!value || value.startsWith('-')) throw new Error('--env requires a value.');
      values.push(value);
      index += 1;
      continue;
    }
    if (argument.startsWith(`${STARTUP_ENVIRONMENT_OPTION}=`)) {
      values.push(argument.slice(STARTUP_ENVIRONMENT_OPTION.length + 1));
      continue;
    }
    if (ROOT_OPTIONS_WITH_REQUIRED_VALUES.has(argument)) {
      index += 1;
      continue;
    }
    if (argument === '--session' && argv[index + 1] && !argv[index + 1]?.startsWith('-')) {
      index += 1;
      continue;
    }
    if (!argument.startsWith('-')) break;
  }
  if (values.length === 0) return undefined;
  if (!internalPackage) {
    throw new Error('--env is only available in the internal MCode package.');
  }
  if (values.length > 1) throw new Error('--env may only be specified once.');
  return parseTuiStartupEnvironment(values[0] ?? '');
}

export function resolveTuiManagedBackendLane(
  value: string | undefined,
  buildEnv: McodeAuthEnvironment['buildEnv'] = resolveMcodeAuthEnvironment().buildEnv,
): string | undefined {
  if (value === undefined) return resolveManagedBackendLaneFromEnv(process.env, buildEnv);
  if (buildEnv !== 'test' && buildEnv !== 'staging') {
    throw new Error('--lane is only supported in test or staging builds.');
  }
  const lane = value.trim();
  if (!MANAGED_BACKEND_LANE_PATTERN.test(lane)) {
    throw new Error('--lane only accepts letters, numbers, dot, underscore, and hyphen.');
  }
  return lane;
}

export function shouldExposeTuiManagedBackendLane(
  buildEnv: McodeAuthEnvironment['buildEnv'] = resolveMcodeAuthEnvironment().buildEnv,
): boolean {
  return buildEnv === 'test' || buildEnv === 'staging';
}

function readSharedAuthScope(
  dataDir: string,
  buildEnv: McodeAuthEnvironment['buildEnv'],
): McodeAuthEnvironment | undefined {
  const authenticatedRegions = (['cn', 'en'] as const).filter((region) => {
    try {
      const namespace = createAuthNamespace({ dataDir, buildEnv, region });
      const state = JSON.parse(fs.readFileSync(namespace.statePath, 'utf8')) as Record<
        string,
        unknown
      >;
      return (
        state.buildEnv === buildEnv && state.region === region && isReusableAuthStatus(state.status)
      );
    } catch {
      return false;
    }
  });
  const region = authenticatedRegions.length === 1 ? authenticatedRegions[0] : undefined;
  return region ? { buildEnv, region } : undefined;
}

function isReusableAuthStatus(value: unknown): value is AuthStatus {
  return (
    value === 'authorizing' ||
    value === 'authenticated' ||
    value === 'refreshing' ||
    value === 'scope_upgrade_required' ||
    value === 'expired'
  );
}

function readRuntimeRegion(value: string | undefined): McodeAuthEnvironment['region'] | undefined {
  return value === 'cn' || value === 'en' ? value : undefined;
}

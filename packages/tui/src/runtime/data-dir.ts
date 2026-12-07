import { getPrimaryDataDirPath, getProfile } from '@mavis/config';
import { resolveMcodeDataEnvironment, type McodeDataEnvironment } from '../auth/environment.js';
import {
  configureTuiRuntimeEnvironment,
  getTuiManagedProcessDataDir,
  isInheritedParentRuntimeManaged,
  isTuiManagedProcessDataDir,
} from '../cli/environment.js';
import {
  DEFAULT_TUI_PROFILE_NAME,
  normalizeTuiProfile,
  parseTuiProfileName,
  peekCliProfileFromArgv,
} from './profile.js';

export type TuiDefaultDataDirResolver = () => string;

export interface TuiDataDirEnvironment {
  MINIMAX_DATA_DIR?: string;
  MAVIS_DATA_DIR?: string;
  MINIMAX_PROFILE?: string;
  __MAVIS_RUNTIME_MANAGED?: string;
}

export interface PrepareTuiDataDirOptions {
  environment?: TuiDataDirEnvironment;
  profile?: string | null;
  homeDir?: string;
  getBuildEnv?: () => McodeDataEnvironment;
  getDefaultDataDir?: TuiDefaultDataDirResolver;
  configureRuntimeEnvironment?: typeof configureTuiRuntimeEnvironment;
}

let selectedCliProfile: string | undefined;

export function setSelectedTuiCliProfile(profile: string | undefined): void {
  selectedCliProfile =
    profile !== undefined ? parseTuiProfileName(profile, '--profile') : undefined;
}

export function readEnvironmentProfile(
  environment: TuiDataDirEnvironment = process.env,
): string | undefined {
  const minimaxProfile = environment.MINIMAX_PROFILE;
  if (minimaxProfile !== undefined && minimaxProfile !== '') {
    return parseTuiProfileName(minimaxProfile, 'MINIMAX_PROFILE');
  }
  return undefined;
}

function readDataDirOverride(
  environment: TuiDataDirEnvironment,
  hasExplicitCliProfile = false,
): string | undefined {
  if (isTuiManagedProcessDataDir(environment)) return undefined;
  // A child CLI spawned inside a parent MCode Runtime's Bash inherits __MAVIS_RUNTIME_MANAGED=1
  // at process startup alongside the parent's MINIMAX_DATA_DIR; an explicit --profile on that child wins.
  if (hasExplicitCliProfile && isInheritedParentRuntimeManaged(environment)) return undefined;
  const minimaxDataDir = environment.MINIMAX_DATA_DIR?.trim();
  if (minimaxDataDir) return minimaxDataDir;

  const mavisDataDir = environment.MAVIS_DATA_DIR?.trim();
  return mavisDataDir || undefined;
}

export function resolveActiveTuiProfile(
  explicitProfile?: string,
  environment: TuiDataDirEnvironment = process.env,
): string | undefined {
  const effectiveCli = explicitProfile !== undefined ? explicitProfile : selectedCliProfile;
  const validatedCli =
    effectiveCli !== undefined ? parseTuiProfileName(effectiveCli, '--profile') : undefined;
  const validatedEnv = validatedCli === undefined ? readEnvironmentProfile(environment) : undefined;
  if (readDataDirOverride(environment, validatedCli !== undefined)) return undefined;
  return validatedCli ?? validatedEnv;
}

export function resolveDefaultTuiDataDir(
  _buildEnv: McodeDataEnvironment,
  getPrimaryDataDir: typeof getPrimaryDataDirPath = getPrimaryDataDirPath,
  getCurrentProfile: typeof getProfile = getProfile,
  homeDir?: string,
): string {
  const currentProfile = getCurrentProfile();
  return getPrimaryDataDir(
    homeDir,
    currentProfile === DEFAULT_TUI_PROFILE_NAME ? null : currentProfile,
  );
}

function defaultTuiDataDir(): string {
  return resolveDefaultTuiDataDir(resolveMcodeDataEnvironment());
}

function resolveEffectiveTuiDataDir(options: {
  readonly environment: TuiDataDirEnvironment;
  readonly explicitProfile: string | null | undefined;
  readonly homeDir?: string;
  readonly allowManagedStartupDir: boolean;
  readonly fallbackDataDir: () => string;
}): string {
  const { environment, explicitProfile, homeDir, allowManagedStartupDir, fallbackDataDir } =
    options;
  const override = readDataDirOverride(environment, explicitProfile !== undefined);
  if (override) return override;
  if (explicitProfile !== undefined) {
    return getPrimaryDataDirPath(homeDir, normalizeTuiProfile(explicitProfile, '--profile'));
  }
  const envProfile = readEnvironmentProfile(environment);
  if (envProfile !== undefined) {
    return getPrimaryDataDirPath(homeDir, normalizeTuiProfile(envProfile, 'MINIMAX_PROFILE'));
  }
  if (allowManagedStartupDir) {
    const managed = getTuiManagedProcessDataDir(environment);
    if (managed) return managed;
  }
  return fallbackDataDir();
}

export function getTuiDataDirPath(
  environment: TuiDataDirEnvironment = process.env,
  getDefaultDataDir: () => string = defaultTuiDataDir,
  argv?: readonly string[],
): string {
  const cliProfile =
    selectedCliProfile ??
    (argv !== undefined
      ? peekCliProfileFromArgv(argv)
      : environment === process.env
        ? peekCliProfileFromArgv(process.argv.slice(2))
        : undefined);
  return resolveEffectiveTuiDataDir({
    environment,
    explicitProfile: cliProfile,
    allowManagedStartupDir: getDefaultDataDir === defaultTuiDataDir,
    fallbackDataDir: getDefaultDataDir,
  });
}

export function resolveTuiDataDir(
  getDefaultDataDir: TuiDefaultDataDirResolver = defaultTuiDataDir,
  environment: TuiDataDirEnvironment = process.env,
): string {
  return getTuiDataDirPath(environment, getDefaultDataDir);
}

export async function prepareTuiDataDir(options: PrepareTuiDataDirOptions = {}): Promise<string> {
  const environment = options.environment ?? process.env;
  const effectiveExplicit = options.profile !== undefined ? options.profile : selectedCliProfile;
  const buildEnv = (options.getBuildEnv ?? resolveMcodeDataEnvironment)();
  const dataDir = resolveEffectiveTuiDataDir({
    environment,
    explicitProfile: effectiveExplicit,
    homeDir: options.homeDir,
    allowManagedStartupDir: options.homeDir === undefined,
    fallbackDataDir:
      options.getDefaultDataDir ??
      (() =>
        resolveDefaultTuiDataDir(buildEnv, getPrimaryDataDirPath, getProfile, options.homeDir)),
  });

  (options.configureRuntimeEnvironment ?? configureTuiRuntimeEnvironment)({
    dataDir,
  });
  return dataDir;
}

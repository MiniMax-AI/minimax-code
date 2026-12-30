import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

import {
  ConfigFileError,
  loadConfigFromFile,
  type Config,
  type LoadConfigFromFileOptions,
} from '@mavis/config';

import { TuiExecError } from './exit-policy.js';

export async function resolveTuiRuntimeConfigPath(
  reference: string,
  workspaceDir: string,
): Promise<string> {
  const file = await realpath(expandConfigPath(reference, workspaceDir)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new TuiExecError('invocation', `--config is invalid: ${message}`, {
      cause: error,
    });
  });
  const info = await stat(file).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new TuiExecError('invocation', `--config is invalid: ${message}`, {
      cause: error,
    });
  });
  if (!info.isFile()) {
    throw new TuiExecError('invocation', '--config must reference a file.');
  }
  return file;
}

export async function loadTuiRuntimeConfig(
  configPath: string,
  options: Omit<LoadConfigFromFileOptions, 'invalidSections'>,
): Promise<Config> {
  try {
    // A file passed with --config is a deliberate choice: report invalid
    // sections instead of silently running with their defaults.
    return loadConfigFromFile(configPath, { ...options, invalidSections: 'reject' });
  } catch (error) {
    const message =
      error instanceof ConfigFileError
        ? error.message
        : `Config is invalid: ${configPath}${error instanceof Error ? ` (${error.message})` : ''}`;
    throw new TuiExecError('config', message, {
      cause: error,
    });
  }
}

function expandConfigPath(reference: string, baseDir: string): string {
  const value = reference.trim();
  if (!value) throw new TuiExecError('invocation', 'Path value cannot be empty.');
  const expanded =
    value === '~'
      ? homedir()
      : value.startsWith('~/') || value.startsWith('~\\')
        ? resolve(homedir(), value.slice(2))
        : value;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

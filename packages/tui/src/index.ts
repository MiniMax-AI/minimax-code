#!/usr/bin/env node

import { fileURLToPath } from 'node:url';

import {
  configureTuiRuntimeEnvironment,
  resolveTuiStartupEnvironmentOption,
} from './cli/environment.js';
import { prepareMcodePrefixProcess } from './update/prefix-update.js';
import { isInternalMcodePackageName, resolveMcodePackageName } from './update/install-source.js';

function isHelpOrVersionOnly(argv: readonly string[]): boolean {
  return argv.some(
    (arg) => arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V',
  );
}

async function main(): Promise<void> {
  const packageName = resolveMcodePackageName(fileURLToPath(import.meta.url));
  const internalPackage = isInternalMcodePackageName(packageName);
  const rawArgs = process.argv.slice(2);
  let startupBuildEnvironment: ReturnType<typeof resolveTuiStartupEnvironmentOption>;
  let dataDir: string | undefined;
  try {
    startupBuildEnvironment = resolveTuiStartupEnvironmentOption(rawArgs, internalPackage);
    const { getTuiDataDirPath } = await import('./runtime/data-dir.js');
    try {
      dataDir = getTuiDataDirPath();
    } catch (profileError) {
      if (!isHelpOrVersionOnly(rawArgs)) throw profileError;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  configureTuiRuntimeEnvironment({
    ...(dataDir ? { dataDir } : {}),
    ...(startupBuildEnvironment ? { startupBuildEnvironment } : {}),
  });
  const prefixProcess = await prepareMcodePrefixProcess();
  try {
    const { runTuiCli } = await import('./cli/main.js');
    await runTuiCli({
      allowStartupEnvironmentSelection: internalPackage,
      // Every distribution ships the Bunny Agent, so the shortcut is never package-gated.
      exposeBunny: true,
    });
  } finally {
    prefixProcess.remove();
  }
}

await main();

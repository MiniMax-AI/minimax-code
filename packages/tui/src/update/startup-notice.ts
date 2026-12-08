import { isBackgroundNetworkDisabled } from '@mavis/config';
import type { McodeUpdatePlan } from './application.js';

export interface McodeStartupUpdateNotice {
  readonly latestVersion: string;
}

export function shouldCheckMcodeUpdateOnStartup(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isBackgroundNetworkDisabled(environment);
}

export function resolveMcodeStartupUpdateNotice(
  plan: McodeUpdatePlan,
): McodeStartupUpdateNotice | undefined {
  if (plan.kind !== 'package-manager') return undefined;
  const latestVersion = plan.latestVersion.trim();
  return latestVersion ? { latestVersion } : undefined;
}

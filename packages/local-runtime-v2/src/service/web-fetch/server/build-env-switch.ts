import { isManagedRoutingBuildEnv } from '@mavis/agent-tools/desktop';

import { getRawRuntimeBuildEnv } from '../../../infra/config/routing-headers.js';

/** Whether this user may send page URLs to the server reader at all. */
export interface WebFetchServerSwitch {
  serverReaderEnabled(userKey: string): boolean;
}

/**
 * Test-only override: an internal build started with this variable uses the
 * server reader regardless of the archon_biz switch. Kept until the archon_biz
 * endpoint serves the test environments; a production build ignores it.
 * @internal Exported only for focused tests.
 */
export const WEB_FETCH_SERVER_READER_ENV_VAR = 'MCODE_WEB_FETCH_SERVER_READER';

export interface BuildEnvServerSwitchOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly buildEnv?: string;
}

export function buildEnvServerSwitch(
  options: BuildEnvServerSwitchOptions = {},
): WebFetchServerSwitch {
  const env = options.env ?? process.env;
  const buildEnv = options.buildEnv ?? getRawRuntimeBuildEnv();
  const enabled =
    isManagedRoutingBuildEnv(buildEnv) && isTruthyFlag(env[WEB_FETCH_SERVER_READER_ENV_VAR]);
  return { serverReaderEnabled: () => enabled };
}

/** On when any of the switches is on. */
export function anyServerSwitch(
  ...switches: readonly WebFetchServerSwitch[]
): WebFetchServerSwitch {
  return {
    serverReaderEnabled: (userKey) => switches.some((item) => item.serverReaderEnabled(userKey)),
  };
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

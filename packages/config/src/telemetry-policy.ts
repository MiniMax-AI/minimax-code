import { getConfig, type TelemetryConfig } from './config.js';

export type TelemetryChannel = keyof TelemetryConfig;

const TELEMETRY_OPT_OUT_ENV = ['MCODE_DISABLE_TELEMETRY', 'DO_NOT_TRACK'] as const;
const BACKGROUND_NETWORK_OPT_OUT_ENV = [
  'MCODE_OFFLINE',
  ...TELEMETRY_OPT_OUT_ENV,
] as const;

function isTruthyEnvFlag(value: string | undefined): boolean {
  return /^(?:1|true|yes|on)$/iu.test(value?.trim() ?? '');
}

/**
 * True when automatic background network checks (such as startup update notices
 * or background model-catalog refreshes) are disabled by offline/privacy env flags.
 */
export function isBackgroundNetworkDisabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return BACKGROUND_NETWORK_OPT_OUT_ENV.some((key) => isTruthyEnvFlag(environment[key]));
}

/**
 * True only when the channel is explicitly opted in and no global opt-out is set.
 * An unreadable config never authorizes an upload.
 */
export function isTelemetryChannelEnabled(
  channel: TelemetryChannel,
  readConfigured: () => boolean | undefined = () => getConfig().telemetry[channel],
): boolean {
  if (TELEMETRY_OPT_OUT_ENV.some((key) => isTruthyEnvFlag(process.env[key]))) return false;
  try {
    return readConfigured() === true;
  } catch {
    return false;
  }
}

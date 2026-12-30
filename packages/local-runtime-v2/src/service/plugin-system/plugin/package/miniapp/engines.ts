const REQUIREMENT = /^>=\s*(\d+)\.(\d+)\.(\d+)$/u;
const HOST_CORE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u;

export type VersionCore = readonly [number, number, number];

/** Only `>=MAJOR.MINOR.PATCH` is supported; anything else is a manifest error. */
export function parseMcodeEngineRequirement(requirement: string): VersionCore | undefined {
  return core(REQUIREMENT.exec(requirement.trim()));
}

/** Pre-release and build suffixes are ignored: `3.2.0-beta.1` counts as `3.2.0`. */
function parseHostVersionCore(hostVersion: string): VersionCore | undefined {
  return core(HOST_CORE.exec(hostVersion.trim()));
}

/**
 * The product rule in one place: a Host withholds a Mini App only when it is a parsable release
 * older than the package's `engines.mcode`. No requirement, no Host version, or a version the Host
 * cannot parse (a dev build without one) never gates.
 */
export function hostWithholdsMiniApp(
  hostVersion: string | undefined,
  requirement: string | undefined,
): boolean {
  if (!requirement || !hostVersion || !parseHostVersionCore(hostVersion)) return false;
  return !satisfiesMcodeEngine(hostVersion, requirement);
}

/**
 * The version a Host answers `engines.mcode` with. A build that carries the Mini App contract
 * code is at least as capable as the release that first ships it, even while its app version
 * still lags behind (preview and dev builds between releases): the later of the two wins. An
 * app version the gate cannot parse is returned as is, so it keeps not gating.
 */
export function laterHostVersion(appVersion: string, contractVersion: string): string {
  const app = parseHostVersionCore(appVersion);
  const contract = parseHostVersionCore(contractVersion);
  if (!app || !contract) return appVersion;
  return compareCores(contract, app) > 0 ? contractVersion : appVersion;
}

function compareCores(left: VersionCore, right: VersionCore): number {
  const [leftMajor, leftMinor, leftPatch] = left;
  const [rightMajor, rightMinor, rightPatch] = right;
  if (leftMajor !== rightMajor) return leftMajor < rightMajor ? -1 : 1;
  if (leftMinor !== rightMinor) return leftMinor < rightMinor ? -1 : 1;
  if (leftPatch !== rightPatch) return leftPatch < rightPatch ? -1 : 1;
  return 0;
}

function satisfiesMcodeEngine(hostVersion: string, requirement: string): boolean {
  const required = parseMcodeEngineRequirement(requirement);
  const host = parseHostVersionCore(hostVersion);
  if (!required || !host) return false;
  const [hostMajor, hostMinor, hostPatch] = host;
  const [major, minor, patch] = required;
  if (hostMajor !== major) return hostMajor > major;
  if (hostMinor !== minor) return hostMinor > minor;
  return hostPatch >= patch;
}

function core(match: RegExpExecArray | null): VersionCore | undefined {
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

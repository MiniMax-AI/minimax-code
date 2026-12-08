const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/u;

export function parseMcodeVersion(value: string): string {
  if (!VERSION_PATTERN.test(value)) {
    throw new Error(`Invalid MCode version: ${JSON.stringify(value)}`);
  }
  return value;
}

interface ParsedVersion {
  core: number[];
  prerelease: Array<number | string>;
}

function parsedVersion(value: string): ParsedVersion {
  parseMcodeVersion(value);
  const [coreText = '', prereleaseText] = value.split('-', 2);
  return {
    core: coreText.split('.').map((part) => Number.parseInt(part, 10)),
    prerelease: prereleaseText
      ? prereleaseText.split('.').map((part) => (/^\d+$/u.test(part) ? Number(part) : part))
      : [],
  };
}

export function compareMcodeVersions(left: string, right: string): number {
  const leftVersion = parsedVersion(left);
  const rightVersion = parsedVersion(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftVersion.core[index] ?? 0) - (rightVersion.core[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (leftVersion.prerelease.length === 0 && rightVersion.prerelease.length > 0) return 1;
  if (rightVersion.prerelease.length === 0 && leftVersion.prerelease.length > 0) return -1;
  const length = Math.max(leftVersion.prerelease.length, rightVersion.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftVersion.prerelease[index];
    const rightPart = rightVersion.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    if (typeof leftPart === 'number' && typeof rightPart === 'number') return leftPart - rightPart;
    if (typeof leftPart === 'number') return -1;
    if (typeof rightPart === 'number') return 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

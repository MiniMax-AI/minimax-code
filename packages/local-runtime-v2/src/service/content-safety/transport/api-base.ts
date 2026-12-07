import type { MavisBuildEnv, MavisRegion } from '@mavis/config';

const SAFETY_API_BASE: Record<MavisRegion, Record<MavisBuildEnv, string>> = {
  cn: {
    dev: 'https://api.minimaxi.com',
    test: 'https://api.minimaxi.com',
    staging: 'https://api.minimaxi.com',
    prod: 'https://agent.minimax.cn',
  },
  en: {
    dev: 'https://api.minimaxi.com',
    test: 'https://api.minimaxi.com',
    staging: 'https://api.minimaxi.com',
    prod: 'https://agent.minimax.io',
  },
};

export function resolveSafetyApiBase(
  region: MavisRegion,
  buildEnv: MavisBuildEnv,
  testBaseURL: string | undefined,
): string {
  if (buildEnv === 'test' && testBaseURL && isLoopbackHttpURL(testBaseURL)) {
    return testBaseURL.replace(/\/+$/u, '');
  }
  return SAFETY_API_BASE[region][buildEnv];
}

function isLoopbackHttpURL(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

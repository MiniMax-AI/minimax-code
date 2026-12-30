import type { MavisBuildEnv, MavisRegion } from '@mavis/config';

/**
 * Public web origins of MiniMax Code, keyed by account region and build
 * environment. Shared by features that link users to the web app, such as the
 * logout redirect and the Desktop download page.
 */
export const WEB_ORIGINS: Readonly<Record<MavisRegion, Readonly<Record<MavisBuildEnv, string>>>> = {
  cn: {
    dev: 'https://matrix-test.example.invalid',
    test: 'https://matrix-test.example.invalid',
    staging: 'https://matrix-pre.example.invalid',
    prod: 'https://code.minimax.cn',
  },
  en: {
    dev: 'https://matrix-overseas-test.example.invalid',
    test: 'https://matrix-overseas-test.example.invalid',
    staging: 'https://matrix-overseas-pre.example.invalid',
    prod: 'https://code.minimax.io',
  },
};

export function webOrigin(scope: {
  readonly region: MavisRegion;
  readonly buildEnv: MavisBuildEnv;
}): string {
  return WEB_ORIGINS[scope.region][scope.buildEnv];
}

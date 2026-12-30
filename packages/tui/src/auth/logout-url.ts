import type { MavisBuildEnv, MavisRegion } from '@mavis/config';

import { webOrigin } from '../web-origins.js';

export function buildMcodeLogoutUrl(scope: {
  readonly region: MavisRegion;
  readonly buildEnv: MavisBuildEnv;
}): string {
  const origin = webOrigin(scope);
  return `${origin}/auth/logout?logout_redirect_uri=${encodeURIComponent(origin)}`;
}

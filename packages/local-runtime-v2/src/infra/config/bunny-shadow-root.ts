/**
 * Where 影子 Bunny keeps its files, outside dataDir. In infra so the shadow service, the step
 * snapshots and the state history put their directories under the same root without a cycle.
 */
import { isAbsolute, resolve, sep } from 'node:path';

/** BUNNY_SHADOW_ROOT, else <dataDir>-bunny-shadow; a root inside dataDir is refused. */
export function resolveShadowRootFor(dataDir: string, env: NodeJS.ProcessEnv): string | undefined {
  const source = resolve(dataDir);
  const pinned = env.BUNNY_SHADOW_ROOT?.trim();
  const root = pinned && isAbsolute(pinned) ? resolve(pinned) : `${source}-bunny-shadow`;
  return root === source || root.startsWith(source + sep) ? undefined : root;
}

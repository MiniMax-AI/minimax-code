/**
 * Build gate of 影子 Bunny: the Developer Tools settings page, 「先看第一步」, result comparison,
 * their HTTP routes and the Bunny step snapshots they fork from.
 *
 * Open in dev (local development), test packages and internal packages (`__MAVIS_BUILD_INTERNAL`,
 * built against staging). Closed in standalone staging, public production and inside packages
 * (`__MAVIS_BUILD_INSIDE`; the two variants are exclusive, see product-build-identity).
 *
 * Also closed while config.yaml sets `productionParity` (the internal 「按正式版功能运行」 switch):
 * the runtime then resolves features as a public production package, and that package has no
 * 影子 Bunny. The flag is read from the config value, so the gate holds before that switch
 * exists on a branch and after it lands.
 *
 * Deliberately separate from `isBunnyVariantEnabled`: 多版本对比, the reset tools and the state
 * history keep their dev/test-only scope, and the Inspector's default Bunny capture is unchanged.
 *
 * Lives in infra so every Bunny developer service (shadow, step snapshots, 多版本对比) reads the
 * same gate without importing one another.
 */
import { getRuntimeBuildEnv, isInternalBuild } from '@mavis/config';

/**
 * Whether a resolved config asks for production parity; anything but `true` means no.
 *
 * @internal Exported only for focused tests.
 */
export function readProductionParity(config: unknown): boolean {
  return (
    typeof config === 'object' &&
    config !== null &&
    (config as Record<string, unknown>).productionParity === true
  );
}

export function isBunnyShadowEnabled(
  env: NodeJS.ProcessEnv = process.env,
  config?: unknown,
): boolean {
  if (env.__MAVIS_BUILD_INSIDE === 'true') return false;
  if (readProductionParity(config)) return false;
  return ['dev', 'test'].includes(getRuntimeBuildEnv()) || isInternalBuild(env);
}

/**
 * The gate the HTTP routes ask on every request. It re-reads the config, so the routes answer 404
 * as soon as production parity is saved, before the restart that drops the composed owners. A
 * config that cannot be read keeps the gate closed.
 */
export function createBunnyShadowGate(
  config: () => unknown,
  env: NodeJS.ProcessEnv = process.env,
): () => boolean {
  return () => {
    let current: unknown;
    try {
      current = config();
    } catch {
      return false;
    }
    return isBunnyShadowEnabled(env, current);
  };
}

/** Reads the config once for a startup composition; an unreadable config closes the gate. */
export function isBunnyShadowEnabledAtStartup(
  config: (() => unknown) | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return config ? createBunnyShadowGate(config, env)() : isBunnyShadowEnabled(env);
}

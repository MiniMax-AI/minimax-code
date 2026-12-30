/**
 * The 影子 Bunny owner exists only where its build gate opens (infra/config/bunny-shadow-gate.ts: dev, test and
 * internal builds, never staging, production, inside or production parity). It also needs shadow.mjs on disk;
 * without it every action answers 501.
 */
import { resolve } from 'node:path';

import { getRuntimeBuildEnv, getRuntimeRegion } from '@mavis/config';

import { isBunnyShadowEnabledAtStartup } from '../../infra/config/bunny-shadow-gate.js';
import { resolveShadowRootFor } from '../../infra/config/bunny-shadow-root.js';
import { resolveStepSnapshotDir } from '../bunny-step-snapshot/index.js';
import { createShadowCli, resolveShadowScript } from './cli.js';
import type { ShadowMessageReader, ShadowSessionReader } from './contracts.js';
import { BunnyShadowService } from './service.js';

/** @internal Re-exported only for focused tests. */
export { resolveShadowRootFor };

export interface BunnyShadowCompositionInput {
  readonly dataDir: string;
  readonly sessionSystem: {
    readonly repositories: {
      readonly sessions: ShadowSessionReader;
      readonly messages: ShadowMessageReader;
    };
  };
  readonly authContext?: () => { readonly accessToken?: string } | null | undefined;
  readonly nowMs: () => number;
  readonly env?: NodeJS.ProcessEnv;
  /** The runtime config; `productionParity` closes the gate (see infra/config/bunny-shadow-gate.ts). */
  readonly config?: () => unknown;
}

export function composeBunnyShadow(input: BunnyShadowCompositionInput): {
  readonly bunnyShadow?: BunnyShadowService;
} {
  const env = input.env ?? process.env;
  if (!isBunnyShadowEnabledAtStartup(input.config, env)) return {};
  // A shadow host never offers 影子 Bunny itself: no shadow inside a shadow run.
  if (env.BUNNY_SHADOW_RUN_DIR?.trim()) return {};
  const root = resolveShadowRootFor(input.dataDir, env);
  if (!root) return {};
  const script = resolveShadowScript(env);
  const stepSnapshotDir = resolveStepSnapshotDir(input.dataDir, env);
  return {
    bunnyShadow: new BunnyShadowService({
      dataDir: resolve(input.dataDir),
      root,
      sessions: input.sessionSystem.repositories.sessions,
      messages: input.sessionSystem.repositories.messages,
      ...(script ? { cli: createShadowCli(script, env) } : {}),
      ...(input.authContext ? { authContext: input.authContext } : {}),
      runtimeEnv: () => ({ buildEnv: getRuntimeBuildEnv(), region: getRuntimeRegion() }),
      ...(stepSnapshotDir ? { stepSnapshotDir } : {}),
      nowMs: input.nowMs,
    }),
  };
}

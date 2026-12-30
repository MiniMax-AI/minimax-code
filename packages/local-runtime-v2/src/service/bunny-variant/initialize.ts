/**
 * The "多版本对比" feature exists only in dev and test builds; an inside build or a production
 * package never composes it, and its routes answer 404 there.
 *
 * Its replay engine (BunnyVariantService) is also composed where only 影子 Bunny is open (an
 * internal build), because 「先看第一步」 replays through it. The 多版本对比 routes and Developer
 * Tools card still follow isBunnyVariantEnabled, so an internal build answers them with 404.
 */
import { join } from 'node:path';

import { bunnyPromptSwitchesInConfig, getRuntimeBuildEnv } from '@mavis/config';

import { isBunnyShadowEnabledAtStartup } from '../../infra/config/bunny-shadow-gate.js';
import type { LocalModelResolverLike } from '../model-system/index.js';
import { resolveBuiltinPromptAssetsDir } from '../agent/index.js';
import { gitPromptRevisions } from './bunny-anchor.js';
import { createVariantModelRunner } from './model-runner.js';
import { BunnyVariantService } from './service.js';
import {
  createBunnySessionDirectory,
  createInspectorCallSource,
  type InspectorReader,
} from './sources.js';

export function isBunnyVariantEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['dev', 'test'].includes(getRuntimeBuildEnv()) && env.__MAVIS_BUILD_INSIDE !== 'true';
}

export interface BunnyVariantCompositionInput {
  /** Absent when the build does not compose the LLM Context Inspector. */
  readonly inspector?: { readonly service: InspectorReader };
  readonly sessionSystem: {
    readonly repositories: {
      readonly sessions: Parameters<typeof createBunnySessionDirectory>[0]['sessions'];
      readonly assignmentTasks: Parameters<
        typeof createBunnySessionDirectory
      >[0]['assignmentTasks'];
    };
  };
  readonly resolver: Pick<LocalModelResolverLike, 'resolveModel'>;
  readonly nowMs: () => number;
  /**
   * The runtime config: the 影子 Bunny gate reads production parity, and a prompt recorded by
   * another build is swapped under its Bunny switches.
   */
  readonly config?: () => unknown;
}

export function composeBunnyVariant(input: BunnyVariantCompositionInput): {
  readonly bunnyVariant?: BunnyVariantService;
} {
  const shadowOpen = isBunnyShadowEnabledAtStartup(input.config);
  if (!(isBunnyVariantEnabled() || shadowOpen) || !input.inspector) return {};
  return {
    bunnyVariant: new BunnyVariantService({
      calls: createInspectorCallSource(input.inspector.service),
      sessions: createBunnySessionDirectory(input.sessionSystem.repositories),
      runner: createVariantModelRunner({ resolver: input.resolver, nowMs: input.nowMs }),
      bunnyAgentDir: async () => join(await resolveBuiltinPromptAssetsDir(), 'bunny'),
      promptRevisions: gitPromptRevisions,
      bunnyPromptSwitches: () =>
        bunnyPromptSwitchesInConfig(
          input.config?.() as Parameters<typeof bunnyPromptSwitchesInConfig>[0],
        ),
      nowMs: input.nowMs,
      bunnyCaptureEnabled: () => input.inspector?.service.captureState(true).enabled ?? false,
    }),
  };
}

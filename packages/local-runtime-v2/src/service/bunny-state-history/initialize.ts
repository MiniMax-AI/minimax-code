/**
 * Starts the Bunny state history recorder in dev and test builds only (the same switch as
 * 多版本对比). It records nothing until the first Bunny turn of the process, never inside a
 * shadow runtime (whose dataDir is a throwaway clone), and never in unit tests unless asked.
 *
 * The history lives outside dataDir, next to the shadow runs: <shadow root>/state-history.
 */
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getTableName } from 'drizzle-orm';

import { bunnySettings } from '../../infra/db/schema/bunny-store.js';
import { preferences } from '../../infra/db/schema/preferences.js';
import { resolveShadowRootFor } from '../../infra/config/bunny-shadow-root.js';
import { isBunnyVariantEnabled } from '../bunny-variant/index.js';
import { resolveBuildInfo } from './build-info.js';
import type { BunnyStateHistoryInput } from './contracts.js';
import { BunnyStateHistoryRecorder } from './recorder.js';
import {
  bunnySettingValues,
  configValues,
  preferenceValues,
  type SettingsSnapshot,
} from './settings.js';
import { StateHistoryStore } from './store.js';

const MIB = 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * MIB;
const DEFAULT_MAX_BLOB_BYTES = 512 * MIB;

/**
 * BUNNY_STATE_HISTORY_DIR (absolute, outside dataDir), else <shadow root>/state-history.
 *
 * @internal Exported only for focused tests.
 */
export function resolveStateHistoryDir(
  dataDir: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const source = resolve(dataDir);
  const pinned = env.BUNNY_STATE_HISTORY_DIR?.trim();
  if (pinned) {
    if (!isAbsolute(pinned)) return undefined;
    const dir = resolve(pinned);
    return dir === source || dir.startsWith(source + sep) ? undefined : dir;
  }
  // Same root as the shadow runs (bunny-shadow): BUNNY_SHADOW_ROOT, else <dataDir>-bunny-shadow.
  const root = resolveShadowRootFor(dataDir, env);
  return root ? resolve(root, 'state-history') : undefined;
}

/** @internal Exported only for focused tests. */
export function stateHistoryEnabled(env: NodeJS.ProcessEnv): boolean {
  if (!isBunnyVariantEnabled(env)) return false;
  const flag = env.BUNNY_STATE_HISTORY?.trim();
  if (flag === '0' || flag === 'false') return false;
  // A shadow runtime replays a clone; recording it would mix its writes into the source history.
  if (env.BUNNY_SHADOW_RUN_DIR?.trim()) return false;
  if (env.VITEST && flag !== '1') return false;
  return true;
}

function bytesFromEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function readSnapshot(input: BunnyStateHistoryInput): Partial<SettingsSnapshot> {
  const snapshot: { -readonly [K in keyof SettingsSnapshot]?: SettingsSnapshot[K] } = {};
  // An unavailable Bunny store is an empty in-memory stand-in: reading it would look like every
  // setting was deleted.
  if (input.bunnyStore.unavailable === undefined) {
    snapshot[getTableName(bunnySettings)] = bunnySettingValues(
      input.bunnyStore.db
        .select({ key: bunnySettings.key, valueJson: bunnySettings.valueJson })
        .from(bunnySettings)
        .all(),
    );
  }
  snapshot.preferences = preferenceValues(
    input.db
      .select({ key: preferences.key, valueJson: preferences.valueJson })
      .from(preferences)
      .all(),
  );
  snapshot.config = configValues(input.config());
  return snapshot;
}

/**
 * Subscribes the recorder to runtime events; returns it (for tests) or undefined when off.
 *
 * Build gate: production, staging and inside packages return before subscribing, creating the
 * history directory or reading any setting, whatever BUNNY_STATE_HISTORY says. Same switch as the
 * Bunny debug tools (isBunnyVariantEnabled: MAVIS_BUILD_ENV dev/test, not an inside build).
 */
export function bindBunnyStateHistory(
  input: BunnyStateHistoryInput,
): BunnyStateHistoryRecorder | undefined {
  const env = input.env ?? process.env;
  if (!isBunnyVariantEnabled(env)) return undefined;
  if (!stateHistoryEnabled(env)) return undefined;
  const dir = resolveStateHistoryDir(input.dataDir, env);
  if (!dir) return undefined;
  const startedAtMs = input.nowMs();
  const buildId = `${process.pid}-${startedAtMs}`;
  const { warn } = input;
  const recorder = new BunnyStateHistoryRecorder({
    dataDir: resolve(input.dataDir),
    store: new StateHistoryStore(
      dir,
      bytesFromEnv(env.BUNNY_STATE_HISTORY_MAX_BYTES, DEFAULT_MAX_BLOB_BYTES),
      input.nowMs,
    ),
    maxFileBytes: bytesFromEnv(env.BUNNY_STATE_HISTORY_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES),
    nowMs: input.nowMs,
    buildId,
    resolveBuild: () =>
      resolveBuildInfo({ env, moduleDir: fileURLToPath(new URL('.', import.meta.url)), buildId }),
    readSettings: () => readSnapshot(input),
    warn,
  });
  input.eventBus.subscribe({
    next: (event) => {
      try {
        recorder.handle(event);
      } catch (error) {
        warn(error);
      }
    },
  });
  return recorder;
}

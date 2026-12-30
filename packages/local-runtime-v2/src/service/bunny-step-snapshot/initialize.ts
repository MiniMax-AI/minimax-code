/**
 * Starts the Bunny step snapshots where 影子 Bunny is offered (its build gate: dev, test and
 * internal builds), never inside a shadow runtime (its dataDir is a throwaway copy) and never
 * in unit tests unless asked. Snapshots live outside dataDir: <shadow root>/step-snapshots.
 */
import { isAbsolute, resolve, sep } from 'node:path';

import type { GlobalEvent } from '@mavis/shared/global-events';

import type { AppDb } from '../../infra/db/client.js';
import type { BunnyStore } from '../../infra/db/bunny-store.js';
import { isBunnyShadowEnabled } from '../../infra/config/bunny-shadow-gate.js';
import { resolveShadowRootFor } from '../../infra/config/bunny-shadow-root.js';
import { StepSnapshotRecorder } from './recorder.js';
import { StepSnapshotStore } from './store.js';

const MIB = 1024 * 1024;
const DEFAULT_KEEP_STEPS = 20;
const DEFAULT_MAX_FILE_BYTES = 2 * MIB;
/** What one phase reads in all, synchronously on the event bus. */
const DEFAULT_MAX_TOTAL_BYTES = 16 * MIB;

export interface BunnyStepSnapshotInput {
  readonly dataDir: string;
  readonly db: AppDb;
  readonly bunnyStore: Pick<BunnyStore, 'db' | 'unavailable'>;
  /** The resolved runtime config; only Bunny-relevant, non-secret leaves are kept. */
  readonly config: () => unknown;
  readonly eventBus: {
    subscribe(subscriber: { next(value: GlobalEvent): void }): () => void;
  };
  readonly nowMs: () => number;
  readonly env?: NodeJS.ProcessEnv;
  /** Capture failures; they never reach the turn. */
  readonly warn: (error: unknown) => void;
}

/**
 * BUNNY_STEP_SNAPSHOT_DIR (absolute, outside dataDir), else <shadow root>/step-snapshots, with
 * the shadow root resolved like the state history: BUNNY_SHADOW_ROOT, else <dataDir>-bunny-shadow.
 */
export function resolveStepSnapshotDir(
  dataDir: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const source = resolve(dataDir);
  const outside = (dir: string) =>
    dir === source || dir.startsWith(source + sep) ? undefined : dir;
  const pinned = env.BUNNY_STEP_SNAPSHOT_DIR?.trim();
  if (pinned) return isAbsolute(pinned) ? outside(resolve(pinned)) : undefined;
  const root = resolveShadowRootFor(dataDir, env);
  return root ? resolve(root, 'step-snapshots') : undefined;
}

/** @internal Exported only for focused tests. */
export function stepSnapshotsEnabled(env: NodeJS.ProcessEnv, config?: unknown): boolean {
  if (!isBunnyShadowEnabled(env, config)) return false;
  const flag = env.BUNNY_STEP_SNAPSHOTS?.trim();
  if (flag === '0' || flag === 'false') return false;
  if (env.BUNNY_SHADOW_RUN_DIR?.trim()) return false;
  if (env.VITEST && flag !== '1') return false;
  return true;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

/**
 * Subscribes the recorder; returns it (for tests) or undefined when off. Production, standalone
 * staging and inside builds return before subscribing or touching the disk, whatever the env
 * flags say.
 */
export function bindBunnyStepSnapshots(
  input: BunnyStepSnapshotInput,
): StepSnapshotRecorder | undefined {
  const env = input.env ?? process.env;
  let config: unknown;
  try {
    config = input.config();
  } catch {
    return undefined;
  }
  if (!stepSnapshotsEnabled(env, config)) return undefined;
  const dir = resolveStepSnapshotDir(input.dataDir, env);
  if (!dir) return undefined;
  const { bunnyStore, warn } = input;
  const recorder = new StepSnapshotRecorder({
    store: new StepSnapshotStore(
      dir,
      positiveInt(env.BUNNY_STEP_SNAPSHOT_KEEP, DEFAULT_KEEP_STEPS),
      input.nowMs,
    ),
    dataDir: resolve(input.dataDir),
    source: {
      get bunnyDb() {
        return bunnyStore.unavailable === undefined ? bunnyStore.db : undefined;
      },
      db: input.db,
      config: input.config,
      maxFileBytes: positiveInt(env.BUNNY_STEP_SNAPSHOT_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES),
      maxTotalBytes: positiveInt(env.BUNNY_STEP_SNAPSHOT_MAX_TOTAL_BYTES, DEFAULT_MAX_TOTAL_BYTES),
    },
    nowMs: input.nowMs,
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

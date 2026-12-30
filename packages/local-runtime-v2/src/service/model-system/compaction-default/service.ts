import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';
import {
  incrementMetric,
  type CompactionDefaultModelApplyResult,
} from '@mavis/shared/local-runtime-logging/metric-registry';

import { createCommonConfigStore, type CommonConfigStore } from '../common-config-store.js';
import {
  COMPACTION_DEFAULT_MODEL_CONFIG_KEY,
  parseCompactionDefaultModel,
  type CompactionDefaultModelChoice,
  type CompactionDefaultModelConfigState,
  type CompactionDefaultModelConfigValue,
} from './config.js';
import type {
  CompactionDefaultModelAppliedPatch,
  CompactionDefaultModelCohortPort,
  CompactionDefaultModelLogSink,
  CompactionDefaultModelMetrics,
  CompactionDefaultModelStoreFactory,
} from './ports.js';

export interface CompactionDefaultModelService {
  /** Decides this device's cohort once; only a fresh install starts polling Apollo. */
  start(): void;
  /** The user saved a compaction model (or Auto) themselves: their choice is final. */
  notifyUserConfigured(): void;
  /** Runs the settings row's own write in the queue Apollo's first write runs in. */
  runUserWrite<T>(operation: () => Promise<T>): Promise<T>;
  /** Stops polling, then waits for the writes already queued to finish settling. */
  close(): Promise<void>;
}

export interface CompactionDefaultModelServiceOptions {
  readonly runtimeOwnerKind?: string;
  readonly appVersion?: string;
  readonly nowMs?: () => number;
  readonly cohortStore: CompactionDefaultModelCohortPort;
  readonly readCurrentCompactionModel: () => string | undefined;
  readonly writeCompactionModel: (choice: CompactionDefaultModelChoice) => Promise<void>;
  readonly createStore?: CompactionDefaultModelStoreFactory;
  readonly logger?: CompactionDefaultModelLogSink;
  readonly metrics?: CompactionDefaultModelMetrics;
}

const APPLIED_MESSAGE = 'Compaction default model first write settled';
const DECIDE_FAILED_MESSAGE = 'Compaction default model cohort could not be decided';
const APPLY_FAILED_MESSAGE = 'Compaction default model first write failed; it will be retried';
const INVALID_MESSAGE = 'Compaction default model config is unusable; it will be retried';

/**
 * Writes the Apollo-configured compaction model into `config.yaml` exactly once, and only on a
 * device that had never been used. Desktop is the only host that fetches Apollo and can act on
 * the answer, so every other owner leaves the device undecided rather than spending its single
 * first write on a run that could not carry it out.
 */
export function createCompactionDefaultModelService(
  options: CompactionDefaultModelServiceOptions,
): CompactionDefaultModelService {
  const log = options.logger ?? runtimeLogger;
  const nowMs = options.nowMs ?? Date.now;
  const appVersion = options.appVersion ?? '';
  const createStore = options.createStore ?? createCommonConfigStore;
  let store: CommonConfigStore | undefined;
  let closed = false;
  let applying: Promise<void> | undefined;
  const queue = createWriteQueue();

  const closeStore = (): void => {
    store?.close();
    store = undefined;
  };
  const warn = (event: string, reason: string, message: string): void => {
    log.warn({ event, reason }, message);
  };
  const fallback = () => ({ nowMs: nowMs(), appVersion });

  /** Ends this device's single chance; false keeps the store open so the next refresh retries. */
  const settle = (
    patch: CompactionDefaultModelAppliedPatch,
    result: CompactionDefaultModelApplyResult,
    fields: Readonly<Record<string, unknown>> = {},
  ): boolean => {
    try {
      options.cohortStore.markApplied(patch, fallback());
    } catch (error) {
      warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
      return false;
    }
    log.info({ event: 'compaction_default_model_applied', result, ...fields }, APPLIED_MESSAGE);
    // Observation must not change what the first write did: incrementMetric is a no-op without a
    // sink and contains a throwing one.
    incrementMetric(options.metrics, 'compaction_default_model_apply_total', 1, { result });
    return true;
  };

  const settleUserSave = (): void =>
    settleUserSaveFor({
      cohortStore: options.cohortStore,
      fallback,
      closeStore,
      warn,
      settleFirst: (patch) => settle(patch, 'skipped_user_configured'),
    });

  const runUserWrite = <T>(operation: () => Promise<T>): Promise<T> =>
    queue.enqueue(async () => {
      const result = await operation();
      settleUserSave();
      return result;
    });

  const decideCohort = (): 'decided' | 'existing' | 'new' | 'failed' => {
    let stored: unknown;
    let used: boolean;
    try {
      stored = options.cohortStore.read();
      if (isDecided(stored)) return 'decided';
      // An earlier launch already recorded this device as new: a Session created while Apollo was
      // unreachable must not spend its single write. A model the user saved meanwhile is settled
      // by `runApply` as `skipped_user_configured`.
      if (isPendingNew(stored)) return 'new';
      used =
        options.cohortStore.hasSessions() || options.readCurrentCompactionModel() !== undefined;
      const decidedAt = nowMs();
      if (used) {
        options.cohortStore.writeIfAbsent({
          cohort: 'existing',
          decidedAt,
          appVersion,
          applied: true,
          appliedResult: 'existing',
        });
      } else {
        options.cohortStore.writeIfAbsent({ cohort: 'new', decidedAt, appVersion });
      }
    } catch (error) {
      warn('compaction_default_model_decide_failed', failureReason(error), DECIDE_FAILED_MESSAGE);
      return 'failed';
    }
    return used ? 'existing' : 'new';
  };

  const start = (): void => {
    if (closed || options.runtimeOwnerKind !== 'electron') return;
    const decision = decideCohort();
    if (decision === 'existing') {
      log.info(
        { event: 'compaction_default_model_applied', result: 'skipped_existing' },
        APPLIED_MESSAGE,
      );
      incrementMetric(options.metrics, 'compaction_default_model_apply_total', 1, {
        result: 'skipped_existing',
      });
      return;
    }
    if (decision !== 'new') return;
    store = createStore({
      keys: [COMPACTION_DEFAULT_MODEL_CONFIG_KEY],
      onRefresh: (values) => void applyRefresh(values),
    });
    store.start();
  };

  /**
   * Reads what the first write depends on. `undefined` ends this attempt without spending the
   * device's single chance: an earlier launch already settled it (the store is closed), or a read
   * threw and the next refresh retries.
   */
  const readBeforeApply = (): { readonly current: string | undefined } | undefined => {
    try {
      if (isDecided(options.cohortStore.read())) {
        closeStore();
        return undefined;
      }
      return { current: options.readCurrentCompactionModel() };
    } catch (error) {
      warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
      return undefined;
    }
  };

  /** The enabled answer: write the model, then end this device's single chance. */
  const applyEnabled = async (
    parsed: Extract<CompactionDefaultModelConfigState, { kind: 'enabled' }>,
  ): Promise<void> => {
    try {
      await options.writeCompactionModel(parsed.choice);
    } catch (error) {
      warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
      return;
    }
    const written = settle(
      {
        appliedResult: 'written',
        ...(parsed.version ? { appliedVersion: parsed.version } : {}),
        appliedModel: parsed.choice.model,
      },
      'written',
      { version: parsed.version, model: parsed.choice.model, effort: parsed.effortLabel },
    );
    if (written) closeStore();
  };

  const runApplyOnce = async (values: Readonly<Record<string, unknown>>): Promise<void> => {
    try {
      await runApply(values);
    } finally {
      applying = undefined;
    }
  };

  const applyRefresh = (values: Readonly<Record<string, unknown>>): Promise<void> => {
    if (applying !== undefined) return applying;
    applying = queue.enqueue(() => runApplyOnce(values));
    return applying;
  };

  const runApply = async (values: Readonly<Record<string, unknown>>): Promise<void> => {
    if (closed) {
      closeStore();
      return;
    }
    const before = readBeforeApply();
    if (before === undefined) return;
    // The user picked a model (or Auto) before Apollo answered: their choice wins for good.
    if (before.current !== undefined) {
      if (settle({ appliedResult: 'user_configured' }, 'skipped_user_configured')) closeStore();
      return;
    }
    const parsed = parseCompactionDefaultModel(configValue(values));
    if (parsed.kind === 'invalid') {
      log.warn(
        { event: 'compaction_default_model_invalid', reason: parsed.reason },
        INVALID_MESSAGE,
      );
      return;
    }
    if (parsed.kind !== 'enabled') {
      if (settleSkipped(parsed.kind, parsed.kind === 'disabled' ? parsed.version : '')) {
        closeStore();
      }
      return;
    }
    await applyEnabled(parsed);
  };

  const settleSkipped = (kind: 'absent' | 'disabled', version: string): boolean =>
    settle(
      {
        appliedResult: kind,
        ...(kind === 'disabled' && version ? { appliedVersion: version } : {}),
      },
      kind === 'absent' ? 'skipped_absent' : 'skipped_disabled',
      { version },
    );

  return {
    start,
    notifyUserConfigured: () => {
      settleUserSave();
    },
    runUserWrite,
    close: async (): Promise<void> => {
      closed = true;
      closeStore();
      // A write already in flight still has to reach its SQLite settlement before the runtime
      // closes the database; the queue resolves once every queued write did.
      await queue.drain();
    },
  };
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One serial chain for every write that touches `config.yaml` and the cohort record, so
 * Apollo's first write and the settings row's own save can never interleave. The chain only
 * ever resolves: a failed write rejects its own caller and still lets the next one run.
 */
function createWriteQueue() {
  let tail: Promise<void> = Promise.resolve();
  const enqueue = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release: () => void = () => undefined;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
  return { enqueue, drain: (): Promise<void> => tail };
}

interface UserSaveSettlement {
  readonly cohortStore: CompactionDefaultModelCohortPort;
  readonly fallback: () => { readonly nowMs: number; readonly appVersion: string };
  readonly closeStore: () => void;
  readonly warn: (event: string, reason: string, message: string) => void;
  readonly settleFirst: (patch: CompactionDefaultModelAppliedPatch) => boolean;
}

/**
 * A saved choice — Auto included — ends Apollo's chance for good. A device that already
 * settled is only marked: its first settlement is never logged or counted a second time.
 */
function settleUserSaveFor(input: UserSaveSettlement): void {
  input.closeStore();
  const markOverridden = (): void => {
    try {
      input.cohortStore.markUserOverridden(input.fallback());
    } catch (error) {
      input.warn(
        'compaction_default_model_apply_failed',
        failureReason(error),
        APPLY_FAILED_MESSAGE,
      );
    }
  };
  let stored: unknown;
  try {
    stored = input.cohortStore.read();
  } catch (error) {
    input.warn('compaction_default_model_apply_failed', failureReason(error), APPLY_FAILED_MESSAGE);
    // A record that cannot be read is no proof the first write settled; persisting the user's
    // choice without a metric keeps the settlement idempotent either way.
    markOverridden();
    return;
  }
  if (isDecided(stored)) {
    markOverridden();
    return;
  }
  input.settleFirst({ appliedResult: 'user_configured', userOverridden: true });
}

function configValue(values: Readonly<Record<string, unknown>>): CompactionDefaultModelConfigValue {
  return Object.hasOwn(values, COMPACTION_DEFAULT_MODEL_CONFIG_KEY)
    ? { state: 'present', value: values[COMPACTION_DEFAULT_MODEL_CONFIG_KEY] }
    : { state: 'absent' };
}

/**
 * A `new` device that never got to write keeps its one chance across restarts; re-reading
 * `hasSessions()` would demote it to `existing` and lose the write for good.
 */
function isPendingNew(record: unknown): boolean {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return false;
  const stored = record as Readonly<Record<string, unknown>>;
  return stored.cohort === 'new' && stored.applied !== true;
}

/** A device whose cohort is `existing`, or whose single write already happened, is closed. */
function isDecided(record: unknown): boolean {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return false;
  const stored = record as Readonly<Record<string, unknown>>;
  return stored.applied === true || stored.cohort === 'existing';
}

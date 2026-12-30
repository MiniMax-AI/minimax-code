import type { AppDb } from '../../../../infra/db/client.js';
import {
  insertPreferenceValueIfAbsent,
  readPreferenceValue,
  upsertPreferenceValue,
} from '../../../../infra/db/preference-values.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';

export const COMPACTION_DEFAULT_MODEL_COHORT_KEY = 'compaction-default-model-cohort';

/** Why the one-shot first write ended the way it did. */
export type CompactionDefaultModelAppliedResult =
  | 'existing'
  | 'user_configured'
  | 'absent'
  | 'disabled'
  | 'written';

/**
 * The one record that decides whether Apollo may still write a dedicated compaction model on
 * this device. It is written once and only ever gains `applied`, so a device that was decided
 * can never be pulled back to undecided by a second process.
 */
export interface CompactionDefaultModelCohortRecord {
  readonly cohort: 'new' | 'existing';
  readonly decidedAt: number;
  readonly appVersion: string;
  readonly applied?: true;
  readonly appliedResult?: CompactionDefaultModelAppliedResult;
  readonly appliedVersion?: string;
  readonly appliedModel?: string;
  /** The user saved a compaction model themselves after this device was already settled. */
  readonly userOverridden?: true;
}

export interface CompactionDefaultModelAppliedPatch {
  readonly appliedResult: CompactionDefaultModelAppliedResult;
  readonly appliedVersion?: string;
  readonly appliedModel?: string;
  readonly userOverridden?: true;
}

export function createCompactionDefaultModelCohortStore(db: AppDb) {
  /**
   * Closes the device's one chance to be written. A record that already exists keeps its own
   * cohort, decision time and app version; a device with none (a non-Desktop host, or a user
   * who saved a compaction model before the first decision ran) becomes `existing`.
   */
  const markApplied = (
    patch: CompactionDefaultModelAppliedPatch,
    fallback?: { readonly nowMs: number; readonly appVersion: string },
  ): void => {
    const stored = readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY);
    const decided = decidedRecord(stored, fallback);
    upsertPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY, {
      ...decided,
      applied: true,
      ...patch,
    });
  };
  return {
    read: (): unknown => readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY),
    writeIfAbsent: (record: CompactionDefaultModelCohortRecord): void =>
      insertPreferenceValueIfAbsent(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY, record),
    markApplied,
    /**
     * The user saved a compaction model themselves. A settled device keeps every field of the
     * first write — appliedResult, appliedVersion and appliedModel included — and only gains
     * userOverridden, so what Apollo wrote stays auditable after a later save.
     */
    markUserOverridden: (fallback?: {
      readonly nowMs: number;
      readonly appVersion: string;
    }): void => {
      const stored = readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY);
      if (isSettledRecord(stored)) {
        if (stored.userOverridden === true) return;
        upsertPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY, {
          ...stored,
          applied: true,
          userOverridden: true,
        });
        return;
      }
      markApplied({ appliedResult: 'user_configured', userOverridden: true }, fallback);
    },
    /** Any row counts: archived and deleted Sessions still prove the device was used. */
    hasSessions: (): boolean =>
      db.select({ id: sessions.sessionId }).from(sessions).limit(1).get() !== undefined,
  };
}

/**
 * The model Apollo's one-shot first write put in `config.yaml`, or nothing once the user chose a
 * compaction model themselves. Only that first write may step aside for a missing official
 * credential, so a device whose settings row saved a model reads as "not Apollo's own write";
 * an unreadable store reads the same way.
 */
export function readApolloWrittenCompactionModel(db: AppDb): string | undefined {
  try {
    const stored: unknown = readPreferenceValue(db, COMPACTION_DEFAULT_MODEL_COHORT_KEY);
    if (typeof stored !== 'object' || stored === null) return undefined;
    const record = stored as {
      readonly appliedResult?: unknown;
      readonly appliedModel?: unknown;
      readonly userOverridden?: unknown;
    };
    // The user saved a model themselves: from here on it is not Apollo's own write, whatever
    // the first write ended as.
    if (record.userOverridden === true) return undefined;
    if (record.appliedResult !== 'written') return undefined;
    const model = record.appliedModel;
    return typeof model === 'string' && model.trim() !== '' ? model.trim() : undefined;
  } catch {
    return undefined;
  }
}

function decidedRecord(
  stored: unknown,
  fallback: { readonly nowMs: number; readonly appVersion: string } | undefined,
): Pick<CompactionDefaultModelCohortRecord, 'cohort' | 'decidedAt' | 'appVersion'> {
  const decidedAt = fallback?.nowMs ?? Date.now();
  const appVersion = fallback?.appVersion ?? '';
  if (!isRecord(stored)) return { cohort: 'existing', decidedAt, appVersion };
  return {
    cohort: stored.cohort === 'new' ? 'new' : 'existing',
    decidedAt: typeof stored.decidedAt === 'number' ? stored.decidedAt : decidedAt,
    appVersion: typeof stored.appVersion === 'string' ? stored.appVersion : appVersion,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A device whose cohort is existing, or whose single write already happened, is settled. */
function isSettledRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!isRecord(value)) return false;
  return value.applied === true || value.cohort === 'existing';
}

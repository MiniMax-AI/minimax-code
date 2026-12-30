import type { CommonConfigStore } from '../common-config-store.js';

/** Why the device's single first write ended the way it did. */
export type CompactionDefaultModelAppliedResult =
  | 'existing'
  | 'user_configured'
  | 'absent'
  | 'disabled'
  | 'written';

/** The device's cohort decision and whether its single first write already happened. */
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

/** The SQLite cohort store, narrowed to what the first-write service reads and writes. */
export interface CompactionDefaultModelCohortPort {
  read(): unknown;
  writeIfAbsent(record: CompactionDefaultModelCohortRecord): void;
  markApplied(
    patch: CompactionDefaultModelAppliedPatch,
    fallback?: { readonly nowMs: number; readonly appVersion: string },
  ): void;
  /**
   * Records that the user saved a compaction model themselves. A device that already settled
   * keeps every field of its first write and only gains userOverridden; an undecided device is
   * settled as user_configured.
   */
  markUserOverridden(fallback?: { readonly nowMs: number; readonly appVersion: string }): void;
  hasSessions(): boolean;
}

export interface CompactionDefaultModelLogSink {
  info(fields: Readonly<Record<string, unknown>>, message: string): void;
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export interface CompactionDefaultModelMetrics {
  counter(name: string, value?: number, labels?: Record<string, string>): void;
}

/** Builds the Apollo `common_config` reader this service polls until it applies once. */
export type CompactionDefaultModelStoreFactory = (input: {
  readonly keys: readonly string[];
  readonly onRefresh: (values: Readonly<Record<string, unknown>>) => void;
}) => CommonConfigStore;

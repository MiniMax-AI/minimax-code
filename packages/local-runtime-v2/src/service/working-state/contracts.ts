import type { BunnyDb, BunnyTx } from '../../infra/db/bunny-store.js';
import type { AppDb } from '../../infra/db/client.js';
import type { WriteReviewGate } from '../write-review/index.js';

/** Bunny's working-state ledger ("近期约定"), spec 13. */
export const WORKING_STATE_TOOL_NAME = 'working_state';
export const WORKING_STATE_KINDS = [
  'correction',
  'constraint',
  'open_question',
  'context_gap',
] as const;
export type WorkingStateKind = (typeof WORKING_STATE_KINDS)[number];
export const WORKING_STATE_STATUSES = ['active', 'superseded', 'done'] as const;
type WorkingStateStatus = (typeof WORKING_STATE_STATUSES)[number];
const WORKING_STATE_CLOSE_REASONS = ['done', 'answered', 'withdrawn', 'expired'] as const;
export type WorkingStateCloseReason = (typeof WORKING_STATE_CLOSE_REASONS)[number];
/** Who wrote an entry: the front conversation, the compactor, or the user in "近期约定". */
export type WorkingStateAuthor = 'front' | 'compactor' | 'user';
/** Who made a change; `system` closes expired entries. */
type WorkingStateActor = WorkingStateAuthor | 'system';

/** One recorded ledger change; `operationId` makes a replayed compactor write a no-op. */
export interface LedgerChange {
  readonly action: 'add' | 'supersede' | 'close' | 'expire' | 'confirm';
  readonly actor: WorkingStateActor;
  readonly nowMs: number;
  readonly operationId?: string;
}

/** Closed entries stay in the injected ledger, marked closed, for this long (13.3). */
export const CLOSED_ENTRY_INJECTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * An active open question or context gap nobody has touched for this long is left out of
 * what Bunny is given and only counted (13.3); `working_state list` and the settings page
 * still show it, and the compactor still sees it.
 */
export const STALE_OPEN_ENTRY_MS = 7 * 24 * 60 * 60 * 1000;

/** The handoff header that opens the current segment: a full block does not repeat it (9.4). */
export interface WorkingStateHandoff {
  readonly text: string;
  readonly atMs: number;
}
/** The global + item constraint and correction excerpt appended to a task's execution reminder. */
export const GLOBAL_CONSTRAINT_EXCERPT_TOKENS = 1_800;
/**
 * The minimum ledger budget of a state block without a delivery baseline (dogfood fixes spec 8.4).
 */
export const FULL_BLOCK_LEDGER_TOKENS = 2_500;

/** The display message an entry came from. */
export interface WorkingStateSource {
  readonly sessionId?: string;
  readonly messageId: string;
  readonly atMs: number;
}

export interface WorkingStateEntry {
  readonly id: string;
  readonly kind: WorkingStateKind;
  /** `global`, or `space:<id>`. */
  readonly scope: string;
  readonly text: string;
  /** `correction` only: the rejected earlier way of doing it. */
  readonly replaces?: string;
  readonly expiresAtMs?: number;
  /** The entry this one replaced. */
  readonly supersedes?: string;
  readonly status: WorkingStateStatus;
  readonly closeReason?: WorkingStateCloseReason;
  /** Why it was closed, in words: the user's answer, or why a rule no longer applies. */
  readonly closeNote?: string;
  readonly source?: WorkingStateSource;
  readonly author: WorkingStateAuthor;
  /** Written by the compactor and not yet confirmed by the user. */
  readonly inferred: boolean;
  readonly updatedBy: WorkingStateActor;
  /** When a handoff header first carried the entry. */
  readonly handoffAtMs?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly closedAtMs?: number;
}

export interface WorkingStateAddInput {
  readonly kind: string;
  readonly text: string;
  readonly scope?: string;
  readonly replaces?: string;
  readonly expiresAtMs?: number;
  readonly source?: WorkingStateSource;
}

/** Replaces an active entry with a new one of the same kind (preserving or migrating `scope`). */
export interface WorkingStateUpdateInput {
  readonly id: string;
  readonly text: string;
  /** Omitted keeps the active entry's `scope`; `'global'` or `'space:<id>'` moves the replacement. */
  readonly scope?: string;
  /** `null` clears it; omission keeps the old value. */
  readonly replaces?: string | null;
  readonly expiresAtMs?: number | null;
  readonly source?: WorkingStateSource;
}

export interface WorkingStateListFilter {
  readonly kind?: string;
  readonly scope?: string;
  readonly status?: string;
}

/** One ledger change the compactor proposes; every one cites a display message (12.3). */
export type WorkingStateDeltaOperation =
  | {
      readonly op: 'add';
      readonly kind: string;
      readonly text: string;
      readonly scope?: string;
      readonly replaces?: string;
      readonly expiresAtMs?: number;
      /** An active entry the new one replaces. */
      readonly supersedes?: string;
      readonly sourceMessageId: string;
    }
  | {
      readonly op: 'close';
      readonly entryId: string;
      readonly reason: string;
      /** The answer, or what finished the entry. */
      readonly note?: string;
      readonly sourceMessageId: string;
    };

export interface WorkingStateDeltaInput {
  /** Identifies one compaction result; with the operation index it forms the operation ID. */
  readonly batchId: string;
  /** The main conversation the covered messages belong to. */
  readonly sessionId: string;
  /** Display message IDs inside the compaction's covered range. */
  readonly coveredMessageIds: Iterable<string>;
  /** The ledger revision read when the compaction started. */
  readonly baseRevision: number;
  readonly operations: readonly WorkingStateDeltaOperation[];
}

/** The drop reason of an operation whose stored text a pre-write content review refused. */
export const WORKING_STATE_REVIEW_DROP = 'content-review';

export type WorkingStateDeltaDropReason =
  | 'invalid'
  | 'source-out-of-range'
  | 'duplicate'
  | 'target-not-active'
  | typeof WORKING_STATE_REVIEW_DROP;

export interface WorkingStateDeltaResult {
  readonly revision: number;
  readonly revisionChanged: boolean;
  /** Ledger entries written by this call. */
  readonly written: number;
  /** Operations a previous call with the same batch already applied. */
  readonly replayed: number;
  readonly dropped: number;
  readonly drops: readonly {
    readonly index: number;
    readonly reason: WorkingStateDeltaDropReason;
  }[];
  readonly entryIds: readonly string[];
}

/** Rendered ledger section of a handoff header (12.9, 13.4). */
export interface WorkingStateHeaderSection {
  readonly text: string;
  readonly entryIds: readonly string[];
  readonly truncated: number;
  readonly tokens: number;
}

/** An entry a late review refusal hid; `carried` when a handoff header showed it before. */
export interface WithdrawnWorkingStateEntry {
  readonly id: string;
  readonly carried: boolean;
}

/** Delta-block ledger lines and the delivery keys to record once they are in history. */
export interface WorkingStateDeltaLines {
  readonly lines: readonly string[];
  /** entry ID → delivery key, for every entry the caller should now count as delivered. */
  readonly delivered: ReadonlyMap<string, string>;
}

/** The Bunny store or one of its transactions: the ledger lives in `bunny/data/bunny.sqlite`. */
export type WorkingStateDb = BunnyDb | BunnyTx;

export interface WorkingStateOptions {
  readonly onChanged?: (entryId: string, action: LedgerChange['action']) => void;
  /** The Bunny store the ledger lives in. */
  readonly db: BunnyDb;
  /** The shared database: compactor deltas check the source messages they cite there. */
  readonly messages: AppDb;
  readonly nowMs?: () => number;
  /** Arms a one-shot timer; returns its cancel. Defaults to an unref'd setTimeout. */
  readonly setTimer?: (delayMs: number, run: () => void) => () => void;
  readonly newId?: () => string;
  readonly warn?: (error: unknown) => void;
  /**
   * Pre-write content review. A stored entry is replayed into every later turn's prompt, so a
   * verdict that only arrives at injection time leaves nobody able to rewrite it; the review
   * has to happen while the caller is still alive to reword. Absent means no review.
   */
  readonly writeReview?: WriteReviewGate;
}

export class WorkingStateError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkingStateError';
  }
}

import type { CanonicalHistoryRecord } from './canonical-record.js';
import type {
  HistoryArchive,
  HistoryArchiveEntry,
  HistoryLineageCodec,
  ScannedHistoryArchive,
} from './history-lineage.js';
import type { TurnTailRules } from './turn-tail-mutation.js';

/** The active history of a Session and its opaque compare-and-swap token. */
export interface CanonicalHistoryHead {
  /** Host CAS token; only equality is meaningful to the rules. */
  readonly revision: string;
  readonly records: readonly CanonicalHistoryRecord[];
}

export interface CanonicalHistoryAppend {
  readonly expectedRevision: string;
  readonly records: readonly CanonicalHistoryRecord[];
}

/**
 * One publication: archives first, then the active switch. Archives are
 * immutable; the Host chooses their keys, any catalog and the write order.
 */
export interface CanonicalHistorySinkCommit {
  readonly expectedRevision: string;
  readonly active: readonly CanonicalHistoryRecord[];
  /**
   * Archives the new active history reaches, oldest first, each linked to the
   * history that replaced it. An identical stored archive is a no-op. Empty when
   * the codec keeps the replacement at its generation or streams via `archiveStream`.
   */
  readonly archives: readonly HistoryArchive[];
  /**
   * Optional lazy archive producer for multi-generation Fork publications so at
   * most one archive is held in memory while copying into the target Session.
   */
  readonly archiveStream?: () => AsyncIterable<HistoryArchive>;
  /** An archive the new active history does not reach (a replacement backup). */
  readonly detached?: HistoryArchive;
}

/**
 * An ancestor archive in a staged Rewind. Indexed Rewind stages omit `records`
 * because ancestor archives are already stored in the Session and never change.
 */
export type CanonicalHistoryRewindArchive = Omit<HistoryArchive, 'records'> & {
  readonly records?: readonly CanonicalHistoryRecord[];
};

/** A staged Rewind, kept by the Host until it is published again or replaced. */
export interface CanonicalHistoryRewindStage {
  readonly operationId: string;
  readonly sourceRevision: string;
  readonly sourceGeneration?: number;
  readonly generation: number;
  readonly active: readonly CanonicalHistoryRecord[];
  /** The chain the staged active history reaches, oldest first. */
  readonly archives: readonly CanonicalHistoryRewindArchive[];
  readonly operationData?: unknown;
}

/**
 * Durable storage behind the canonical history rules. Ordinary runs read only
 * the active history; archives are listed and read for compaction, Rewind,
 * Fork, Turn retraction and anchor lookups.
 */
export interface CanonicalHistorySink<TEntry extends HistoryArchiveEntry = HistoryArchiveEntry> {
  readonly codec: HistoryLineageCodec<TEntry>;
  /**
   * True when `commit` consumes `CanonicalHistorySinkCommit.archiveStream`.
   * Sinks that omit this flag receive materialized `archives` via `stageFork`.
   */
  readonly supportsArchiveStream?: boolean;
  /** The active history; an allocated Session without history reads empty. */
  readActive(sessionId: string): Promise<CanonicalHistoryHead>;
  /**
   * Every stored archive of the Session, reachable or not. An archive the sink
   * wrote lists as `codec.archiveEntry(archive)`.
   */
  listArchives(sessionId: string): Promise<readonly TEntry[]>;
  readArchive(sessionId: string, entry: TEntry): Promise<readonly CanonicalHistoryRecord[]>;
  /**
   * Optional streaming summary scan for lineage verification and message indexing,
   * avoiding materializing full snapshot record bodies when slicing is not needed.
   */
  scanArchive?(sessionId: string, entry: TEntry): Promise<ScannedHistoryArchive>;
  /**
   * Appends after `expectedRevision`; a moved head rejects with
   * `HistoryMutationError('revision-conflict')` and writes nothing.
   */
  append(sessionId: string, input: CanonicalHistoryAppend): Promise<void>;
  /**
   * Writes `detached`, `archives` and `archiveStream`, then switches the active
   * history if it is still at `expectedRevision`. A stored archive under the same
   * key with other records rejects before the switch. A moved head rejects with
   * `HistoryMutationError('revision-conflict')`; archives already written stay
   * unreachable until the Host removes them.
   */
  commit(sessionId: string, input: CanonicalHistorySinkCommit): Promise<void>;
  /**
   * Archives the active history no longer reaches after a Rewind or Fork
   * publication. Best effort: a failure is ignored. The entries may include an
   * archive a concurrent commit wrote but has not switched to yet, so a Host
   * without exclusive access to the Session must defer or skip removal. A Host
   * whose archive catalog is append-only omits this method, or removes only the
   * archive bodies and keeps their catalog entries.
   */
  deleteArchives?(sessionId: string, entries: readonly TEntry[]): Promise<void>;
  /** Stores the stage of `stage.operationId` atomically, replacing an earlier one. */
  saveRewindStage(sessionId: string, stage: CanonicalHistoryRewindStage): Promise<void>;
  /** The stored stage of `operationId`; a published stage stays as its receipt. */
  loadRewindStage(
    sessionId: string,
    operationId: string,
  ): Promise<CanonicalHistoryRewindStage | undefined>;
}

export interface SinkCanonicalHistoryOptions<TEntry extends HistoryArchiveEntry> {
  readonly sink: CanonicalHistorySink<TEntry>;
  readonly rules?: TurnTailRules;
}

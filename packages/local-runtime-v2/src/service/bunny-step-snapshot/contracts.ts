/**
 * Bunny step snapshots: what Bunny's prompt-facing state looked like at each of its recent turns,
 * kept for the last N turns only, so a light fork can rerun Bunny from a past turn with the
 * memory, space briefs, ledger and task list it had then.
 *
 * On-disk layout (outside dataDir, next to the shadow runs):
 *   meta.json                  {schemaVersion, dataDir, createdAtMs}
 *   steps/<stepId>.json        one StepManifest per Bunny turn (stepId = zero-padded seq)
 *   blobs/<aa>/<sha256>.gz     gzip of a file or a JSON table dump, shared between steps
 *
 * Blobs are content-addressed and read-only (0444): a file or table that did not change between
 * turns costs nothing. Pruning drops the oldest manifests and every blob no kept manifest uses.
 */

export const STEP_SNAPSHOT_SCHEMA_VERSION = 1;

/**
 * `start`: read when the Bunny turn starts, before it writes anything — the state that turn
 * answered from, so a fork that re-answers this turn uses it. `end`: read when the turn ends.
 */
export type StepPhase = 'start' | 'end';

export interface SnapshotFile {
  /** Absent when the content was not stored (see `skipped`). */
  readonly sha?: string;
  readonly size: number;
  /** `over_budget`: the phase had already read its total byte budget (see maxTotalBytes). */
  readonly skipped?: 'too_large' | 'over_budget' | 'unreadable';
}

/**
 * A table dump, in rowid order, cut into chunks of TABLE_CHUNK_ROWS rows: a turn that changes one
 * row stores one new chunk, not the whole table again.
 */
export interface SnapshotTable {
  readonly rows: number;
  /** One blob per chunk; each is a JSON array of rows. */
  readonly chunks: readonly string[];
}

export const TABLE_CHUNK_ROWS = 64;

/**
 * The model the session had selected and the UI language the runtime ran with, at this boundary:
 * a fork that re-answers the turn replays them instead of whatever the host has selected now.
 * The model fields are the session's stored selection; `id: null` means the Agent default.
 */
export interface TurnSettings {
  readonly model?: {
    readonly id: string | null;
    readonly variant?: string | null;
    readonly thinking?: unknown;
    readonly contextWindow?: number | null;
    readonly maxOutputTokens?: number | null;
  };
  readonly locale: {
    readonly MAVIS_ELECTRON_LOCALE?: string;
    readonly NEXT_PUBLIC_LOCALE?: string;
    /** What the prompt shows as appLocale. */
    readonly resolved: string;
  };
}

export interface PhaseSnapshot {
  readonly atMs: number;
  readonly trigger: string;
  /** dataDir-relative POSIX paths. */
  readonly files: Readonly<Record<string, SnapshotFile>>;
  /** Full dumps (raw SQLite column names) of the Bunny tables that change in place. */
  readonly tables: Readonly<Record<string, SnapshotTable>>;
  /** Append-only tables: rows with seq <= this value existed at the snapshot. */
  readonly highWater: Readonly<Record<string, number>>;
  /** {preferences, config}: the main-store preferences and config leaves that steer Bunny. */
  readonly settings?: { readonly sha: string };
  /** Inline, not a blob: a few fields. Absent on snapshots taken before it was recorded. */
  readonly turn?: TurnSettings;
  /** Compressed bytes this phase added to the blob store. */
  readonly storedBytes: number;
  /** Wall time of the capture, read to write. */
  readonly captureMs: number;
}

export interface StepManifest {
  readonly schemaVersion: number;
  readonly stepId: string;
  readonly seq: number;
  readonly sessionId: string;
  readonly agentName: string;
  readonly turnId?: string;
  readonly turnSequence?: number;
  readonly start?: PhaseSnapshot;
  readonly end?: PhaseSnapshot;
}

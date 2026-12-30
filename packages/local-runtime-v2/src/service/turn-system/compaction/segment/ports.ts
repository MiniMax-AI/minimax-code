import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Tool } from '@earendil-works/pi-ai';
import type { PiTurnFailure } from '@mavis/agent-core/pi-turn-runner';
import type { SegmentForegroundBudget } from '@mavis/context-manager';

import type {
  SegmentLedgerEntryView,
  SegmentSpaceHighlightView,
  SegmentStatusSnapshotView,
  SegmentRecord,
  SegmentRecordFacts,
} from './algorithm/contracts.js';
import type {
  ResolvedLedgerOperation,
  ResolvedMediaDescription,
} from './algorithm/segment-rebuild.js';

/**
 * Narrow ports the Bunny compaction profile needs from other parts of the
 * runtime. Each one has a test double in `test/helpers/segment-compaction-ports.ts`.
 */

/** (a) Working-state ledger (spec 13, 11.7). */
export interface SegmentLedgerPort {
  /** Opaque revision; any ledger write changes it. */
  readRevision(sessionId: string): Promise<string>;
  /** Active entries plus entries closed within the injection window. */
  listEntries(sessionId: string): Promise<readonly SegmentLedgerEntryView[]>;
  /** Entries a compaction already wrote that no committed header carries yet. */
  listWrittenNotInHeader(sessionId: string): Promise<readonly SegmentLedgerEntryView[]>;
  /**
   * Validates and applies a compactor delta in one transaction. Every
   * operation carries an operation ID (`<batch>:<n>`) recorded in the change
   * events, so replaying a batch is a no-op. When the revision moved since
   * `expectedRevision`, each operation is re-validated against the latest
   * ledger: additions dedupe on (kind, source message ID) including closed
   * entries, close and supersede targets must still be active.
   */
  applyCompactorDelta(input: {
    readonly sessionId: string;
    readonly batchId: string;
    readonly expectedRevision: string;
    /** Display message IDs of the covered range; every source must be one of them. */
    readonly coveredMessageIds: readonly string[];
    readonly operations: readonly (ResolvedLedgerOperation & { readonly operationId: string })[];
  }): Promise<SegmentLedgerApplyResult>;
  /**
   * These entries are now carried by a committed header; they leave the written-not-in-header
   * list. Called on every commit, with no entries too: the header replaces the previous one.
   */
  markInHeader(sessionId: string, entryIds: readonly string[]): Promise<void>;
  /**
   * The ledger's own rendering of the header section within `budgetTokens`
   * (13.4). The header embeds the text as given, so the section order, the
   * entry text and the drop order live in the ledger alone; a ledger that
   * cannot render has to say so in the section it returns.
   */
  renderHeader(sessionId: string, budgetTokens: number): Promise<SegmentLedgerHeaderSection>;
}

export interface SegmentLedgerHeaderSection {
  readonly text: string;
  /** Entries the section lists; they are marked as carried once the header commits. */
  readonly entryIds: readonly string[];
  readonly truncated: number;
}

/** The skip reason a ledger gives an operation whose text a pre-write content review refused. */
export const LEDGER_REVIEW_REFUSED = 'content-review';

export interface SegmentLedgerApplyResult {
  readonly applied: readonly string[];
  readonly skipped: readonly { readonly operationId: string; readonly reason: string }[];
  /** The ledger changed after the compaction started (the revalidation path ran). */
  readonly revisionChanged: boolean;
}

/**
 * (b) Per-turn delta blocks (spec 9). Retained turns drop them at commit (9.1).
 * The delivery baseline needs no call from here: every segment commit is a
 * `compaction` history change, and the delivery's history observer clears the
 * baseline and the frozen prefix on it, so the next Turn sends the full state (9.4).
 */
export interface SegmentDeltaBlockPort {
  isDeltaBlock(message: AgentMessage): boolean;
}

/** (c) Materialized state view (spec 9.6). */
export interface SegmentStatusViewPort {
  readSnapshot(sessionId: string): Promise<SegmentStatusSnapshotView>;
}

/** (d) Space highlights from context.md (spec 12.9). */
export interface SegmentSpaceHighlightsPort {
  listSpaces(): Promise<readonly SegmentSpaceHighlightView[]>;
}

/** (e) Conversation search index (spec 15.2). */
export interface SegmentSearchIndexPort {
  writeMediaDescriptions(
    sessionId: string,
    items: readonly ResolvedMediaDescription[],
  ): Promise<void>;
}

/** Where committed media descriptions go, keyed by (session, message ID, asset ID). */
export interface SegmentMediaDescriptionStore {
  upsert(
    sessionId: string,
    items: readonly ResolvedMediaDescription[],
    compactionId: string,
  ): Promise<void>;
  /** Stored descriptions by asset ID; an emergency rebuild's media placeholders use them (4.2). */
  describedAssets?(sessionId: string): Promise<ReadonlyMap<string, string>>;
}

/** Active canonical records with their envelope identities. */
interface SegmentHistory {
  readSegment(sessionId: string): Promise<{
    readonly segmentId: string | null;
    readonly records: readonly SegmentRecord[];
  }>;
}

/** Display message IDs and attachment asset IDs of covered records. */
export interface SegmentRecordFactsSource {
  resolve(
    sessionId: string,
    records: readonly SegmentRecord[],
  ): Promise<Partial<SegmentRecordFacts>>;
}

export interface SegmentTraceSink {
  reportRuntimeEvent?(
    sessionId: string,
    event: {
      readonly eventType: string;
      readonly payload: unknown;
      readonly origin?: { readonly turnId: string };
    },
  ): unknown;
}

/** Remote switch `agent_config.bunny_context`, normalized by the Electron main process. */
export interface SegmentContextConfig {
  readonly backgroundCompaction?: boolean;
  /** `emergency_rebuild` (spec 13.1). */
  readonly emergencyRebuild?: boolean;
}

/** The failure classes an emergency rebuild handles (spec 2.4); trace and metric values. */
export type EmergencyFailureCategory =
  | 'context_overflow'
  | 'request_too_large'
  | 'image_limit'
  | 'safety'
  | 'bad_request'
  | 'server_error'
  | 'incomplete_stream'
  | 'empty_response'
  | 'unknown'
  | 'host_internal'
  | 'output_limit_exhausted'
  | 'history_corrupted'
  | 'builtin_config_corrupted'
  /** An optional part of the Turn could not be read and was left out (spec 7). */
  | 'optional_injection';

/** What the rebuild replaces (spec 4.4). */
export type EmergencyRebuildLevel = 'standard' | 'image' | 'tight' | 'safety';
/** A handling that makes no rebuild (a configuration rewrite) traces `none` (spec 12.1). */
export type EmergencyHandlingLevel = EmergencyRebuildLevel | 'none';

export interface EmergencyClassification {
  readonly category: EmergencyFailureCategory;
  readonly level: EmergencyRebuildLevel;
  /** Resend the failed request once before rebuilding (spec 2.4, 3.4). */
  readonly resendFirst: boolean;
  /** The protocol error code the Turn would report, when the failure has one. */
  readonly errorCode?: number;
  /** At most 200 characters of the failure's own words (spec 5.1). */
  readonly excerpt: string;
}

/**
 * Classifies a Turn that is about to fail (spec 2); undefined leaves the
 * failure to end the Turn as it does today.
 */
export type EmergencyFailureClassifier = (
  failure: PiTurnFailure,
) => EmergencyClassification | undefined;

/**
 * What outlives a restart of the emergency rebuild (spec 3.5, 9.1): the
 * segment the last emergency rebuild opened, whether a Turn of it has
 * succeeded since, and the session identifier model requests carry since.
 */
export interface EmergencyState {
  /** Absent when the rebuild could not open a segment record. */
  readonly segmentId?: string;
  /** A Turn of that segment completed, or waits for the user's answer. */
  readonly succeeded: boolean;
  /** Replaces the Session ID in model requests; absent before the first rebuild. */
  readonly providerSessionId?: string;
  /**
   * A rebuild about to commit over the segment `from` (null: none) with the
   * identifier it chose, written before its history (3.5, 9.1). `reset`: a
   * user's context reset, whose segment is under no limit (context reset spec 4.4).
   */
  readonly committing?: {
    readonly from: string | null;
    readonly providerSessionId: string;
    readonly reset?: true;
  };
}

/** The emergency rebuild's files in the Session's own directory (spec 10.2, 12.4). */
export interface EmergencyStore {
  readState(sessionId: string): Promise<EmergencyState | undefined>;
  writeState(sessionId: string, state: EmergencyState): Promise<void>;
  /** Appends one diagnostics record; IDs, enums, counts, durations and file names only. */
  appendRecord(sessionId: string, record: Readonly<Record<string, unknown>>): Promise<void>;
  /** File name of the newest history snapshot, the backup a commit just wrote. */
  latestBackup(sessionId: string): Promise<string | undefined>;
}

/** A file an emergency rebuild moved foreground content into. */
export interface EmergencySavedFile {
  readonly path: string;
  /** A copy cut into short lines, when a line of the file is too long for the read tool. */
  readonly readablePath?: string;
}

/**
 * Files an emergency rebuild moves content out of the foreground into (spec
 * 4.4, 4.5). The coordinator reads them, and so does a task it hands the path to. `key`
 * names the content (a message or tool call ID) and `kind` what it is.
 */
export interface EmergencyFiles {
  saveText(
    sessionId: string,
    item: { readonly key: string; readonly kind: string; readonly text: string },
  ): Promise<EmergencySavedFile>;
  saveMedia(
    sessionId: string,
    item: {
      readonly key: string;
      readonly kind: string;
      /** Base64 data. */
      readonly data: string;
      readonly mimeType: string;
    },
  ): Promise<EmergencySavedFile>;
}

/** What a repair of a history the Turn could not read did (spec 6.2, 6.3). */
export interface HistoryRepair {
  /** File name of the raw-bytes backup in the Session directory (spec 10.2). */
  readonly backupFile: string;
  /** The longest valid prefix was kept, the newest snapshot rolled back to, or the history starts empty. */
  readonly kind: 'prefix' | 'snapshot' | 'empty';
  /** Records of the corrupted file the repaired history does not keep. */
  readonly removedCount: number;
  /** Records the repaired history kept, or took from the snapshot. */
  readonly keptCount: number;
  /** Unanswered user messages found again in the conversation the user sees. */
  readonly recalledCount: number;
  readonly snapshotGeneration?: number;
  /** The read's error, without local paths. */
  readonly reason: string;
}

/**
 * Repairs a segment conversation's history after its Turn failed to read
 * it (spec 6.2). `intact`: the history reads, so the failure was something
 * else; `failed`: it was corrupt and could not be repaired, and is left as it
 * was (3.7). Throws only when the history could not be looked at.
 */
export interface HistoryRepairPort {
  repair(
    sessionId: string,
    input: { readonly turnId: string },
  ): Promise<
    | { readonly status: 'repaired'; readonly repair: HistoryRepair }
    | { readonly status: 'failed' | 'intact' }
  >;
}

/**
 * Rewrites the coordinator's corrupt built-in configuration from the bundled template
 * after a Turn's preparation failed to read it (spec 8). `not_applicable`:
 * the failure is something else; `failed`: the file is corrupt and stays as
 * it was (3.7).
 */
export interface CoordinatorConfigRepairPort {
  repair(
    error: unknown,
  ): Promise<
    | { readonly status: 'repaired'; readonly backupFile: string }
    | { readonly status: 'failed' | 'not_applicable' }
  >;
}

/** A user message the coordinator's last visible words were not followed by (context reset spec 4.2). */
export interface ContextResetUnrepliedMessage {
  /** The display message ID. */
  readonly messageId: string;
  /** The user's own words. */
  readonly text: string;
}

/**
 * What a user's context reset of a Bunny main conversation writes besides
 * the segment parts the coordinator already has (context reset spec 4 to 7).
 */
export interface SegmentContextResetPort {
  /**
   * Backs the whole history file up by its raw bytes, then replaces the active
   * history with `header` alone in one atomic write that keeps the lineage
   * (5.1, 5.5, 5.6). A history that cannot be parsed is reset as well; a
   * failed write throws and leaves the history as it was.
   */
  resetHistory(
    sessionId: string,
    input: { readonly resetId: string; readonly turnId: string; readonly header: AgentMessage },
  ): Promise<{ readonly backupFile: string; readonly messagesBefore: number }>;
  /** Puts the backed-up bytes back after a later step of the reset failed (5.4). */
  restoreHistory(sessionId: string, backupFile: string): Promise<void>;
  /**
   * The user's typed messages, interjections and questionnaire answers after
   * the coordinator's last visible words, by the conversation the user sees,
   * oldest first (4.2); throws when they cannot be read.
   */
  unrepliedMessages(sessionId: string): Promise<readonly ContextResetUnrepliedMessage[]>;
  /** The separator the conversation shows where the reset happened (6.1, 6.2). */
  writeSeparator(
    sessionId: string,
    input: { readonly turnId: string; readonly timestampMs: number },
  ): Promise<void>;
  /** Appends one diagnostics record; IDs, enums, counts, durations and file names only (7.4). */
  appendRecord(sessionId: string, record: Readonly<Record<string, unknown>>): Promise<void>;
  /** The delivery baseline restarts and the frozen prefix is refreshed (4.4). */
  segmentReset?(sessionId: string): void;
}

/** Product metrics; labels are enums only (spec 12.3). */
export interface SegmentMetricsSink {
  counter(name: string, value: number, labels?: Record<string, string>): void;
}

export interface SegmentCompactionPorts {
  readonly history: SegmentHistory;
  readonly ledger: SegmentLedgerPort;
  readonly deltaBlocks: SegmentDeltaBlockPort;
  readonly status: SegmentStatusViewPort;
  readonly spaces: SegmentSpaceHighlightsPort;
  readonly searchIndex?: SegmentSearchIndexPort;
  readonly mediaDescriptions?: SegmentMediaDescriptionStore;
  readonly recordFacts?: SegmentRecordFactsSource;
  readonly trace?: SegmentTraceSink;
  readonly getConfig?: () => SegmentContextConfig | undefined;
  /** Absent: emergency rebuilds keep their limits in memory only. */
  readonly emergency?: EmergencyStore;
  /** Absent: a rebuild that has to move content into a file cannot be made. */
  readonly emergencyFiles?: EmergencyFiles;
  /** Absent: no failure is recovered by an emergency rebuild. */
  readonly classifyFailure?: EmergencyFailureClassifier;
  /**
   * 准备失败后不试任何修复的判定。账号封控落在这里：重做准备只会再撞一次。
   * Absent: every preparation failure goes through the repairs as before.
   */
  readonly isUnrepairablePreparationFailure?: (error: unknown) => boolean;
  /** Absent: a history the Turn cannot read fails it, as it does today. */
  readonly historyRepair?: HistoryRepairPort;
  readonly configRepair?: CoordinatorConfigRepairPort;
  /** Absent: the user's context reset is not offered and requests compact as before. */
  readonly contextReset?: SegmentContextResetPort;
  readonly metrics?: SegmentMetricsSink;
  readonly nowMs?: () => number;
  readonly formatTime?: (ms: number) => string;
}

/**
 * E, S, B and G for one model (spec 7.2). Production passes the shared
 * formula the Desktop settings hint also uses (`@mavis/shared/segment-context-budget`).
 */
export type SegmentForegroundBudgetResolver = (input: {
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
  /** Measured system prompt and tool definitions; the reference value when unknown. */
  readonly systemTokens?: number;
}) => SegmentForegroundBudget;

/** System prompt and tools of the last main request actually sent (11.2). */
export interface SegmentMainRequestSnapshot {
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly capturedAtMs: number;
}

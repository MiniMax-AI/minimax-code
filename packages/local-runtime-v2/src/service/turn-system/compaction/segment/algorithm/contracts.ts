import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SegmentRebuildShares } from '@mavis/context-manager';

/** One active canonical record, as the history lane reads it. */
export interface SegmentRecord {
  readonly messageId: string;
  readonly turnId: string;
  readonly message: AgentMessage;
}

/**
 * How a user-role record counts for the rebuild. `typed` and `questionnaire`
 * are the user's own words (12.4); a `report` is reduced to its task ID and
 * card conclusion (12.8); `system` covers cron, system and wake-only messages.
 */
export type SegmentUserKind = 'typed' | 'questionnaire' | 'report' | 'system';

/** One attachment of a covered user message. */
export interface SegmentAsset {
  readonly assetId: string;
  readonly name: string;
  readonly kind: 'image' | 'video' | 'text' | 'file';
}

/**
 * Host facts about records that the pure rebuild cannot derive on its own.
 * Every field has a default in `defaultSegmentRecordFacts`; the Host overrides
 * them with display-row and asset-table lookups.
 */
export interface SegmentRecordFacts {
  readonly displayMessageId: (record: SegmentRecord) => string;
  /** The hidden per-turn delta block (spec 9.1). */
  readonly isDeltaBlock: (message: AgentMessage) => boolean;
  readonly classifyUser: (record: SegmentRecord) => SegmentUserKind;
  readonly assetsOf: (record: SegmentRecord) => readonly SegmentAsset[];
  /**
   * Each task ID of a report record with its card conclusion, when the record
   * is one; `conclusions` holds the card conclusions by task ID (12.8).
   */
  readonly reduceReport: (
    record: SegmentRecord,
    conclusions: ReadonlyMap<string, string>,
  ) => string | undefined;
}

export type SegmentLedgerKind = 'correction' | 'constraint' | 'open_question' | 'context_gap';
export type SegmentLedgerCloseReason = 'done' | 'answered' | 'withdrawn';

/** One parsed `<ledger_delta>` line; `source` is a message index number. */
export type ParsedLedgerOperation =
  | {
      readonly op: 'add';
      readonly kind: SegmentLedgerKind;
      readonly scope: string;
      readonly text: string;
      readonly replaces?: string;
      readonly supersedes?: string;
      readonly source: number;
    }
  | {
      readonly op: 'update';
      readonly entryId: string;
      readonly text: string;
      readonly scope?: string;
      readonly source: number;
    }
  | {
      readonly op: 'close';
      readonly entryId: string;
      readonly reason: SegmentLedgerCloseReason;
      /** The user's answer, or what finished the entry. */
      readonly note?: string;
      readonly source?: number;
    };

export interface ParsedMediaDescription {
  readonly assetId: string;
  readonly source: number;
  readonly description: string;
  readonly seen: boolean;
}

export interface ParsedSegmentCheckpoint {
  /** The five summary sections in protocol order, trimmed. */
  readonly sections: readonly { readonly heading: string; readonly body: string }[];
  readonly ledger: readonly ParsedLedgerOperation[];
  readonly media: readonly ParsedMediaDescription[];
  /** Well-formed JSON object ledger lines dropped individually for invalid field values. */
  readonly droppedLedger?: number;
}

/** One numbered visible message of the covered range (12.3). */
export interface MessageIndexEntry {
  readonly number: number;
  readonly recordIndex: number;
  readonly displayMessageId: string;
  /** Who the line is from; the protocol renders the label the compactor reads. */
  readonly role: 'user' | 'coordinator' | 'report';
  readonly text: string;
  readonly timestamp?: number;
}

/** Ledger entry as the header and the compaction control see it. */
export interface SegmentLedgerEntryView {
  readonly id: string;
  readonly kind: SegmentLedgerKind;
  readonly scope: string;
  readonly text: string;
  readonly status: 'active' | 'superseded' | 'done';
  readonly createdAtMs: number;
  /** When it left `active`; closed entries stay injected for 7 days (13.3). */
  readonly closedAtMs?: number;
}

/** Task status snapshot rendered into the header (9.5, 12.9). */
export interface SegmentStatusSnapshotView {
  /** Rendered lines, already sorted and truncated by the status view. */
  readonly lines: readonly string[];
  readonly cutoffAtMs: number;
}

export interface SegmentSpaceHighlightView {
  readonly spaceId: string;
  readonly name: string;
  readonly hasOpenTasks: boolean;
  readonly lastActiveAtMs: number;
  readonly goal: string;
  /** The context.md summary revision; empty when it was not read. */
  readonly revision: string;
  /** The summary cut at a section boundary within `limit` characters; empty when there is none. */
  readonly excerpt: (limit: number) => string;
}

/** Header sections whose material is read from another part of the runtime (12.9). */
export type SegmentHeaderReadSection = 'ledger' | 'status' | 'spaces';

/** Everything the header renders besides the summary. */
export interface SegmentHeaderMaterial {
  /** The ledger section as the ledger itself rendered it to the ledger share (13.4). */
  readonly ledgerSection: {
    readonly text: string;
    readonly entryIds: readonly string[];
    readonly truncated: number;
  };
  readonly status?: SegmentStatusSnapshotView;
  readonly spaces: readonly SegmentSpaceHighlightView[];
  /** When the new segment starts; Unix ms. */
  readonly segmentStartedAtMs: number;
  /** When the last covered turn happened; Unix ms. */
  readonly lastTurnAtMs?: number;
  /** Sections whose material could not be read this time (emergency rebuild spec 7.3). */
  readonly unread?: readonly SegmentHeaderReadSection[];
}

export interface TokenCounter {
  readonly countText: (text: string) => number;
  readonly countMessages: (messages: readonly AgentMessage[]) => number;
}

export type { SegmentRebuildShares };

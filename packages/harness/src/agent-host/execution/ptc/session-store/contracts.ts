import type { PtcStoreCommit, PtcStoredValueType } from '../contracts.js';

/**
 * The store's file access, injected by the production composition: `execution/`
 * performs no file I/O of its own, the same rule the return-value spill
 * follows (return-spill.ts). The implementation owns the Session temp
 * directory and its permissions.
 */
export interface PtcStoreFilePort {
  /** Creates the Session's private store directory if it does not exist. */
  ensureDirectory(sessionId: string): Promise<void>;
  /** Appends bytes to the Session's store file, creating it on first write. */
  append(sessionId: string, chunk: Uint8Array): Promise<void>;
  /**
   * Bytes the Session's store file currently holds; 0 when it does not exist.
   * The store checks this before every append, so a file that something
   * outside this process removed or rewrote can never be read through the
   * offsets the index still holds.
   */
  size(sessionId: string): Promise<number>;
  /** Reads `length` bytes at `offset` from the Session's store file. */
  read(sessionId: string, offset: number, length: number): Promise<string>;
  /**
   * Cuts the Session's store file back to `length`, discarding a failed or
   * abandoned append. The store's byte offsets are only meaningful while the
   * file is exactly as long as the index says, so every path that wrote bytes
   * without publishing them has to put the length back. A file that was never
   * created already holds 0 bytes, so cutting back to 0 succeeds without one;
   * any other failure means the length is unknown.
   */
  truncate(sessionId: string, length: number): Promise<void>;
  /** Removes the Session's store directory and everything in it. */
  removeSession(sessionId: string): Promise<void>;
}

/** How one commit may still be called off, and how it reports success. */
export interface PtcStoreCommitAdmission {
  /** Asked before the bytes go out and again as the index is published. */
  readonly isStillCommitted?: () => boolean;
  /** Called in the same synchronous block as the index update. */
  readonly onPublished?: (published: PtcStoreCommit) => void;
}

/**
 * Diagnostics sink for the paths that must not fail: a rebuild whose read of
 * the surviving Turn ids failed, and cleanup during Session deletion or
 * runtime close. A logger that throws never affects the operation it reports.
 */
export interface PtcSessionStoreLogger {
  warn?(fields: Record<string, unknown>, message: string): void;
}

export interface PtcSessionStoreOptions {
  readonly files: PtcStoreFilePort;
  readonly now?: () => number;
  readonly logger?: PtcSessionStoreLogger;
  /**
   * The Turn ids still in a Session's history, read when a rewind or a Fork
   * asked for a rebuild. Authoritative source: the Session's own message rows,
   * which a rewind deletes from, so what remains is what the conversation kept.
   */
  readonly readLiveTurnIds?: (sessionId: string) => Promise<ReadonlySet<string>>;
  /**
   * The Turn ids a Fork must not copy because it cut them in half: the boundary
   * message's Turn still has messages in the source that the child never
   * received, so whatever the source's programs stored after the boundary is
   * not part of the child's history. Empty when the boundary sits on a Turn
   * edge.
   */
  readonly readForkExcludedTurnIds?: (input: {
    readonly sessionId: string;
    readonly throughAssistantMessageId: string;
  }) => Promise<ReadonlySet<string>>;
}

/** Where a Fork stopped, when it stopped at a canonical Assistant message. */
export interface PtcStoreCopyBoundary {
  readonly throughAssistantMessageId: string;
}

/** One appended line, and where its value lives inside the file. */
export interface StoredRecord {
  readonly seq: number;
  readonly turnId: string;
  readonly key: string;
  readonly type: PtcStoredValueType;
  readonly bytes: number;
  readonly desc?: string;
  /** Byte offset of the value's JSON text inside the Session's store file. */
  readonly offset: number;
}

export interface SessionState {
  /** Every record in write order; the last record of a key is the live one. */
  records: StoredRecord[];
  nextSeq: number;
  /** Bytes the store file currently holds; only this process appends to it. */
  fileBytes: number;
  /** Serializes commits so two programs cannot interleave their lines. */
  tail: Promise<unknown>;
  /**
   * True once the file could not be put back to its committed length. Every
   * offset after that point is a guess, so the Session keeps no visible values
   * and refuses further commits: losing stored values is recoverable, reading
   * another record's bytes is not.
   */
  poisoned?: boolean;
}

/** A description is cut to this many characters when the record is written. */
export const STORED_DESC_CHARS = 1_024;

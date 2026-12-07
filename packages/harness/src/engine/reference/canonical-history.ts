import {
  DurableCanonicalHistoryStore,
  type CanonicalHistoryStore,
} from '../../agent-host/index.js';
import type { ContinuationHistoryReader } from '../contracts.js';
import {
  sameJson,
  semanticHistoryRevision,
  type CanonicalHistoryRecord,
} from '../history/canonical/canonical-record.js';
import { historyArtifactCodec } from '../history/canonical/generation-marker.js';
import type { HistoryArchive, HistoryArchiveEntry } from '../history/canonical/history-lineage.js';
import type {
  CanonicalHistoryRewindStage,
  CanonicalHistorySink,
} from '../history/canonical/sink-contract.js';
import { createSinkCanonicalHistory } from '../history/canonical/sink-history.js';
import type { SinkHistoryMutations } from '../history/canonical/sink-mutations.js';
import type { TurnTailRules } from '../history/canonical/turn-tail-mutation.js';
import { HistoryMutationError } from '../history/history-mutation-error.js';

export interface InMemoryCanonicalHistoryOptions {
  readonly rules?: TurnTailRules;
}

/**
 * Reference Host canonical history kept in process memory: the shared history
 * rules composed over an in-memory sink, wrapped in the kernel's ordered,
 * validating `DurableCanonicalHistoryStore`. Lineage is the generation marker
 * on the first record of each artifact.
 */
export interface InMemoryCanonicalHistory {
  /** The store a Host hands to `HostBinding.history`. */
  readonly store: CanonicalHistoryStore;
  /** The lease-free reader a Host hands to `Harness.history.inspectContinuation`. */
  readonly continuation: ContinuationHistoryReader;
  /** The port a Host hands to Rewind and Fork. */
  readonly mutations: SinkHistoryMutations;
  readonly sink: CanonicalHistorySink;
  /** Allocates an empty Session history; every access to an unknown Session fails closed. */
  createSession(sessionId: string): void;
  /** Compaction ids of every stored archive, reachable or not, in write order. */
  storedArchives(sessionId: string): readonly string[];
  /** The next commit writes its archives, then fails before the active switch. */
  failNextActiveSwitch(sessionId: string): void;
  /** Replaces the active history verbatim, as a Host importing an older Session would. */
  seedActive(sessionId: string, records: readonly CanonicalHistoryRecord[]): void;
}

interface StoredArchive {
  readonly entry: HistoryArchiveEntry;
  readonly records: readonly CanonicalHistoryRecord[];
}

interface SessionHistory {
  revision: string;
  active: readonly CanonicalHistoryRecord[];
  failNextSwitch: boolean;
  readonly archives: Map<string, StoredArchive>;
  readonly stages: Map<string, CanonicalHistoryRewindStage>;
}

/**
 * Settled and active reads are the same here: nothing crashes between a tool
 * call and its result in memory, so no tail needs recovery.
 */
export function createInMemoryCanonicalHistory(
  options: InMemoryCanonicalHistoryOptions = {},
): InMemoryCanonicalHistory {
  const { rules } = options;
  const sessions = new Map<string, SessionHistory>();
  let sequence = 0;
  const nextRevision = (): string => {
    sequence += 1;
    return `in-memory-revision-${String(sequence)}`;
  };
  const session = (sessionId: string): SessionHistory => {
    const history = sessions.get(sessionId);
    if (!history) throw new Error(`Session not found: ${sessionId}`);
    return history;
  };
  const switchActive = (
    history: SessionHistory,
    records: readonly CanonicalHistoryRecord[],
  ): void => {
    history.active = structuredClone(records);
    history.revision = nextRevision();
  };
  const sink = inMemorySink(session, switchActive);
  const { provider, mutations } = createSinkCanonicalHistory({
    sink,
    ...(rules ? { rules } : {}),
  });
  return {
    store: new DurableCanonicalHistoryStore(provider),
    continuation: { inspect: provider.read },
    mutations,
    sink,
    createSession: (sessionId) => {
      if (sessions.has(sessionId)) throw new Error(`Session already exists: ${sessionId}`);
      sessions.set(sessionId, {
        revision: nextRevision(),
        active: [],
        failNextSwitch: false,
        archives: new Map(),
        stages: new Map(),
      });
    },
    storedArchives: (sessionId) =>
      [...session(sessionId).archives.values()].map(({ entry }) => entry.compactionId),
    failNextActiveSwitch: (sessionId) => {
      session(sessionId).failNextSwitch = true;
    },
    seedActive: (sessionId, records) => switchActive(session(sessionId), records),
  };
}

function inMemorySink(
  session: (sessionId: string) => SessionHistory,
  switchActive: (history: SessionHistory, records: readonly CanonicalHistoryRecord[]) => void,
): CanonicalHistorySink {
  return {
    codec: historyArtifactCodec,
    supportsArchiveStream: true,
    readActive: async (sessionId) => {
      const history = session(sessionId);
      return { revision: history.revision, records: structuredClone(history.active) };
    },
    listArchives: async (sessionId) =>
      [...session(sessionId).archives.values()].map(({ entry }) => entry),
    readArchive: async (sessionId, entry) => {
      const stored = findArchive(session(sessionId), entry);
      if (!stored) throw new Error(`Canonical history archive not found: ${entry.compactionId}`);
      return structuredClone(stored.records);
    },
    append: async (sessionId, input) => {
      const history = session(sessionId);
      assertRevision(history, input.expectedRevision);
      switchActive(history, [...history.active, ...input.records]);
    },
    commit: async (sessionId, input) => {
      const history = session(sessionId);
      if (input.detached) writeArchive(history, input.detached);
      for (const archive of input.archives) writeArchive(history, archive);
      if (input.archiveStream) {
        for await (const archive of input.archiveStream()) writeArchive(history, archive);
      }
      if (history.failNextSwitch) {
        history.failNextSwitch = false;
        throw new Error(`Injected active history switch failure: ${sessionId}`);
      }
      assertRevision(history, input.expectedRevision);
      switchActive(history, input.active);
    },
    deleteArchives: async (sessionId, entries) => {
      const { archives } = session(sessionId);
      for (const [key, stored] of archives) {
        if (entries.some((entry) => sameJson(entry, stored.entry))) archives.delete(key);
      }
    },
    saveRewindStage: async (sessionId, stage) => {
      session(sessionId).stages.set(stage.operationId, structuredClone(stage));
    },
    loadRewindStage: async (sessionId, operationId) => {
      const stage = session(sessionId).stages.get(operationId);
      return stage && structuredClone(stage);
    },
  };
}

/** An archive is immutable: the same key with the same records is a no-op. */
function writeArchive(history: SessionHistory, archive: HistoryArchive): void {
  const key = `${String(archive.generation)}:${archive.compactionId}`;
  const existing = history.archives.get(key);
  if (existing) {
    if (semanticHistoryRevision(existing.records) !== semanticHistoryRevision(archive.records)) {
      throw new Error(`Canonical history archive conflict: ${key}`);
    }
    return;
  }
  history.archives.set(key, {
    entry: historyArtifactCodec.archiveEntry(archive),
    records: structuredClone(archive.records),
  });
}

function findArchive(
  history: SessionHistory,
  entry: HistoryArchiveEntry,
): StoredArchive | undefined {
  return [...history.archives.values()].find((stored) => sameJson(stored.entry, entry));
}

function assertRevision(history: SessionHistory, expected: string): void {
  if (history.revision !== expected) {
    throw new HistoryMutationError(
      'revision-conflict',
      'Canonical history revision changed before the write',
    );
  }
}

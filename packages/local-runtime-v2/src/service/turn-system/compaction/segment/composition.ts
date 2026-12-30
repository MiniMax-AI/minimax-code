import type { AgentMessage } from '@earendil-works/pi-agent-core';

import { resolveSegmentNone } from '../../../coordinator-text/index.js';
import type { ContextUsageAnchorState, MainRequestProjection } from '@mavis/harness/compaction';
import { SegmentCompactionCoordinator } from './coordinator/coordinator.js';
import { defaultSegmentRecordFacts } from './algorithm/transcript.js';
import type {
  CoordinatorConfigRepairPort,
  EmergencyFiles,
  EmergencyStore,
  HistoryRepairPort,
  SegmentMetricsSink,
  EmergencyFailureClassifier,
  SegmentCompactionPorts,
  SegmentContextConfig,
  SegmentContextResetPort,
  SegmentDeltaBlockPort,
  SegmentForegroundBudgetResolver,
  SegmentLedgerPort,
  SegmentMediaDescriptionStore,
  SegmentRecordFactsSource,
  SegmentSearchIndexPort,
  SegmentSpaceHighlightsPort,
  SegmentStatusViewPort,
  SegmentTraceSink,
} from './ports.js';

/** Canonical history as the session system serves it (envelope field names). */
interface CanonicalSegmentSource {
  readSegment(sessionId: string): Promise<{
    readonly segmentId: string | null;
    readonly records: readonly {
      readonly message_id: string;
      readonly turn_id: string;
      readonly message: unknown;
    }[];
  }>;
}

/**
 * Ports other Bunny features own. Each one left out runs with an empty
 * stand-in, so the compaction profile works before those features are wired:
 * no ledger entries, no status lines, no spaces.
 *
 * The runtime binds the working-state ledger, delta-block test, task
 * state view, space context.md, search index and display message IDs once the Bunny
 * owners exist.
 */
export interface SegmentCompactionFeaturePorts {
  readonly ledger?: SegmentLedgerPort;
  readonly deltaBlocks?: SegmentDeltaBlockPort;
  readonly status?: SegmentStatusViewPort;
  readonly spaces?: SegmentSpaceHighlightsPort;
  readonly searchIndex?: SegmentSearchIndexPort;
  readonly recordFacts?: SegmentRecordFactsSource;
}

/** Feature ports, or a getter for ports bound after the Turn System is composed. */
type SegmentCompactionFeatureSource =
  | SegmentCompactionFeaturePorts
  | (() => SegmentCompactionFeaturePorts | undefined);

export interface CreateSegmentCompactionInput {
  readonly history: CanonicalSegmentSource;
  /** The shared E/S/B/G formula (`@mavis/shared/segment-context-budget`). */
  readonly foregroundBudget: SegmentForegroundBudgetResolver;
  /** The main request's request-only projection (`createMainRequestProjection`). */
  readonly mainRequestMessages?: MainRequestProjection['project'];
  /** Process-local Provider prompt token anchor shared with the committed history writer. */
  readonly usageAnchor?: ContextUsageAnchorState;
  readonly mediaDescriptions?: SegmentMediaDescriptionStore;
  readonly getConfig?: () => SegmentContextConfig | undefined;
  /** Where the emergency rebuild keeps its limits and records (spec 3.5, 12.4); absent: in memory. */
  readonly emergency?: EmergencyStore;
  /** Where an emergency rebuild moves content out of the foreground (spec 4.5). */
  readonly emergencyFiles?: EmergencyFiles;
  /** Absent: no failure is recovered by an emergency rebuild (spec 2). */
  readonly classifyFailure?: EmergencyFailureClassifier;
  readonly isUnrepairablePreparationFailure?: (error: unknown) => boolean;
  /** Absent: a corrupt history fails the Turn as it does today (spec 6). */
  readonly historyRepair?: HistoryRepairPort;
  /** Absent: a corrupt built-in configuration fails the Turn as it does today (spec 8). */
  readonly configRepair?: CoordinatorConfigRepairPort;
  /** Absent: the user's context reset is not offered (context reset spec). */
  readonly contextReset?: SegmentContextResetPort;
  readonly metrics?: SegmentMetricsSink;
  readonly reportRuntimeEvent?: SegmentTraceSink['reportRuntimeEvent'];
  readonly logger?: { info?(payload: Record<string, unknown>, message?: string): void };
  readonly features?: SegmentCompactionFeatureSource;
  readonly nowMs?: () => number;
}

/** Production wiring of the Bunny compaction profile. */
export function createSegmentCompactionCoordinator(
  input: CreateSegmentCompactionInput,
): SegmentCompactionCoordinator {
  const ports: SegmentCompactionPorts = {
    history: canonicalSegmentHistory(input.history),
    ...featurePorts(featureResolver(input.features), input.nowMs ?? Date.now),
    ...hostPorts(input),
    trace: createTraceSink(input),
  };
  return new SegmentCompactionCoordinator({
    ports,
    foregroundBudget: input.foregroundBudget,
    ...(input.mainRequestMessages ? { mainRequestMessages: input.mainRequestMessages } : {}),
    ...(input.usageAnchor ? { usageAnchor: input.usageAnchor } : {}),
  });
}

function canonicalSegmentHistory(
  history: CanonicalSegmentSource,
): SegmentCompactionPorts['history'] {
  return {
    readSegment: async (sessionId) => {
      const segment = await history.readSegment(sessionId);
      return {
        segmentId: segment.segmentId,
        records: segment.records.map((record) => ({
          messageId: record.message_id,
          turnId: record.turn_id,
          message: record.message as AgentMessage,
        })),
      };
    },
  };
}

function featureResolver(
  source: SegmentCompactionFeatureSource | undefined,
): () => SegmentCompactionFeaturePorts {
  if (typeof source === 'function') return () => source() ?? {};
  const fixed = source ?? {};
  return () => fixed;
}

/**
 * Each port resolves its feature on every call, so a feature bound after the
 * coordinator was built is used from then on; until then the stand-in runs.
 */
function featurePorts(
  resolve: () => SegmentCompactionFeaturePorts,
  nowMs: () => number,
): Pick<
  SegmentCompactionPorts,
  'ledger' | 'deltaBlocks' | 'status' | 'spaces' | 'searchIndex' | 'recordFacts'
> {
  const status = emptyStatus(nowMs);
  return {
    ledger: late(() => resolve().ledger ?? EMPTY_LEDGER),
    deltaBlocks: late(() => resolve().deltaBlocks ?? RECORD_DELTA_BLOCKS),
    status: late(() => resolve().status ?? status),
    spaces: late(() => resolve().spaces ?? NO_SPACES),
    searchIndex: late(() => resolve().searchIndex ?? NO_SEARCH_INDEX),
    recordFacts: late(() => resolve().recordFacts ?? NO_RECORD_FACTS),
  };
}

/** A port whose implementation is looked up at call time. */
function late<T extends object>(resolve: () => T): T {
  return new Proxy({} as T, {
    get: (_target, key) => {
      const port = resolve();
      const value: unknown = Reflect.get(port, key);
      return typeof value === 'function' ? value.bind(port) : value;
    },
  });
}

function hostPorts(
  input: CreateSegmentCompactionInput,
): Pick<
  SegmentCompactionPorts,
  | 'mediaDescriptions'
  | 'getConfig'
  | 'emergency'
  | 'emergencyFiles'
  | 'classifyFailure'
  | 'historyRepair'
  | 'configRepair'
  | 'contextReset'
  | 'metrics'
  | 'nowMs'
> {
  return {
    ...(input.mediaDescriptions ? { mediaDescriptions: input.mediaDescriptions } : {}),
    ...(input.getConfig ? { getConfig: input.getConfig } : {}),
    ...recoveryPorts(input),
    ...(input.metrics ? { metrics: input.metrics } : {}),
    ...(input.nowMs ? { nowMs: input.nowMs } : {}),
  };
}

/** The emergency rebuild's, the repairs' and the context reset's ports. */
function recoveryPorts(
  input: CreateSegmentCompactionInput,
): Pick<
  SegmentCompactionPorts,
  | 'emergency'
  | 'emergencyFiles'
  | 'classifyFailure'
  | 'historyRepair'
  | 'configRepair'
  | 'contextReset'
> {
  return {
    ...(input.emergency ? { emergency: input.emergency } : {}),
    ...(input.emergencyFiles ? { emergencyFiles: input.emergencyFiles } : {}),
    ...(input.classifyFailure ? { classifyFailure: input.classifyFailure } : {}),
    ...(input.isUnrepairablePreparationFailure
      ? { isUnrepairablePreparationFailure: input.isUnrepairablePreparationFailure }
      : {}),
    ...(input.historyRepair ? { historyRepair: input.historyRepair } : {}),
    ...(input.configRepair ? { configRepair: input.configRepair } : {}),
    ...(input.contextReset ? { contextReset: input.contextReset } : {}),
  };
}

/**
 * Bunny traces go to the runtime event report and the local structured log,
 * where they land in the Session's own log file (feedback bundles carry it).
 */
function createTraceSink(input: CreateSegmentCompactionInput): SegmentTraceSink {
  return {
    reportRuntimeEvent: (sessionId, event) => {
      try {
        input.reportRuntimeEvent?.(sessionId, event);
      } catch {
        // Diagnostics never change compaction.
      }
      try {
        input.logger?.info?.(
          {
            event: event.eventType,
            session_id: sessionId,
            ...(isRecord(event.payload) ? event.payload : { payload: event.payload }),
          },
          event.eventType,
        );
      } catch {
        // Diagnostics never change compaction.
      }
      return undefined;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const EMPTY_LEDGER: SegmentLedgerPort = {
  readRevision: async () => 'unwired',
  listEntries: async () => [],
  listWrittenNotInHeader: async () => [],
  applyCompactorDelta: async (delta) => ({
    applied: [],
    skipped: delta.operations.map((operation) => ({
      operationId: operation.operationId,
      reason: 'ledger_unavailable',
    })),
    revisionChanged: false,
  }),
  markInHeader: async () => undefined,
  // The empty section, like the status and space stand-ins: the heading the
  // header puts above it already names what would be listed there.
  renderHeader: async () => ({ text: resolveSegmentNone(), entryIds: [], truncated: 0 }),
};

/** The delta block test on the record alone, the same custom type. */
const RECORD_DELTA_BLOCKS: SegmentDeltaBlockPort = {
  isDeltaBlock: defaultSegmentRecordFacts.isDeltaBlock,
};

function emptyStatus(nowMs: () => number): SegmentStatusViewPort {
  return { readSnapshot: async () => ({ lines: [], cutoffAtMs: nowMs() }) };
}

const NO_SPACES: SegmentSpaceHighlightsPort = {
  listSpaces: async () => [],
};

const NO_SEARCH_INDEX: SegmentSearchIndexPort = {
  writeMediaDescriptions: async () => undefined,
};

const NO_RECORD_FACTS: SegmentRecordFactsSource = {
  resolve: async () => ({}),
};

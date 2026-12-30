import { randomUUID } from 'node:crypto';

import {
  hasThinkingPrefixBinding,
  type PiBeforeLlmCallHookInput,
} from '@mavis/agent-core/pi-turn-runner';

import type {
  SegmentBeforeLlmOutcome,
  SegmentCompactionCommit,
  SegmentCompactionTurn,
} from '@mavis/harness';
import type { SegmentRecord, TokenCounter } from '../algorithm/contracts.js';
import { segmentPrefixDigestOf } from '../algorithm/segment-rebuild.js';
import type { SegmentCoordinatorCore } from '../coordinator/core.js';
import type { SegmentCompactionPorts } from '../ports.js';
import {
  failureReason,
  gatherHeaderMaterial,
  resolveSegmentFacts,
  segmentCommitResult,
} from '../rebuild-pipeline.js';
import { assembleEmergencySegment, planEmergencyEntries } from './compose.js';
import { applyRebuildLevel, type EmergencyEntry, type ReplacedContent } from './content.js';
import { fitSoftLine } from './fit.js';
import { readCarriedHandoff, renderIncident, type EmergencyIncident } from './handoff.js';
import type { EmergencyFailureReason, EmergencyTurn } from './turn.js';

export interface EmergencyRebuildHost {
  readonly ports: SegmentCompactionPorts;
  readonly counter: TokenCounter;
  /** The route's budget, as every segment rebuild resolves it (11.2). */
  readonly budget: SegmentCoordinatorCore['budget'];
  /** A request's size, as the main request is measured. */
  readonly footprint: SegmentCoordinatorCore['footprint'];
  readonly now: () => number;
  readonly formatTime: (ms: number) => string;
  /**
   * The rebuild starts over this segment: a pending background result is
   * voided (4.8). Returns where this Turn's records start.
   */
  readonly prepare: (
    sessionId: string,
    turnId: string,
    current: { readonly segmentId: string | null; readonly records: readonly SegmentRecord[] },
  ) => number;
  /** The rebuilt segment is durable: the Session starts it (4.8). Returns its ID. */
  readonly startSegment: (
    sessionId: string,
    committed: { readonly headerLedgerIds: readonly string[]; readonly prefixLength: number },
  ) => Promise<string | null>;
}

/** The Session's emergency state a durable rebuild updates (spec 3.5, 9.1, 10.1). */
export interface EmergencySegmentLog {
  /** The rebuild is about to commit over `from`; throws when its state cannot be kept. */
  readonly rebuildCommitting: (sessionId: string, from: string | null) => Promise<void>;
  /** The rebuild committed; the new session identifier and the segment limit are recorded. */
  readonly rebuildCommitted: (sessionId: string, segmentId: string | undefined) => Promise<void>;
  readonly latestBackup: (sessionId: string) => Promise<string | undefined>;
}

/**
 * Spec 4: the segment an emergency rebuild opens, built without a model
 * call over the whole active history and committed in one replacement,
 * shown nowhere. The level replaces what the failure points at (4.4), and
 * the request is fitted under the soft line (4.3, 4.5). A fixed prefix over
 * the input limit is not rebuilt (2.3); a rebuild that cannot be made fails
 * the request, and the Turn reports the failure it replaced (3.7).
 */
export async function emergencyRebuild(
  host: EmergencyRebuildHost & EmergencySegmentLog,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly request: PiBeforeLlmCallHookInput;
    readonly hooks: Parameters<SegmentCompactionTurn['beforeLlm']>[1];
    readonly emergency: EmergencyTurn;
  },
): Promise<SegmentBeforeLlmOutcome> {
  const { sessionId, turnId, request, emergency } = input;
  const pending = emergency.pendingRebuild;
  if (!pending) return { kind: 'fail', reason: 'bunny_emergency_rebuild_not_requested' };
  const snapshot = { systemPrompt: request.systemPrompt ?? '', tools: request.tools ?? [] };
  const { model } = request;
  // The step a failure is put down to; the segment limit's write is the last one.
  let step: 'build' | 'state' = 'build';
  try {
    const budget = host.budget(routeOf(request), snapshot);
    if (host.footprint(model, [], snapshot).inputTokens > budget.providerInputLimit) {
      emergency.rebuildNotMade({ result: 'fixed_prefix_over_limit' });
      return { kind: 'fail', reason: 'bunny_fixed_prefix_over_limit' };
    }
    await input.hooks.onEmergencyRebuildStarted();
    const current = await host.ports.history.readSegment(sessionId);
    if (current.records.length !== request.canonicalMessages.length) {
      throw new Error('history_not_aligned');
    }
    const tailStart = host.prepare(sessionId, turnId, current);
    const nowMs = host.now();
    const { formatTime, counter } = host;
    const { level } = pending.classification;
    const files = host.ports.emergencyFiles;
    const activeMessages = current.records.map((record) => record.message);
    const beforeTrigger = host.footprint(model, activeMessages, snapshot, sessionId);
    const beforeLocal = host.footprint(model, activeMessages, snapshot);
    const facts = await resolveSegmentFacts(host.ports, sessionId, current.records);
    const descriptions = await describedAssets(host, sessionId);
    const levelled = await applyRebuildLevel({
      level,
      entries: planEmergencyEntries({
        records: current.records,
        tailStart,
        turnId,
        facts,
        level,
        shares: budget.shares,
        counter,
        descriptions,
        dropThinking: hasThinkingPrefixBinding(model),
        timestamp: nowMs,
      }),
      sessionId,
      facts,
      descriptions,
      files,
    });
    const carried = readCarriedHandoff(current.records);
    const material = await gatherHeaderMaterial(
      host.ports,
      sessionId,
      current.records.slice(0, tailStart),
      { nowMs, shares: budget.shares, counter, formatTime },
    );
    const incident = incidentOf(pending, turnId);
    const assemble = (entries: readonly EmergencyEntry[], replaced: ReplacedContent) =>
      assembleEmergencySegment({
        entries,
        level,
        carried,
        incident: renderIncident(
          { ...incident, replaced: replaced.counts, affected: replaced.affected },
          formatTime,
          counter,
        ),
        material,
        shares: budget.shares,
        counter,
        tokensBefore: beforeTrigger.inputTokens,
        timestamp: nowMs,
        formatTime,
      });
    const fitted = await fitSoftLine({
      entries: levelled.entries,
      replaced: levelled.replaced,
      softLine: budget.softLine,
      sessionId,
      facts,
      counter,
      files,
      timestamp: nowMs,
      measure: (entries, replaced) =>
        host.footprint(model, assemble(entries, replaced).messages, snapshot).inputTokens,
    });
    const segment = assemble(fitted, levelled.replaced);
    const after = host.footprint(model, segment.messages, snapshot);
    // 4.6: the rebuilt request must fit the soft line.
    if (after.inputTokens > budget.softLine) throw new Error('over_soft_line');
    if (request.signal?.aborted) return { kind: 'fail', reason: 'stopped' };
    // A rebuild whose limit and identifier cannot be kept is not made (3.5, 3.7, 9.1).
    step = 'state';
    await host.rebuildCommitting(sessionId, current.segmentId);
    const commit: SegmentCompactionCommit = {
      result: segmentCommitResult({
        compactionId: `bunny_emergency_${randomUUID()}`,
        summary: segment.header.summary,
        messages: segment.messages,
        messagesBefore: current.records.length,
        before: beforeLocal,
        after,
        segment: {
          sourceIndexes: segment.sourceIndexes,
          coveredCount: current.records.length,
          prefixDigest: segmentPrefixDigestOf(current.records),
          expectedSegmentId: current.segmentId,
          background: true,
          hidden: true,
        },
      }),
      afterCommit: async () => {
        const segmentId = await host.startSegment(sessionId, {
          headerLedgerIds: segment.header.ledgerShownIds,
          prefixLength: segment.turnStart,
        });
        await host.rebuildCommitted(sessionId, segmentId ?? undefined);
        const backupFile = await host.latestBackup(sessionId);
        emergency.rebuildCommitted({
          replaced: { ...levelled.replaced.counts },
          affinityRotated: true,
          ...(backupFile ? { backupFile } : {}),
        });
      },
    };
    return { kind: 'replace', commit };
  } catch (error) {
    emergency.rebuildNotMade({
      result: 'rebuild_failed',
      reason: rebuildFailureReason(step, error),
    });
    return { kind: 'fail', reason: `bunny_emergency_rebuild_failed:${failureReason(error)}` };
  }
}

/** Why a rebuild that threw was not made (dogfood fixes spec 5.5). */
function rebuildFailureReason(step: 'build' | 'state', error: unknown): EmergencyFailureReason {
  if (step === 'state') return 'state_write_failed';
  const message = error instanceof Error ? error.message : '';
  if (message === 'history_not_aligned' || message === 'over_soft_line') return message;
  // A Node file-system error names its code (ENOSPC, EACCES, ...).
  const code = error instanceof Error ? Reflect.get(error, 'code') : undefined;
  return typeof code === 'string' && /^E[A-Z]+$/u.test(code) ? 'file_write_failed' : 'build_failed';
}

/** Stored media descriptions (4.2); none when they cannot be read. */
async function describedAssets(
  host: EmergencyRebuildHost,
  sessionId: string,
): Promise<ReadonlyMap<string, string>> {
  try {
    return (await host.ports.mediaDescriptions?.describedAssets?.(sessionId)) ?? new Map();
  } catch {
    return new Map();
  }
}

function routeOf(request: PiBeforeLlmCallHookInput) {
  return {
    model: request.model,
    ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
  };
}

/** The note this rebuild adds to the incident section (spec 5.1). */
function incidentOf(
  pending: NonNullable<EmergencyTurn['pendingRebuild']>,
  turnId: string,
): EmergencyIncident {
  const { classification } = pending;
  return {
    occurredAtMs: pending.failedAtMs,
    turnId,
    category: classification.category,
    ...(classification.errorCode === undefined ? {} : { errorCode: classification.errorCode }),
    excerpt: classification.excerpt,
    level: classification.level,
    replaced: {},
    ...(pending.repair ? { repair: pending.repair } : {}),
  };
}

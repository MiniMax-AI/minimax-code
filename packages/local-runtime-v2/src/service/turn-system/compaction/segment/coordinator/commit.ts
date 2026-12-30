import type { SegmentCompactionCommit, SegmentCompactionRoute } from '@mavis/harness';
import type { SegmentRecord } from '../algorithm/contracts.js';
import { LEDGER_REVIEW_REFUSED, type SegmentMainRequestSnapshot } from '../ports.js';
import {
  buildCommitCandidate,
  failureReason,
  generatedFields,
  segmentCommitResult,
  writeExternalState,
  type CommitCandidate,
  type ExternalStateWrite,
  type GeneratedRebuild,
} from '../rebuild-pipeline.js';
import {
  externalGrowth,
  overSoftLineOnlyByTail,
  prefixConflict,
  rebuiltPrefixLength,
  sizeVerdict,
} from '../segment-checks.js';
import {
  traceSegmentCompaction,
  traceSegmentChange,
  type SegmentRebuildReason,
  type SegmentSizeTokens,
} from '../trace.js';
import type { SegmentBackgroundCompaction } from './background.js';
import type { ActiveSegmentFootprint, SegmentCoordinatorCore, TurnStartInput } from './core.js';

interface CommittedSegment {
  readonly generated: GeneratedRebuild;
  readonly candidate: CommitCandidate;
  readonly external: ExternalStateWrite;
  readonly background: boolean;
  /** Set when a tail over 80% of the soft line did not stop the commit (8.5). */
  readonly overLine?: SegmentSizeTokens;
}

type PreparedCommit =
  | {
      readonly kind: 'ready';
      readonly commit: SegmentCompactionCommit;
      readonly external: ExternalStateWrite;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: string;
      /** What the result weighs, when it is over the soft line (dogfood fixes spec 8.3). */
      readonly sizeTokens?: SegmentSizeTokens;
    }
  | { readonly kind: 'deferred' };

/**
 * Commits of a rebuilt segment (11.5 to 11.7): the checks that it still fits and matches the
 * history, the ledger delta written before the replacement, and what follows a committed one.
 */
export class SegmentCommits {
  constructor(
    private readonly core: SegmentCoordinatorCore,
    private readonly background: SegmentBackgroundCompaction,
  ) {}

  /**
   * Turn-start commit point (11.5): the prefix and segment must be unchanged
   * (11.6), the result must fit, then the ledger delta is written before the
   * history replacement (11.7). A history failure keeps the validated result
   * so the next Turn retries only the replacement.
   */
  async commitReadyAtTurnStart(input: TurnStartInput): Promise<void> {
    const { sessionId, turnId, commit } = input;
    const state = this.core.state(sessionId);
    const generated = state.replacePending?.generated ?? state.ready;
    const route = state.lastRoute;
    if (!generated || !route) return;
    const current = await this.core.ports.history.readSegment(sessionId);
    const conflict = prefixConflict(generated, current);
    if (conflict) {
      this.background.rejectPending(sessionId, conflict, turnId);
      return;
    }
    const snapshot = this.core.prefixes.get(sessionId);
    const prepared = await this.prepareCommit({
      sessionId,
      turnId,
      generated,
      active: current.records,
      route,
      snapshot,
      background: true,
      external: state.replacePending?.external,
      // This Turn's own input still has to fit under the hard line afterwards.
      expectedExtraTokens: this.core.counter.countText(input.pendingInputText ?? ''),
      // A tail of whole Turns grew while the result waited; it would not shrink by waiting (8.5).
      commitTailOverSoftLine: true,
    });
    if (prepared.kind === 'deferred') {
      // The first request commits it, or merges it into a rebuild over the input limit (11.9).
      traceSegmentCompaction(this.core.ports.trace, sessionId, turnId, {
        ...generatedFields(generated),
        outcome: 'deferred',
        reason: 'hard_line_expected',
        background: true,
      });
      return;
    }
    if (prepared.kind === 'rejected') {
      state.ready = undefined;
      state.replacePending = undefined;
      this.core.recordFailure(state);
      traceSegmentCompaction(this.core.ports.trace, sessionId, turnId, {
        ...generatedFields(generated),
        outcome: 'failed',
        reason: prepared.reason,
        stopReason: generated.response.stopReason,
        background: true,
        failureCount: state.failures,
        ...(prepared.sizeTokens ? { sizeTokens: prepared.sizeTokens } : {}),
      });
      return;
    }
    state.ready = undefined;
    state.replacePending = { generated, external: prepared.external };
    try {
      await commit(prepared.commit);
    } catch (error) {
      traceSegmentCompaction(this.core.ports.trace, sessionId, turnId, {
        ...generatedFields(generated),
        outcome: 'deferred',
        reason: `history_replace_failed:${failureReason(error)}`,
        background: true,
      });
      return;
    }
    state.turnStartReplacedTurnId = turnId;
    await prepared.commit.afterCommit();
  }

  async prepareCommit(input: {
    readonly sessionId: string;
    /** The Turn the commit runs in: kept Turns lose their old delta blocks, not this one. */
    readonly turnId: string | undefined;
    readonly generated: GeneratedRebuild;
    readonly active: readonly SegmentRecord[];
    readonly route: Pick<SegmentCompactionRoute, 'model' | 'maxTokens'>;
    readonly snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined;
    /** Active segment's main-request snapshot when `snapshot` already reflects a newly assembled prefix. */
    readonly activeSnapshot?: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'>;
    readonly background: boolean;
    readonly external?: ExternalStateWrite;
    /** Synchronous rebuilds must get under the hard line; background ones under 80% of S. */
    readonly limit?: number;
    /** Tokens the request adds after the commit; over the hard line defers the commit. */
    readonly expectedExtraTokens?: number;
    /** Pre-measured footprint of the active history being replaced when `active` is an intermediate base. */
    readonly activeBefore?: ActiveSegmentFootprint;
    /**
     * Commit a background result that is over 80% of the soft line only by its tail and
     * smaller than the current history (dogfood fixes spec 8.5); Turn start only.
     */
    readonly commitTailOverSoftLine?: boolean;
  }): Promise<PreparedCommit> {
    const { sessionId, generated, route, snapshot } = input;
    const budget = this.core.budget(route, snapshot);
    const before =
      input.activeBefore ??
      this.core.activeFootprint(
        route.model,
        input.active.map((record) => record.message),
        input.activeSnapshot ?? snapshot,
        sessionId,
      );
    const currentTokens = before.trigger.inputTokens;
    const build = (nowMs: number) =>
      buildCommitCandidate({
        ports: this.core.ports,
        sessionId,
        generated,
        active: input.active,
        budget,
        counter: this.core.counter,
        tokensBefore: currentTokens,
        nowMs,
        formatTime: (ms) => this.core.formatTime(ms),
        ...(input.turnId === undefined ? {} : { runningTurnId: input.turnId }),
      });
    const nowMs = this.core.now();
    let candidate = await build(nowMs);
    let growth = input.external ? 0 : externalGrowth(candidate, generated, budget.shares);
    // Checked as it will be committed: with the header grown by the delta not written yet.
    const checkSize = (total: number) => {
      const verdict = sizeVerdict({
        afterTokens: total,
        currentTokens,
        softLine: budget.softLine,
        limit: input.limit,
      });
      if (verdict !== 'over_soft_line') return { verdict };
      const sizes = this.sizeTokensOf({ candidate, total, growth, route, snapshot, budget });
      const tailOnly =
        input.commitTailOverSoftLine === true &&
        overSoftLineOnlyByTail({
          prefixTokens: sizes.total - sizes.tail,
          totalTokens: total,
          currentTokens,
          softLine: budget.softLine,
        });
      return { verdict: tailOnly ? 'fits' : verdict, sizes };
    };
    const projected =
      this.core.footprint(route.model, candidate.messages, snapshot).inputTokens + growth;
    const first = checkSize(projected);
    if (first.verdict !== 'fits') {
      return { kind: 'rejected', reason: first.verdict, ...sizesField(first.sizes) };
    }
    if (projected + (input.expectedExtraTokens ?? 0) > budget.hardLine) {
      return { kind: 'deferred' };
    }
    let external = input.external;
    if (!external) {
      external = await writeExternalState({ ports: this.core.ports, sessionId, generated });
      // The header lists the ledger as the delta just left it.
      candidate = await build(nowMs);
      growth = 0;
    }
    const after = this.core.footprint(route.model, candidate.messages, snapshot);
    // Only a ledger that renders past its share gets here; its entries stay written-not-in-header.
    const final = checkSize(after.inputTokens);
    if (final.verdict !== 'fits') {
      return { kind: 'rejected', reason: final.verdict, ...sizesField(final.sizes) };
    }
    const written = external;
    const committedCandidate = candidate;
    return {
      kind: 'ready',
      external: written,
      commit: {
        result: segmentCommitResult({
          compactionId: generated.compactionId,
          summary: candidate.prefix.header.summary,
          messages: candidate.messages,
          messagesBefore: input.active.length,
          before: before.local,
          after,
          segment: {
            sourceIndexes: candidate.sourceIndexes,
            coveredCount: generated.coveredCount,
            prefixDigest: generated.prefixDigest,
            expectedSegmentId: generated.segmentId,
            background: input.background,
          },
        }),
        afterCommit: () =>
          this.afterSegmentCommitted(sessionId, {
            generated,
            candidate: committedCandidate,
            external: written,
            background: input.background,
            ...(final.sizes ? { overLine: final.sizes } : {}),
          }),
      },
    };
  }

  /**
   * What a candidate of `total` tokens weighs by part: the system layer, the rebuilt prefix
   * (header grown by `growth`, then the retained text) and the uncovered tail after it.
   */
  private sizeTokensOf(input: {
    readonly candidate: CommitCandidate;
    readonly total: number;
    readonly growth: number;
    readonly route: Pick<SegmentCompactionRoute, 'model'>;
    readonly snapshot: Pick<SegmentMainRequestSnapshot, 'systemPrompt' | 'tools'> | undefined;
    readonly budget: { readonly softLine: number };
  }): SegmentSizeTokens {
    const { candidate, route, snapshot } = input;
    const { sectionTokens } = candidate.prefix.header;
    const system = this.core.footprint(route.model, [], snapshot).inputTokens;
    const prefix =
      this.core.footprint(route.model, candidate.prefix.messages, snapshot).inputTokens +
      input.growth;
    return {
      summary: sectionTokens.summary,
      ledger: sectionTokens.ledger,
      spaces: sectionTokens.spaces,
      status: sectionTokens.status,
      // The header is the prefix's first message; the retained text follows it.
      retained: this.core.counter.countMessages(candidate.prefix.messages.slice(1)),
      system,
      tail: Math.max(0, input.total - prefix),
      total: input.total,
      softLine: input.budget.softLine,
    };
  }

  private async afterSegmentCommitted(
    sessionId: string,
    committed: CommittedSegment,
  ): Promise<void> {
    const { generated, candidate, external, background, overLine } = committed;
    const state = this.core.state(sessionId);
    if (state.replacePending?.generated === generated) state.replacePending = undefined;
    const ledgerSkips = external.ledger.skipped.length;
    // A review refusal is about the text, not about the ledger moving under the compaction.
    const reviewRefused = external.ledger.skipped.filter(
      (skip) => skip.reason === LEDGER_REVIEW_REFUSED,
    ).length;
    traceSegmentCompaction(this.core.ports.trace, sessionId, undefined, {
      ...generatedFields(generated),
      outcome: 'committed',
      background,
      // Failures counted in the segment this result replaces; the new segment starts at 0.
      failureCount: state.failures,
      ledgerDeltaCount: generated.references.ledger.length,
      ledgerDroppedCount: generated.references.droppedLedger + ledgerSkips,
      ...(external.ledger.revisionChanged
        ? { ledgerRevalidatedSkipCount: ledgerSkips - reviewRefused }
        : {}),
      ...(reviewRefused ? { ledgerReviewRefusedCount: reviewRefused } : {}),
      mediaCount: generated.references.media.length,
      ...(overLine ? { tailOverSoftLine: true, sizeTokens: overLine } : {}),
    });
    await this.startSegment(sessionId, {
      headerLedgerIds: candidate.headerLedgerIds,
      prefixLength: rebuiltPrefixLength(candidate.sourceIndexes, generated.coveredCount),
      rebuildReason: generated.trigger,
      generated,
    });
  }

  /** A rebuilt segment is durable: the Session starts it with no failures (4.8, 11.8). */
  async startSegment(
    sessionId: string,
    committed: {
      readonly headerLedgerIds: readonly string[];
      readonly prefixLength: number;
      readonly rebuildReason: SegmentRebuildReason;
      readonly generated?: GeneratedRebuild;
    },
  ): Promise<string | null> {
    const { headerLedgerIds, generated } = committed;
    const state = this.core.state(sessionId);
    const previousSegmentId = state.segmentId ?? null;
    const turns = state.turnsInSegment;
    this.core.clearFailures(state);
    state.turnsInSegment = 0;
    state.segmentId = undefined;
    await Promise.all([
      generated ? this.storeMedia(sessionId, generated) : undefined,
      // Even with no entries: the new header replaces the one that carried entries before.
      settle(() => this.core.ports.ledger.markInHeader(sessionId, headerLedgerIds)),
    ]);
    const segment = await settle(() => this.core.ports.history.readSegment(sessionId));
    const segmentId = segment?.segmentId ?? null;
    state.segmentId = segmentId;
    state.segmentPrefixLength = committed.prefixLength;
    if (segmentId) {
      traceSegmentChange(this.core.ports.trace, sessionId, undefined, {
        previousSegmentId,
        segmentId,
        turnCount: turns,
        rebuildReason: committed.rebuildReason,
      });
    }
    return segmentId;
  }

  /** Media descriptions of a committed result: the stored descriptions, then the search index. */
  async storeMedia(sessionId: string, generated: GeneratedRebuild): Promise<void> {
    const media = generated.references.media;
    if (media.length === 0) return;
    await settle(() =>
      this.core.ports.mediaDescriptions?.upsert(sessionId, media, generated.compactionId),
    );
    await settle(() => this.core.ports.searchIndex?.writeMediaDescriptions(sessionId, media));
  }
}

function sizesField(sizes: SegmentSizeTokens | undefined) {
  return sizes ? { sizeTokens: sizes } : {};
}

async function settle<T>(run: () => Promise<T> | undefined): Promise<T | undefined> {
  try {
    return await run();
  } catch {
    return undefined;
  }
}

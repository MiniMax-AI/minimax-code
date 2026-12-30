import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { Type } from '@sinclair/typebox';
import {
  createConsolidationWorkdirTools,
  type MemoryAgentToolDefinition,
} from '../memory-system/index.js';
import { settleInBackground } from '../../infra/async/settle.js';
import {
  ALL_SPACE_CONTEXT_LOCKED_SECTIONS,
  SPACE_CONTEXT_LOCKED_SECTIONS,
  SPACE_CONTEXT_LOCKED_SECTIONS_EN,
  SPACE_CONTEXT_SUMMARY_SOFT_LIMIT,
  measureSpaceContextLockedSections,
  parseSpaceContext,
  spaceContextLockedSection,
  spaceContextNeedsTidy,
  spaceContextPastHighWater,
  spaceContextSections,
  validateSpaceContextSummary,
} from '../session-system/index.js';
import { WriteReviewBlockedError } from '../write-review/index.js';

/** One space the tidy may work on, as it reads it. */
interface SpaceTidyTarget {
  readonly id: string;
  readonly name: string;
  readonly goal: string;
  readonly summary: string;
  readonly revision: string;
}

/** The spaces the tidy reads and the one checked write it makes. */
export interface SpaceTidySpaces {
  list(): readonly SpaceTidyTarget[];
  /**
   * Replaces a summary, refusing a stale revision, a locked section that changed and a summary
   * that did not shrink; the replaced summary goes to the archive.
   */
  publish(input: {
    readonly id: string;
    readonly revision: string;
    readonly summary: string;
    readonly nowMs: number;
  }): Promise<{ readonly revision: string; readonly changed: boolean; readonly summary: string }>;
}

/** The background model, run outside any Turn under the memory pipeline's model contract. */
interface SpaceTidyModel {
  run(input: {
    readonly prompt: string;
    readonly briefing: string;
    readonly tools: readonly MemoryAgentToolDefinition[];
    readonly signal: AbortSignal;
  }): Promise<{
    readonly status: 'ok' | 'skipped';
    readonly reason?: string;
    readonly retryAtMs?: number;
  }>;
}

/** The first retry waits a minute, doubling per failure up to an hour (in memory, per process). */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 3600_000;
/** A pass runs once per local day and at least this long after the last completed one. */
const MIN_PASS_INTERVAL_MS = 20 * 3600_000;
/** One pass tidies at most this many spaces, longest first, so a backlog never runs all night. */
const SPACES_PER_RUN = 3;
/** Per-space cooldown when a high-water pass leaves a summary unchanged, bounding repeated writes. */
const HIGH_WATER_LEFT_COOLDOWN_MS = 60 * 60_000;
/** The work directory's file the model rewrites; the rest it only reads. */
const SUMMARY_FILE = 'context.md';

/**
 * How one space went: written, left as it was (a bad candidate, a stale revision: the next
 * space still runs), or stopped (the model is unavailable or the run was cancelled: the pass
 * ends and the window is not used up).
 */
type TidyOutcome = 'published' | 'left' | 'stopped';

/**
 * Keeps a space's `<summary>` from growing until Bunny can no longer write it.
 *
 * Runs in the daily idle window, after memory upkeep, at most once a day (counted in this
 * process), and only for spaces past the soft limit. The model sees the summary in a work
 * directory and rewrites it; the result must be shorter, under the soft limit and keep the
 * locked sections byte for byte, and the checked write moves the summary it replaces to
 * `context-archive.md`. A space whose candidate fails a check, or whose revision moved, is
 * left as it was and the next space runs; a model failure ends the pass and backs off.
 */
export class BunnySpaceTidyService {
  private readonly abort = new AbortController();
  private readonly nowMs: () => number;
  private retryAtMs = 0;
  private failures = 0;
  private lastPassMs = 0;
  private running = false;
  private readonly inFlightHighWater = new Set<string>();
  private readonly queuedHighWater = new Set<string>();
  private readonly highWaterCooldownUntil = new Map<string, number>();
  /**
   * Spaces whose tidied summary the write review refused, by the revision it was refused at
   * (in memory, per process). The same summary would give the model the same input, so the
   * space is not tidied again until Bunny or the user changes it.
   */
  private readonly reviewRefused = new Map<string, string>();
  constructor(
    private readonly options: {
      readonly spaces: SpaceTidySpaces;
      readonly model: SpaceTidyModel;
      readonly readPrompt: () => Promise<string>;
      readonly nowMs?: () => number;
      readonly warn: (error: unknown) => void;
    },
  ) {
    this.nowMs = options.nowMs ?? Date.now;
  }
  /** Cancels a model run in progress; later runs return at once. */
  stop(): void {
    this.queuedHighWater.clear();
    this.abort.abort();
  }
  /** Schedules a non-blocking immediate tidy pass for a single space at >= 24,000 chars. */
  scheduleHighWaterTidy(spaceId: string): void {
    settleInBackground(this.tidySpaceIfHighWater(spaceId));
  }
  /**
   * Tidies one space that reached the 24,000-char high-water mark, bypassing the 20h daily gate
   * while preserving single-flight concurrency, backoff, the <20% managed quota circuit breaker,
   * and optimistic revision checks.
   */
  async tidySpaceIfHighWater(
    spaceId: string,
  ): Promise<{ status: 'ok' | 'skipped'; tidied: number; reason?: string }> {
    const preSkip = this.highWaterPreSkipReason(spaceId);
    if (preSkip) {
      if (preSkip === 'high-water-cooldown' && !this.running) this.drainQueuedHighWater();
      return { status: 'skipped', tidied: 0, reason: preSkip };
    }
    const target = this.highWaterTarget(spaceId);
    if (!target) {
      if (!this.running) this.drainQueuedHighWater();
      return { status: 'skipped', tidied: 0, reason: 'nothing-to-tidy' };
    }
    this.running = true;
    this.inFlightHighWater.add(spaceId);
    try {
      const outcome = await this.tidy(target);
      this.recordHighWaterOutcome(spaceId, outcome);
      return { status: 'ok', tidied: outcome === 'published' ? 1 : 0 };
    } catch (error) {
      this.options.warn(error);
      this.backOff();
      return { status: 'skipped', tidied: 0, reason: 'failed' };
    } finally {
      this.running = false;
      this.inFlightHighWater.delete(spaceId);
      this.drainQueuedHighWater();
    }
  }
  private highWaterPreSkipReason(spaceId: string): string | undefined {
    if (this.abort.signal.aborted) return 'stopped';
    if (this.running || this.inFlightHighWater.has(spaceId)) {
      this.queuedHighWater.add(spaceId);
      return 'already-running';
    }
    if (this.retryAtMs > this.nowMs()) return 'model-backoff';
    if ((this.highWaterCooldownUntil.get(spaceId) ?? 0) > this.nowMs())
      return 'high-water-cooldown';
    return undefined;
  }
  private recordHighWaterOutcome(spaceId: string, outcome: TidyOutcome): void {
    if (outcome === 'published') {
      this.highWaterCooldownUntil.delete(spaceId);
    } else if (outcome === 'left') {
      this.highWaterCooldownUntil.set(spaceId, this.nowMs() + HIGH_WATER_LEFT_COOLDOWN_MS);
      this.queuedHighWater.delete(spaceId);
    }
  }
  /** Tidies the spaces past the soft limit, longest first. Never throws: failure warns. */
  async run(): Promise<{ status: 'ok' | 'skipped'; tidied: number; reason?: string }> {
    if (this.abort.signal.aborted) return { status: 'skipped', tidied: 0, reason: 'stopped' };
    if (this.running) return { status: 'skipped', tidied: 0, reason: 'already-running' };
    if (this.passedToday()) return { status: 'skipped', tidied: 0, reason: 'already-tidied' };
    if (this.retryAtMs > this.nowMs())
      return { status: 'skipped', tidied: 0, reason: 'model-backoff' };
    this.running = true;
    try {
      const targets = this.targets();
      if (!targets.length) {
        this.lastPassMs = this.nowMs();
        return { status: 'skipped', tidied: 0, reason: 'nothing-to-tidy' };
      }
      let tidied = 0;
      for (const target of targets) {
        const outcome = await this.tidy(target);
        if (outcome === 'stopped') return { status: 'ok', tidied };
        if (outcome === 'published') tidied += 1;
      }
      this.lastPassMs = this.nowMs();
      return { status: 'ok', tidied };
    } catch (error) {
      this.options.warn(error);
      this.backOff();
      return { status: 'skipped', tidied: 0, reason: 'failed' };
    } finally {
      this.running = false;
      this.drainQueuedHighWater();
    }
  }
  private drainQueuedHighWater(): void {
    if (this.abort.signal.aborted || this.queuedHighWater.size === 0) return;
    const nextId = this.queuedHighWater.values().next().value;
    if (nextId === undefined) return;
    this.queuedHighWater.delete(nextId);
    settleInBackground(this.tidySpaceIfHighWater(nextId));
  }
  private highWaterTarget(spaceId: string): SpaceTidyTarget | undefined {
    const space = this.options.spaces.list().find((item) => item.id === spaceId);
    if (!space || !spaceContextPastHighWater(space.summary)) return undefined;
    if (this.reviewRefused.get(space.id) === space.revision) return undefined;
    return lockedLength(space.summary) < SPACE_CONTEXT_SUMMARY_SOFT_LIMIT ? space : undefined;
  }
  private passedToday(): boolean {
    if (!this.lastPassMs) return false;
    const now = this.nowMs();
    return (
      new Date(this.lastPassMs).toDateString() === new Date(now).toDateString() ||
      now - this.lastPassMs < MIN_PASS_INTERVAL_MS
    );
  }
  /**
   * The spaces past the soft limit, longest first. A space whose locked sections alone reach
   * the soft limit cannot be tidied under it and is skipped, and so is one the write review
   * refused at its current revision.
   */
  private targets(): readonly SpaceTidyTarget[] {
    return this.options.spaces
      .list()
      .filter((space) => spaceContextNeedsTidy(space.summary))
      .filter((space) => this.reviewRefused.get(space.id) !== space.revision)
      .filter((space) => lockedLength(space.summary) < SPACE_CONTEXT_SUMMARY_SOFT_LIMIT)
      .sort((a, b) => b.summary.length - a.summary.length)
      .slice(0, SPACES_PER_RUN);
  }
  /** One space: a model run over a work directory, then the checked write. */
  private async tidy(target: SpaceTidyTarget): Promise<TidyOutcome> {
    if (this.abort.signal.aborted) return 'stopped';
    const workDir = await mkdtemp(join(tmpdir(), 'bunny-space-tidy-'));
    try {
      await writeFile(join(workDir, SUMMARY_FILE), target.summary, 'utf8');
      const result = await this.options.model.run({
        prompt: await this.options.readPrompt(),
        briefing: briefing(target),
        tools: tidyTools(workDir),
        signal: this.abort.signal,
      });
      if (this.abort.signal.aborted) return 'stopped';
      if (result.status !== 'ok') {
        if (result.reason !== 'quota-below-20-percent' && result.reason !== 'bunny-disabled') {
          this.backOff(result.retryAtMs);
        }
        return 'stopped';
      }
      this.failures = 0;
      const summary = parseSpaceContext(await readFile(join(workDir, SUMMARY_FILE), 'utf8'));
      if (!accepted(target, summary)) {
        this.options.warn(new Error(`space tidy left ${target.id} as it was: ${summary.length}`));
        return 'left';
      }
      try {
        await this.options.spaces.publish({
          id: target.id,
          revision: target.revision,
          summary,
          nowMs: this.nowMs(),
        });
      } catch (error) {
        // A stale revision or a failed check: this space waits for the next window. A review
        // refusal waits for the summary to change, since rerunning the model would only repeat it.
        if (error instanceof WriteReviewBlockedError)
          this.reviewRefused.set(target.id, target.revision);
        this.options.warn(error);
        return 'left';
      }
      return 'published';
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
  private backOff(retryAtMs = 0): void {
    this.failures += 1;
    this.retryAtMs = Math.max(
      retryAtMs,
      this.nowMs() +
        Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(this.failures - 1, 6)),
    );
  }
}

/**
 * What a rewritten summary must satisfy before it is written: valid at all, under the soft
 * limit, shorter than what it replaces, with the locked sections untouched.
 */
function accepted(target: SpaceTidyTarget, summary: string): boolean {
  if (!summary.trim() || summary.length >= target.summary.length) return false;
  if (summary.length > SPACE_CONTEXT_SUMMARY_SOFT_LIMIT) return false;
  try {
    validateSpaceContextSummary(summary);
  } catch {
    return false;
  }
  return ALL_SPACE_CONTEXT_LOCKED_SECTIONS.every(
    (heading) =>
      spaceContextLockedSection(summary, heading) ===
      spaceContextLockedSection(target.summary, heading),
  );
}

function lockedLength(summary: string): number {
  return measureSpaceContextLockedSections(summary).totalLength;
}

/** What the model is told about this space and what it may do. */
function briefing(target: SpaceTidyTarget): string {
  if (isBunnyEnglishLocale()) {
    const sections = spaceContextSections(target.summary).map(
      (section) => section.heading || '(opening)',
    );
    const presentLocked = ALL_SPACE_CONTEXT_LOCKED_SECTIONS.filter((heading) =>
      sections.includes(heading),
    );
    const lockedToName =
      presentLocked.length > 0 ? presentLocked : SPACE_CONTEXT_LOCKED_SECTIONS_EN;
    return [
      `Item: ${target.name}`,
      `Current summary: ${target.summary.length} characters, soft limit ${SPACE_CONTEXT_SUMMARY_SOFT_LIMIT}.`,
      `Sections: ${sections.join(', ')}`,
      `Only modify ${SUMMARY_FILE}; the tidied result must be shorter than now and at most ${SPACE_CONTEXT_SUMMARY_SOFT_LIMIT} characters.`,
      `Keep verbatim: ${lockedToName.map((heading) => `"${heading}"`).join(', ')}.`,
    ].join('\n');
  }
  const sections = spaceContextSections(target.summary).map(
    (section) => section.heading || '(开头)',
  );
  return [
    `事项：${target.name}`,
    `当前 summary：${target.summary.length} 个字符，软线 ${SPACE_CONTEXT_SUMMARY_SOFT_LIMIT}。`,
    `小节：${sections.join('、')}`,
    `只改 ${SUMMARY_FILE}；整理后必须短于现在，并且不超过 ${SPACE_CONTEXT_SUMMARY_SOFT_LIMIT} 个字符。`,
    `原样保留：${SPACE_CONTEXT_LOCKED_SECTIONS.map((heading) => `「${heading}」`).join('')}这几节。`,
  ].join('\n');
}

/** The model's file tools: read and list everything, rewrite only `context.md`. */
function tidyTools(workDir: string): readonly MemoryAgentToolDefinition[] {
  const readOnly = createConsolidationWorkdirTools(workDir).filter(
    (tool) => tool.name === 'list_files' || tool.name === 'read_file',
  );
  const existing = createConsolidationWorkdirTools(workDir).find(
    (tool) => tool.name === 'write_file',
  );
  if (!existing) return readOnly;
  return [
    ...readOnly,
    {
      ...existing,
      name: 'write_file',
      description: `Overwrite ${SUMMARY_FILE} with the tidied summary. Nothing else is writable.`,
      parameters: Type.Object(
        {
          path: Type.String({ description: `Only ${SUMMARY_FILE}` }),
          content: Type.String(),
        },
        { additionalProperties: false },
      ),
      async execute(args) {
        if (args.path !== SUMMARY_FILE)
          return { text: `${SUMMARY_FILE} is the only writable file.`, isError: true };
        if (typeof args.content !== 'string')
          return { text: 'content must be a string.', isError: true };
        try {
          validateSpaceContextSummary(args.content);
        } catch (error) {
          return { text: String(error), isError: true };
        }
        await writeFile(join(workDir, SUMMARY_FILE), args.content, 'utf8');
        return { text: `Saved ${SUMMARY_FILE}` };
      },
    },
  ];
}

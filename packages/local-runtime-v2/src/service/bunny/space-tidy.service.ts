import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import {
  createConsolidationWorkdirTools,
  type MemoryAgentToolDefinition,
} from '../memory-system/index.js';
import {
  SPACE_CONTEXT_LOCKED_SECTIONS,
  SPACE_CONTEXT_SUMMARY_SOFT_LIMIT,
  parseSpaceContext,
  spaceContextLockedSection,
  spaceContextNeedsTidy,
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
    this.abort.abort();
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
    }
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
        this.backOff(result.retryAtMs);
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
  return SPACE_CONTEXT_LOCKED_SECTIONS.every(
    (heading) =>
      spaceContextLockedSection(summary, heading) ===
      spaceContextLockedSection(target.summary, heading),
  );
}

function lockedLength(summary: string): number {
  return SPACE_CONTEXT_LOCKED_SECTIONS.reduce(
    (total, heading) => total + spaceContextLockedSection(summary, heading).length,
    0,
  );
}

/** What the model is told about this space and what it may do. */
function briefing(target: SpaceTidyTarget): string {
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

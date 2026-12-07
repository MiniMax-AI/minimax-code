import type {
  WorktreeCreationProgress,
  WorktreeCreationProgressStep,
  WorktreeCreationStepKind,
  WorktreeCreationStepStatus,
} from '@mavis/shared/global-events';

/** Receives full progress snapshots; failures are swallowed by the tracker. */
export type WorktreeCreationProgressSink = (progress: WorktreeCreationProgress) => void;

/** Bounds keep every snapshot small enough for the per-connection SSE queue. */
const DEFAULT_THROTTLE_MS = 150;
const MAX_OUTPUT_LINES = 120;
const MAX_OUTPUT_CHARS = 6_000;
const MAX_LINE_CHARS = 400;

/**
 * Git translates a meter's title but not its `<title>: NN% (done/total)` shape,
 * and keeps the `remote:` prefix untranslated, so meters are matched by shape.
 * Fetch reads only local meters (receiving objects, then resolving deltas).
 */
const FETCH_PROGRESS = /^(?!remote:)[^:]+:\s+(\d{1,3})% \(\d+\/\d+\)/u;
const CHECKOUT_PROGRESS = /^[^:]+:\s+(\d{1,3})% \(\d+\/\d+\)/u;

/**
 * Terminal-like view of Git output: `\r` rewrites the current line (Git's
 * progress meter), `\n` commits it. Only a bounded tail is retained.
 */
class GitProgressOutput {
  private readonly lines: string[] = [];
  private current = '';
  private carriageReturn = false;

  write(chunk: string): void {
    for (const part of chunk.split(/(\r\n|\r|\n)/u)) {
      if (part === '\n' || part === '\r\n') {
        this.commit();
      } else if (part === '\r') {
        this.carriageReturn = true;
      } else if (part) {
        if (this.carriageReturn) {
          this.current = '';
          this.carriageReturn = false;
        }
        this.current = `${this.current}${part}`.slice(0, MAX_LINE_CHARS);
      }
    }
  }

  appendLine(line: string): void {
    this.finishLine();
    this.current = line.slice(0, MAX_LINE_CHARS);
    this.commit();
  }

  /** Ends a line left open by `\r` so the next writer starts on a new line. */
  finishLine(): void {
    if (this.current) this.commit();
    this.carriageReturn = false;
  }

  latestLine(): string {
    return this.current || this.lines.at(-1) || '';
  }

  render(): string {
    return (this.current ? [...this.lines, this.current] : this.lines).join('\n');
  }

  private commit(): void {
    this.lines.push(this.current);
    this.current = '';
    this.carriageReturn = false;
    while (this.lines.length > MAX_OUTPUT_LINES) this.lines.shift();
    let chars = this.lines.reduce((total, line) => total + line.length + 1, 0);
    while (chars > MAX_OUTPUT_CHARS && this.lines.length > 1) {
      chars -= (this.lines.shift()?.length ?? 0) + 1;
    }
  }
}

export interface WorktreeCreationProgressTracker {
  /** Upstream refresh of the base branch starts; `target` is `<remote>/<branch>`. */
  beginFetch(target: string): void;
  fetchOutput(chunk: string): void;
  endFetch(): void;
  /** Branch creation and `git worktree add` start. */
  beginCheckout(): void;
  checkoutOutput(chunk: string): void;
  complete(worktreeDir: string): void;
  fail(message: string): void;
}

interface ScheduledEmit {
  cancel(): void;
}

export interface WorktreeCreationProgressTrackerOptions {
  readonly workspace: string;
  readonly branch: string;
  readonly sink?: WorktreeCreationProgressSink;
  readonly throttleMs?: number;
  readonly nowMs?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => ScheduledEmit;
}

const NOOP_TRACKER: WorktreeCreationProgressTracker = {
  beginFetch: () => undefined,
  fetchOutput: () => undefined,
  endFetch: () => undefined,
  beginCheckout: () => undefined,
  checkoutOutput: () => undefined,
  complete: () => undefined,
  fail: () => undefined,
};

/**
 * Tracks one new-worktree creation and publishes full snapshots. Step changes
 * publish immediately; Git progress lines publish at most once per throttle
 * window, with a trailing snapshot so the latest percentage is never dropped.
 */
export function createWorktreeCreationProgressTracker(
  options: WorktreeCreationProgressTrackerOptions,
): WorktreeCreationProgressTracker {
  if (!options.sink) return NOOP_TRACKER;
  return new SnapshotTracker(options, options.sink);
}

class SnapshotTracker implements WorktreeCreationProgressTracker {
  private readonly steps: WorktreeCreationProgressStep[] = [
    { kind: 'workspace', status: 'running' },
    { kind: 'checkout', status: 'pending' },
  ];
  private readonly output = new GitProgressOutput();
  private readonly throttleMs: number;
  private readonly nowMs: () => number;
  private readonly schedule: NonNullable<WorktreeCreationProgressTrackerOptions['schedule']>;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private trailing: ScheduledEmit | undefined;
  private finished = false;

  constructor(
    private readonly options: WorktreeCreationProgressTrackerOptions,
    private readonly sink: WorktreeCreationProgressSink,
  ) {
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.nowMs = options.nowMs ?? Date.now;
    this.schedule = options.schedule ?? scheduleWithTimer;
    this.output.appendLine('[info] Starting worktree creation');
    this.emitNow();
  }

  beginFetch(target: string): void {
    if (this.finished) return;
    this.setStatus('workspace', 'completed');
    if (!this.find('fetch')) {
      this.steps.splice(this.indexOf('checkout'), 0, { kind: 'fetch', status: 'running' });
    }
    this.output.appendLine(`[info] Fetching latest changes from ${target}`);
    this.emitNow();
  }

  fetchOutput(chunk: string): void {
    this.recordOutput(chunk, 'fetch', FETCH_PROGRESS);
  }

  endFetch(): void {
    if (this.finished) return;
    this.setStatus('fetch', 'completed');
    this.output.finishLine();
    this.emitNow();
  }

  beginCheckout(): void {
    if (this.finished) return;
    this.setStatus('workspace', 'completed');
    this.setStatus('checkout', 'running');
    this.emitNow();
  }

  checkoutOutput(chunk: string): void {
    this.recordOutput(chunk, 'checkout', CHECKOUT_PROGRESS);
  }

  complete(worktreeDir: string): void {
    if (this.finished) return;
    for (const step of this.steps) this.setStatus(step.kind, 'completed');
    this.output.appendLine(`Worktree created at ${worktreeDir}`);
    this.finish();
  }

  fail(message: string): void {
    if (this.finished) return;
    const failing =
      this.steps.find((step) => step.status === 'running') ??
      this.steps.find((step) => step.status === 'pending');
    if (failing) this.setStatus(failing.kind, 'failed');
    const summary = message.split(/\r?\n/u).find((line) => line.trim()) ?? message;
    this.output.appendLine(`[error] ${summary.trim()}`);
    this.finish();
  }

  private recordOutput(chunk: string, kind: WorktreeCreationStepKind, pattern: RegExp): void {
    if (this.finished || !chunk) return;
    this.output.write(chunk);
    const step = this.find(kind);
    if (step?.status === 'running') {
      // One chunk may finish a meter line and start the next one; read every line.
      for (const line of [...chunk.split(/\r\n|\r|\n/u), this.output.latestLine()]) {
        const match = pattern.exec(line);
        const percent = match ? Number(match[1]) : Number.NaN;
        // A step may run several meters in turn (fetch: objects, then deltas);
        // the step's percentage only moves forward.
        if (percent >= 0 && percent <= 100) step.percent = Math.max(step.percent ?? 0, percent);
      }
    }
    this.emitThrottled();
  }

  private finish(): void {
    this.finished = true;
    this.emitNow();
  }

  private find(kind: WorktreeCreationStepKind): WorktreeCreationProgressStep | undefined {
    return this.steps.find((step) => step.kind === kind);
  }

  private indexOf(kind: WorktreeCreationStepKind): number {
    return this.steps.findIndex((step) => step.kind === kind);
  }

  private setStatus(kind: WorktreeCreationStepKind, status: WorktreeCreationStepStatus): void {
    const step = this.find(kind);
    if (!step) return;
    step.status = status;
    if (status !== 'running') delete step.percent;
  }

  private emitThrottled(): void {
    if (this.trailing) return;
    const waitMs = this.lastEmitAt + this.throttleMs - this.nowMs();
    if (waitMs <= 0) {
      this.emitNow();
      return;
    }
    this.trailing = this.schedule(() => {
      this.trailing = undefined;
      if (!this.finished) this.emitNow();
    }, waitMs);
  }

  private emitNow(): void {
    this.trailing?.cancel();
    this.trailing = undefined;
    this.lastEmitAt = this.nowMs();
    try {
      this.sink({
        workspace: this.options.workspace,
        branch: this.options.branch,
        steps: this.steps.map((step) => ({ ...step })),
        output: this.output.render(),
      });
    } catch {
      // Progress is advisory; worktree creation must not depend on observers.
    }
  }
}

function scheduleWithTimer(callback: () => void, delayMs: number): ScheduledEmit {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

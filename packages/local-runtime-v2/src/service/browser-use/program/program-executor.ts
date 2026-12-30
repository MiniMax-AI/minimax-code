import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import type { ToolResult, ToolResultContent } from '@mavis/agent-core/tools';
import {
  BROWSER_PROGRAM_INPUT_OPS,
  BROWSER_PROGRAM_MAX_INPUT_OPS,
  BROWSER_PROGRAM_MAX_OPS,
  type BrowserProgramOpOutcome,
  type BrowserProgramRunner,
  type BrowserProgramRunRequest,
} from '@mavis/agent-tools/desktop';

import {
  browserProgramStep,
  browserProgramToolResult,
  type BrowserProgramReport,
  type BrowserProgramStateNotSaved,
  type BrowserProgramStep,
} from './program-result.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import { logger } from '../../../infra/logging/logger.js';
import { resolveBrowserProgramWorkerPath } from './guest/worker-path.js';
import { BROWSER_PROGRAM_STATE_MAX_BYTES, type BrowserProgramStateStore } from './state-store.js';
import type {
  BrowserProgramDoneMessage,
  BrowserProgramFailure,
  BrowserProgramInboundMessage,
  BrowserProgramOutboundMessage,
} from './worker-protocol.js';

/** Guest heap; a program that needs more should return a summary instead. */
const MAX_GUEST_HEAP_BYTES = 64 * 1024 * 1024;
const MAX_CONSOLE_BYTES = 16 * 1024;
/** After the deadline the Worker is ended even if the guest has not noticed. */
const TERMINATE_GRACE_MS = 1_000;
/** Ops refused past the op limit (or after a takeover) before the program is stopped outright. */
const MAX_REFUSED_OPS = 20;
/**
 * How long ops still running when the program ends may take to answer (an
 * aborted write reports its outcome); as Browser Core's INFLIGHT_SETTLE_MS.
 */
const OP_SETTLE_MS = 1_500;
/** Codes after which the page is not the one the program reasoned about. */
const STOPPING_CODES: Readonly<Record<string, true>> = {
  BROWSER_CONTROL_DISABLED: true,
  BROWSER_SESSION_POISONED: true,
};

/** The end-of-program input release, after the program's own signal is gone. */
const RELEASE_TIMEOUT_MS = 5_000;

/** The Worker as the executor uses it; tests pass a fake. */
export interface BrowserProgramWorker {
  postMessage(message: BrowserProgramInboundMessage): void;
  on(event: 'message', listener: (message: BrowserProgramOutboundMessage) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  terminate(): Promise<number>;
}

export interface BrowserProgramExecutorOptions {
  readonly stateStore: BrowserProgramStateStore;
  /** Test seam; production runs `browser-program-worker.js` beside this module. */
  readonly createWorker?: () => BrowserProgramWorker;
  readonly maxOps?: number;
  readonly maxInputOps?: number;
}

/**
 * Runs Browser programs: one Worker with a fresh QuickJS runtime per program,
 * the host side of every page operation, the limits (time, guest heap, page
 * operations) and `state` between programs. A limit ends the Worker.
 */
export function createBrowserProgramExecutor(
  options: BrowserProgramExecutorOptions,
): BrowserProgramRunner {
  const maxOps = options.maxOps ?? BROWSER_PROGRAM_MAX_OPS;
  const maxInputOps = options.maxInputOps ?? BROWSER_PROGRAM_MAX_INPUT_OPS;
  const createWorker =
    options.createWorker ??
    (() =>
      new Worker(
        resolveBrowserProgramWorkerPath(fileURLToPath(import.meta.url)),
      ) as BrowserProgramWorker);
  const limits: BrowserProgramLimits = { createWorker, maxOps, maxInputOps };
  return { run: (request) => new BrowserProgramRun(request, options.stateStore, limits).run() };
}

interface BrowserProgramLimits {
  readonly createWorker: () => BrowserProgramWorker;
  readonly maxOps: number;
  /** Keyboard and mouse ops (BROWSER_PROGRAM_INPUT_OPS) count against this limit instead. */
  readonly maxInputOps: number;
}

/** What the guest's `done` message (or its absence) says about the program. */
interface GuestReport {
  readonly ok: boolean;
  readonly valueJson?: string;
  readonly failure?: BrowserProgramFailure;
  readonly opRoundTripMs: number;
}

function guestReport(message: BrowserProgramDoneMessage | undefined): GuestReport {
  if (!message) return { ok: false, opRoundTripMs: 0 };
  if (!message.ok) {
    return { ok: false, failure: message.error, opRoundTripMs: message.opRoundTripMs };
  }
  return {
    ok: true,
    ...(message.valueJson === undefined ? {} : { valueJson: message.valueJson }),
    opRoundTripMs: message.opRoundTripMs,
  };
}

/** The op the guest library sent; it builds every op as a plain object literal. */
function parseOp(opJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(opJson);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

function errorMessage(error: unknown): string | undefined {
  return error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
    ? error.message
    : undefined;
}

/** The stop of a program whose page is no longer the one it reasoned about. */
function stoppingFailure(
  step: BrowserProgramStep,
  result: Readonly<Record<string, unknown>>,
): { readonly failure: BrowserProgramFailure; readonly note: string } | undefined {
  if (!step.code || STOPPING_CODES[step.code] !== true) return undefined;
  const message = errorMessage(result.error) ?? step.code;
  return {
    failure: { kind: 'browser', name: 'BrowserError', code: step.code, message },
    note: `The Browser program was stopped: ${message} What it knew about the page may be out of date, and its state was not saved. Read the page again in a new program before any write.`,
  };
}

/** One program: its Worker, the host side of its ops, its limits and its report. */
class BrowserProgramRun {
  private readonly startedAt = performance.now();
  private readonly steps: BrowserProgramStep[] = [];
  private readonly media: ToolResultContent[] = [];
  private readonly opController = new AbortController();
  private readonly initialStateJson: string | undefined;
  /** Why the state this program started with is empty: the last one could not be saved. */
  private readonly initialStateNotSaved: string | undefined;
  private readonly worker: BrowserProgramWorker;
  private opMs = 0;
  private opsStarted = 0;
  private inputOpsStarted = 0;
  /** Tabs a keyDown or mouseDown reached: their held input is lifted when the program ends. */
  private readonly holdingTabs = new Set<number>();
  /** What the end-of-program release lifted, and why a release failed. */
  private readonly autoReleased: string[] = [];
  private releaseNote: string | undefined;
  /** Ops that started and have no step yet: still running, or failed in the host. */
  private readonly unfinishedOps = new Set<{ readonly op: string }>();
  /** The host side of each op the guest sent, awaited briefly when the program ends. */
  private readonly opTasks = new Set<Promise<void>>();
  private refusedOps = 0;
  /** The user took over the Browser: later ops are refused without reaching it. */
  private takeover: { readonly message: string; refused: number } | undefined;
  private consoleText = '';
  private consoleBytes = 0;
  private consoleTruncated = false;
  private stopNote: string | undefined;
  private hostFailure: BrowserProgramFailure | undefined;
  private settled = false;
  private resolveDone: ((message: BrowserProgramDoneMessage | undefined) => void) | undefined;
  private readonly done = new Promise<BrowserProgramDoneMessage | undefined>((resolve) => {
    this.resolveDone = resolve;
  });

  constructor(
    private readonly request: BrowserProgramRunRequest,
    private readonly stateStore: BrowserProgramStateStore,
    private readonly limits: BrowserProgramLimits,
  ) {
    const stored = stateStore.read(request.ctx.sessionId);
    this.initialStateJson = stored.json;
    this.initialStateNotSaved = stored.notSaved;
    this.worker = limits.createWorker();
  }

  async run(): Promise<ToolResult> {
    const { request, worker } = this;
    const timer = setTimeout(
      () => this.stop({ kind: 'timeout', name: 'TimeoutError', message: 'time limit' }),
      request.timeoutMs + TERMINATE_GRACE_MS,
    );
    const onAbort = (): void =>
      this.stop(
        { kind: 'guest', name: 'AbortError', message: 'The program was cancelled.' },
        'The program was cancelled.',
      );
    request.signal?.addEventListener('abort', onAbort, { once: true });
    // A signal that is already aborted never fires its listener.
    if (request.signal?.aborted) onAbort();
    worker.on('message', (message) => this.onMessage(message));
    worker.on('error', (error) =>
      this.stop({
        kind: 'guest',
        name: 'Error',
        message: `The program runtime crashed: ${error.message}`,
      }),
    );
    worker.on('exit', () =>
      this.stop({
        kind: 'guest',
        name: 'Error',
        message: 'The program runtime exited unexpectedly.',
      }),
    );
    worker.postMessage({
      type: 'start',
      code: request.code,
      ...(request.argJson === undefined ? {} : { argJson: request.argJson }),
      ...(this.initialStateJson === undefined ? {} : { initialStateJson: this.initialStateJson }),
      maxHeapBytes: MAX_GUEST_HEAP_BYTES,
      deadlineAt: Date.now() + request.timeoutMs,
    });

    const message = await this.done;
    if (message?.disposeFailure !== undefined) {
      // The result stands (program-runtime.ts dispose); only the reason is kept.
      logger.warn(
        {
          session_id: request.ctx.sessionId,
          turn_id: request.ctx.turnId,
          message: message.disposeFailure,
        },
        'browser.program.runtime_dispose_failed',
      );
    }
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', onAbort);
    this.opController.abort();
    try {
      await worker.terminate();
    } catch {
      // The Worker is already gone.
    }
    await this.settleRunningOps();
    await this.releaseHeldInput();
    return this.report(message);
  }

  /**
   * Keys and buttons the program left down are lifted on every end (return,
   * error, time limit, cancel, crash), on a budget of their own: the program's
   * signal is already aborted. A page that still holds input afterwards is
   * reported; Browser Core retries the release on its recovered connection.
   */
  private async releaseHeldInput(): Promise<void> {
    const tabs = [...this.holdingTabs];
    for (const tabId of tabs) await this.releaseTab(tabId, tabs.length > 1);
  }

  private async releaseTab(tabId: number, nameTab: boolean): Promise<void> {
    let result: BrowserProgramOpOutcome['result'];
    try {
      ({ result } = await this.request.runOp(
        { op: 'releaseInput', tabId },
        AbortSignal.timeout(RELEASE_TIMEOUT_MS),
      ));
    } catch (error) {
      result = { ok: false, error: { message: errorMessage(error) ?? String(error) } };
    }
    if (result.ok !== true) {
      this.releaseNote ??= `Keys or mouse buttons the program held on tab ${tabId} could not be released (${errorMessage(result.error) ?? 'no answer'}): read the page before more input.`;
      return;
    }
    const released = releasedNames(result.value);
    this.autoReleased.push(...released.map((name) => (nameTab ? `${name} (tab ${tabId})` : name)));
  }

  /**
   * Ops still running when the program ended answer the abort (Browser Core
   * records an interrupted write's outcome); the report waits a moment for
   * them, and lists the ones that never answer as unfinished.
   */
  private async settleRunningOps(): Promise<void> {
    if (this.opTasks.size === 0) return;
    // The package's lib target has no Promise.withResolvers.
    let stopWaiting = (): void => undefined;
    const capped = new Promise<void>((resolve) => {
      stopWaiting = resolve;
    });
    const timer = setTimeout(stopWaiting, OP_SETTLE_MS);
    await Promise.race([Promise.all([...this.opTasks]), capped]);
    clearTimeout(timer);
  }

  /** The first end wins: a `done`, a limit, a cancel, or the Worker going away. */
  private finish(message: BrowserProgramDoneMessage | undefined): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveDone?.(message);
  }

  /** Ends the program from the host; the Worker's exit after its own `done` is not a failure. */
  private stop(failure: BrowserProgramFailure, note?: string): void {
    if (this.settled) return;
    this.hostFailure ??= failure;
    this.stopNote ??= note;
    this.opController.abort();
    this.finish(undefined);
  }

  private onMessage(message: BrowserProgramOutboundMessage): void {
    if (message.type === 'op') {
      const task = this.handleOp(message.id, message.opJson);
      this.opTasks.add(task);
      settleInBackground(
        (async () => {
          try {
            await task;
          } finally {
            this.opTasks.delete(task);
          }
        })(),
      );
      return;
    }
    if (message.type === 'console') {
      this.appendConsole(message.line);
      return;
    }
    this.finish(message);
  }

  private appendConsole(text: string): void {
    if (this.consoleTruncated) return;
    const line = `${text}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (this.consoleBytes + bytes > MAX_CONSOLE_BYTES) {
      this.consoleTruncated = true;
      return;
    }
    this.consoleBytes += bytes;
    this.consoleText += line;
  }

  private async handleOp(id: number, opJson: string): Promise<void> {
    try {
      await this.runOp(id, opJson);
    } catch (error) {
      this.stop({
        kind: 'guest',
        name: 'Error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runOp(id: number, opJson: string): Promise<void> {
    const op = parseOp(opJson);
    const name = typeof op.op === 'string' ? op.op : 'unknown';
    if (!this.admit(id, op, name)) return;
    const running = { op: name };
    this.unfinishedOps.add(running);
    const outcome = await this.request.runOp(op, this.opController.signal);
    this.unfinishedOps.delete(running);
    const step = browserProgramStep(name, outcome.result, op);
    this.steps.push(step);
    this.opMs += step.durationMs;
    if (outcome.media) this.media.push(...outcome.media);
    const stopping = stoppingFailure(step, outcome.result);
    if (stopping) {
      this.stop(stopping.failure, stopping.note);
      return;
    }
    if (step.code === 'BROWSER_USER_TAKEOVER') this.noteTakeover(outcome.result);
    if (this.settled) return;
    this.worker.postMessage({ type: 'op_result', id, resultJson: JSON.stringify(outcome.result) });
  }

  /** As past the op limit: the program can still save its state and end. */
  private refuseAfterTakeover(
    id: number,
    takeover: { readonly message: string; refused: number },
  ): void {
    if (this.settled) return;
    takeover.refused += 1;
    const failure: BrowserProgramFailure = {
      kind: 'browser',
      name: 'BrowserError',
      code: 'BROWSER_USER_TAKEOVER',
      message: takeover.message,
    };
    if (takeover.refused > MAX_REFUSED_OPS) {
      this.stop(
        this.hostFailure ?? failure,
        'The program kept calling the page after the user took over the Browser and was stopped; its state was not saved.',
      );
      return;
    }
    this.postRefusal(id, 'BROWSER_USER_TAKEOVER', takeover.message);
  }

  /**
   * Refused inside the program, which can still save its progress in state
   * and end; one that keeps calling the page is stopped.
   */
  private refusePastOpLimit(id: number, input: boolean): void {
    if (this.settled) return;
    const limit = input
      ? `${this.limits.maxInputOps} input operations (keyboard and mouse down, up, move, wheel)`
      : `${this.limits.maxOps} page operations`;
    this.refusedOps += 1;
    const message = `BROWSER_OP_LIMIT: the program ran ${limit}; no more run in this program.`;
    this.hostFailure ??= {
      kind: 'browser',
      name: 'BrowserError',
      code: 'BROWSER_OP_LIMIT',
      message,
    };
    if (this.refusedOps > MAX_REFUSED_OPS) {
      this.stop(
        this.hostFailure,
        `The program kept calling the page after its limit of ${limit} and was stopped; its state was not saved.`,
      );
      return;
    }
    this.postRefusal(id, 'BROWSER_OP_LIMIT', message);
  }

  private postRefusal(id: number, code: string, message: string): void {
    this.worker.postMessage({
      type: 'op_result',
      id,
      resultJson: JSON.stringify({ ok: false, error: { code, message } }),
    });
  }

  /**
   * The user has the Browser: the run fails, but the program still ends on its
   * own (its state is saved) and no later op reaches the page.
   */
  private noteTakeover(result: Readonly<Record<string, unknown>>): void {
    if (this.takeover) return;
    const message = errorMessage(result.error) ?? 'BROWSER_USER_TAKEOVER';
    this.takeover = { message, refused: 0 };
    this.hostFailure ??= {
      kind: 'browser',
      name: 'BrowserError',
      code: 'BROWSER_USER_TAKEOVER',
      message,
    };
  }

  /**
   * Whether an op may start: not after a takeover, within its limit (keyboard
   * and mouse ops have their own), and not after the program ended. An op that
   * starts is counted then, so ops that overlap cannot pass a limit together.
   */
  private admit(id: number, op: Readonly<Record<string, unknown>>, name: string): boolean {
    if (this.takeover) {
      this.refuseAfterTakeover(id, this.takeover);
      return false;
    }
    const input = BROWSER_PROGRAM_INPUT_OPS[name] === true;
    const started = input ? this.inputOpsStarted : this.opsStarted;
    if (started >= (input ? this.limits.maxInputOps : this.limits.maxOps)) {
      this.refusePastOpLimit(id, input);
      return false;
    }
    // An op the guest sent as the program ended starts nothing.
    if (this.settled) return false;
    if (input) this.inputOpsStarted += 1;
    else this.opsStarted += 1;
    // Before it runs: a press that ends in a timeout may still have landed.
    if ((name === 'keyDown' || name === 'mouseDown') && typeof op.tabId === 'number') {
      this.holdingTabs.add(op.tabId);
    }
    return true;
  }

  /** What the end-of-program release lifted, or why it could not. */
  private releaseFields(): { autoReleased?: readonly string[]; releaseNote?: string } {
    return {
      ...(this.autoReleased.length > 0 ? { autoReleased: this.autoReleased } : {}),
      ...(this.releaseNote ? { releaseNote: this.releaseNote } : {}),
    };
  }

  private report(message: BrowserProgramDoneMessage | undefined): ToolResult {
    const guest = guestReport(message);
    const state = this.saveState(message);
    const failure = this.hostFailure ?? guest.failure;
    return browserProgramToolResult({
      ok: this.hostFailure === undefined && guest.ok,
      ...(guest.valueJson === undefined ? {} : { valueJson: guest.valueJson }),
      ...(failure ? { failure } : {}),
      ...(this.stopNote ? { stopNote: this.stopNote } : {}),
      // A copy: an op that answers after the report must not change it.
      steps: [...this.steps],
      unfinishedOps: [...this.unfinishedOps].map(({ op }) => op),
      refusedOps: this.refusedOps,
      opLimit: this.limits.maxOps,
      inputOpLimit: this.limits.maxInputOps,
      timeoutMs: this.request.timeoutMs,
      wallMs: performance.now() - this.startedAt,
      opMs: this.opMs,
      opRoundTripMs: guest.opRoundTripMs,
      console: this.consoleText.trimEnd(),
      consoleTruncated: this.consoleTruncated,
      ...state,
      ...this.releaseFields(),
      media: this.media,
    });
  }

  /** Saves the program's `state` (a stopped program saves none) and says what the result tells. */
  private saveState(
    message: BrowserProgramDoneMessage | undefined,
  ): Pick<BrowserProgramReport, 'stateNote' | 'stateNotSaved'> {
    const saved =
      message && !this.stopNote
        ? saveState(this.stateStore, this.request.ctx.sessionId, message, this.initialStateJson)
        : undefined;
    // The empty state this program started with was reported; a program that left it empty does
    // not report it again.
    if (this.initialStateNotSaved !== undefined && saved?.unchanged === true) {
      this.stateStore.clearSession(this.request.ctx.sessionId);
    }
    const stateNote = [
      this.initialStateNotSaved === undefined
        ? undefined
        : `state started empty: the previous program's state was not saved (${this.initialStateNotSaved}).`,
      saved?.notSaved?.note,
    ]
      .filter((note): note is string => note !== undefined)
      .join('\n');
    return {
      ...(stateNote ? { stateNote } : {}),
      ...(saved?.notSaved ? { stateNotSaved: saved.notSaved.details } : {}),
    };
  }
}

/** The key codes and `mouse:<button>` names a `releaseInput` op reports. */
function releasedNames(value: unknown): string[] {
  if (!value || typeof value !== 'object' || !('released' in value)) return [];
  const { released } = value;
  return Array.isArray(released)
    ? released.filter((name): name is string => typeof name === 'string')
    : [];
}

interface StateSave {
  /** The program left `state` as it found it. */
  readonly unchanged?: true;
  readonly notSaved?: { readonly note: string; readonly details: BrowserProgramStateNotSaved };
}

/**
 * Saves the program's `state`. A state that cannot be saved (too large, or not JSON) empties the
 * stored one, so the next program never reads an earlier value as if it were this one.
 */
function saveState(
  store: BrowserProgramStateStore,
  sessionId: string,
  message: BrowserProgramDoneMessage,
  initialStateJson: string | undefined,
): StateSave {
  const capture = message.state;
  if (!capture) return {};
  let details: BrowserProgramStateNotSaved;
  if (capture.error !== undefined) {
    details = { reason: capture.error };
  } else if (capture.json === (initialStateJson ?? '{}')) {
    return { unchanged: true };
  } else {
    const bytes = Buffer.byteLength(capture.json, 'utf8');
    if (bytes <= BROWSER_PROGRAM_STATE_MAX_BYTES) {
      store.write(sessionId, capture.json);
      return {};
    }
    details = {
      reason: `it is ${bytes} bytes, over the ${BROWSER_PROGRAM_STATE_MAX_BYTES}-byte limit`,
      bytes,
      limitBytes: BROWSER_PROGRAM_STATE_MAX_BYTES,
    };
  }
  store.drop(sessionId, details.reason);
  return {
    notSaved: {
      note: `state was not saved: ${details.reason}. The next program starts with an empty state; keep only what it needs in state.`,
      details,
    },
  };
}

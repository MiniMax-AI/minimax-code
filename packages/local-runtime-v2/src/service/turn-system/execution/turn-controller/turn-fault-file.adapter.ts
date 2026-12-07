import { readFile, rename, writeFile } from 'node:fs/promises';

/**
 * Verification-only Turn fault rules, written by the verification tooling into
 * an instance's data dir and named by config `diagnostics.turnFaultFile`.
 *
 * File shape: `{ "rules": [{ "id", "kind", "session", "remaining", "fired",
 * "addedAt", "note"?, "lastFired"?, "released"?, "lateText"? }] }`. `session`
 * is a Session id or `any`. The first matching rule with `remaining > 0` fires
 * once per Turn: its counts are written back, then the Turn waits, after it is
 * registered and before anything reaches history.
 *
 * - `hold-before-history` waits until the Turn is aborted (at most five
 *   minutes, then it goes on normally).
 * - `hold-ignore-abort` waits without answering a stop, until the rule is
 *   released (`released: true` written into the file) or the same cap passes.
 *   Once released the Turn writes late output (an assistant message carrying
 *   `lateText` with a tool call, and its result) on its own history path, so a
 *   check can see that a Turn ended by force writes nothing (Bunny context
 *   reset spec 3.2).
 */
type TurnFaultKind = 'hold-before-history' | 'hold-ignore-abort';

const TURN_FAULT_KINDS: ReadonlySet<string> = new Set<TurnFaultKind>([
  'hold-before-history',
  'hold-ignore-abort',
]);

/** A hold that is never aborted or released ends here and the Turn goes on. */
export const TURN_FAULT_HOLD_CAP_MS = 300_000;
/** How often a `hold-ignore-abort` hold reads the file for its release. */
const RELEASE_POLL_MS = 200;
/** The late assistant text of a released `hold-ignore-abort` rule without its own. */
const TURN_FAULT_LATE_TEXT = 'TURN-FAULT-LATE';

/** What a released `hold-ignore-abort` hold has the Turn write. */
interface TurnFaultLateOutput {
  readonly lateText: string;
}

export interface TurnFaultPort {
  /**
   * Resolves once the Turn may write history: no rule fired, it was aborted,
   * a `hold-ignore-abort` rule was released (with the late output to write),
   * or the cap passed.
   */
  holdBeforeHistory(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly signal: AbortSignal;
  }): Promise<TurnFaultLateOutput | undefined>;
}

export interface TurnFaultFileOptions {
  /** Read at every Turn; undefined keeps the port inert without touching the disk. */
  readonly filePath: () => string | undefined;
  readonly nowMs?: () => number;
  readonly holdCapMs?: number;
  readonly releasePollMs?: number;
  readonly onError?: (error: unknown) => void;
}

interface TurnFaultRule {
  readonly kind?: unknown;
  readonly session?: unknown;
  readonly remaining?: unknown;
  readonly fired?: unknown;
  readonly [key: string]: unknown;
}

interface FaultDocument {
  readonly rules?: unknown;
  readonly [key: string]: unknown;
}

export function createTurnFaultFilePort(options: TurnFaultFileOptions): TurnFaultPort {
  let tail: Promise<void> = Promise.resolve();
  const consume = async (sessionId: string): Promise<FiredRule | undefined> => {
    const filePath = options.filePath();
    if (!filePath) return undefined;
    // Serialize in-process consumers so one rule count is never spent twice.
    const previous = tail;
    let release!: () => void;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      return await consumeRule(filePath, sessionId, options);
    } finally {
      release();
    }
  };
  return {
    holdBeforeHistory: async ({ sessionId, signal }) => {
      if (signal.aborted) return undefined;
      const fired = await consume(sessionId);
      if (!fired) return undefined;
      const capMs = options.holdCapMs ?? TURN_FAULT_HOLD_CAP_MS;
      if (fired.kind !== 'hold-ignore-abort') {
        await waitForAbort(signal, capMs);
        return undefined;
      }
      const released = await waitForRelease(fired, options, capMs);
      return released ? { lateText: fired.lateText ?? TURN_FAULT_LATE_TEXT } : undefined;
    },
  };
}

interface FiredRule {
  readonly filePath: string;
  readonly id: unknown;
  readonly kind: TurnFaultKind;
  readonly lateText?: string;
}

async function consumeRule(
  filePath: string,
  sessionId: string,
  options: TurnFaultFileOptions,
): Promise<FiredRule | undefined> {
  const document = await readDocument(filePath, options);
  const rules = Array.isArray(document?.rules) ? (document.rules as TurnFaultRule[]) : [];
  const index = rules.findIndex((rule) => matches(rule, sessionId));
  const rule = rules[index];
  if (!document || !rule) return undefined;
  const nextRules = [...rules];
  nextRules[index] = {
    ...rule,
    remaining: (rule.remaining as number) - 1,
    fired: (typeof rule.fired === 'number' ? rule.fired : 0) + 1,
    lastFired: (options.nowMs ?? Date.now)(),
  };
  // A rule whose count cannot be written back must not fire, or it would fire forever.
  if (!(await writeDocument(filePath, { ...document, rules: nextRules }, options)))
    return undefined;
  return {
    filePath,
    id: rule.id,
    kind: rule.kind as TurnFaultKind,
    ...(typeof rule.lateText === 'string' ? { lateText: rule.lateText } : {}),
  };
}

/** Polls the file until the rule says `released`; false when the cap passes first. */
async function waitForRelease(
  fired: FiredRule,
  options: TurnFaultFileOptions,
  capMs: number,
): Promise<boolean> {
  const nowMs = options.nowMs ?? Date.now;
  const deadline = nowMs() + capMs;
  const pollMs = options.releasePollMs ?? RELEASE_POLL_MS;
  while (nowMs() < deadline) {
    const document = await readDocument(fired.filePath, options);
    const rules = Array.isArray(document?.rules) ? (document.rules as TurnFaultRule[]) : [];
    if (rules.some((rule) => rule.id === fired.id && rule.released === true)) return true;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return false;
}

function waitForAbort(signal: AbortSignal, capMs: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, capMs);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function readDocument(
  filePath: string,
  options: TurnFaultFileOptions,
): Promise<FaultDocument | undefined> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as FaultDocument;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') options.onError?.(error);
    return undefined;
  }
}

async function writeDocument(
  filePath: string,
  document: FaultDocument,
  options: TurnFaultFileOptions,
): Promise<boolean> {
  try {
    const temporary = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`);
    await rename(temporary, filePath);
    return true;
  } catch (error) {
    options.onError?.(error);
    return false;
  }
}

function matches(rule: TurnFaultRule, sessionId: string): boolean {
  return (
    typeof rule.kind === 'string' &&
    TURN_FAULT_KINDS.has(rule.kind) &&
    typeof rule.remaining === 'number' &&
    rule.remaining > 0 &&
    (rule.session === 'any' || rule.session === sessionId)
  );
}

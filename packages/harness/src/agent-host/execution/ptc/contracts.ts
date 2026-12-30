// Type-only on purpose: the packaged QuickJS Worker loads this module from
// app.asar.unpacked, where @mavis/agent-core is not unpacked, so a value
// import here breaks every run_code in the desktop build.
import type {
  PtcExecutionDetails as AgentCorePtcExecutionDetails,
  PtcRetainedFact as AgentCorePtcRetainedFact,
  PtcTaskOutputReadRecord as AgentCorePtcTaskOutputReadRecord,
  PtcToolCallRecord as AgentCorePtcToolCallRecord,
  ToolResultContent,
} from '@mavis/agent-core/tools';

/**
 * The PTC child tool whose settled results the host reads to record a save.
 * Kept equal to `SAVE_PTC_SCRIPT_NAME` in `@mavis/agent-tools`
 * (desktop/ptc-script-save.ts): the Worker and the orchestration core may not
 * import that package, so the name is spelled out on both sides.
 */
export const PTC_SCRIPT_SAVE_TOOL_NAME = 'save_run_code_script';

/**
 * One line: control characters and newlines become spaces and runs of
 * whitespace collapse. Same rule as `ptcScriptSingleLine` in
 * `@mavis/agent-tools` (desktop/ptc-script-text.ts), repeated here for the same
 * reason as the tool name above.
 */
export function ptcScriptDescriptionText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Whether a `run_code` call runs a saved script, and which one. Two places
 * decide this — the arguments expander and the metric's `source` label — so the
 * rule lives here and both read it, rather than each trimming a `path` of its
 * own and drifting apart.
 *
 * `path: null`, `path: ""` and a blank `path` are how a model writes
 * "no path": the call runs its own program, exactly as if `path` had been left
 * out. A `path` of any other type is a malformed call, which the expander
 * refuses and the metric counts as its own code. Arguments that are not an
 * object carry no path at all. The path is trimmed, because that is what the
 * entry program imports.
 */
export type PtcScriptInvocation =
  | { readonly kind: 'inline' }
  | { readonly kind: 'script'; readonly path: string }
  | { readonly kind: 'invalid'; readonly value: unknown };

export function ptcScriptInvocation(args: unknown): PtcScriptInvocation {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { kind: 'inline' };
  const value = (args as Record<string, unknown>).path;
  if (value === undefined || value === null) return { kind: 'inline' };
  if (typeof value !== 'string') return { kind: 'invalid', value };
  const path = value.trim();
  return path === '' ? { kind: 'inline' } : { kind: 'script', path };
}

/**
 * Directories `import()` may read, resolved by the host before the program
 * starts. `project` is absent on the default workspace (no project-level
 * scripts there), and `skills` are the configured skill roots. Structurally
 * identical to `PtcScriptRoots` in `@mavis/agent-tools`, which owns the
 * implementation that fills it in.
 */
export interface PtcScriptRoots {
  readonly project?: string;
  readonly user: string;
  readonly skills: readonly string[];
  readonly homeDir: string;
  /** Where a relative specifier in the program or in `run_code`'s `path` resolves. */
  readonly workspaceDir: string;
}

/** Which allowed directory a loaded script came from. */
export type PtcScriptScope = 'project' | 'user' | 'skill';

export const PTC_LIMITS = {
  // Program source length is deliberately not budgeted: nothing here refuses a
  // call for how long its code is. The heap, compute, wall clock and bridge
  // limits below are what bound a program.
  maxHeapBytes: 64 * 1024 * 1024,
  maxComputeMs: 1_000,
  // Default only. run_code passes the time left until the Agent Core batch
  // deadline (raised by timeout_ms), the same deadline that refuses late
  // child calls, so the guest never outlives or undercuts that cutoff.
  // Agent Core's PTC_DEFAULT_WALL_CLOCK_MS, copied rather than imported (see
  // the import above); contracts.test.ts keeps the two equal.
  maxWallClockMs: 120_000,
  shutdownGraceMs: 5_000,
  // Every admitted call counts, failed ones included. Calls past the limit are
  // refused with PTC_TOOL_CALL_LIMIT_EXCEEDED instead of stopping the program.
  maxToolCalls: 100,
  // Parallel tools only; a sequential (writing) tool still runs alone.
  maxConcurrentToolCalls: 16,
  // One serialized message: a child result, a call's arguments, the return
  // value the host parses. Child results are no longer cut to the model caps
  // (agent-tools isPtcChildCall), so 8 MiB became 16 MiB: a result carries its
  // content twice (output and data), so this is about 8 MiB of real content.
  // Measured 2026-10-28: a 64 MiB guest heap holds 16 MiB mixed-language
  // results passed in by the host. A larger child result fails only that call
  // (PTC_RESULT_TOO_LARGE); the program continues.
  maxBridgeMessageBytes: 16 * 1024 * 1024,
  // Results sent to the Worker it has not taken yet; raised with the message
  // limit so one 16 MiB result does not use up the whole allowance. A result
  // that would bring the total over it fails only that call
  // (PTC_RESULT_TOO_LARGE, ptcUnconsumedResultsTooLargeFailure); the program
  // continues and the failed result is not counted.
  maxBridgeResultBytes: 32 * 1024 * 1024,
  maxOuterResultBytes: 64 * 1024,
  // console.* output shown in the outer result; the rest is cut with a note.
  maxConsoleBytes: 16 * 1024,
} as const;

/**
 * When a completed program's own running time is worth telling the model
 * about: it ran at least `minElapsedMs`, and it used at least `ratioOfLimit`
 * of the timeout it was given. Anything quicker stays silent, so the common
 * call adds no line to the result.
 */
export const PTC_SLOW_CALL_NOTICE = { minElapsedMs: 60_000, ratioOfLimit: 0.5 } as const;

/** Host-enumerated guest error code for a call refused by the per-program call budget. */
const PTC_TOOL_CALL_LIMIT_EXCEEDED = 'PTC_TOOL_CALL_LIMIT_EXCEEDED';

/**
 * Host-enumerated guest error code for a child whose result is larger than
 * `maxBridgeMessageBytes`, or would bring the results the Worker has not
 * taken yet over `maxBridgeResultBytes`. The tool ran; only its result is
 * not delivered.
 */
export const PTC_RESULT_TOO_LARGE = 'PTC_RESULT_TOO_LARGE';

/**
 * Guest result for a child whose serialized result exceeds the per-message
 * bridge limit. Only this call fails, so the program can narrow the
 * arguments and call again. Same shape as ptcToolCallLimitRefusal.
 */
export function ptcResultTooLargeFailure(toolCallId: string, bytes: number, limit: number) {
  return {
    status: 'failed',
    isError: true,
    data: {},
    truncation: { truncated: 'unknown' },
    error: {
      code: PTC_RESULT_TOO_LARGE,
      message: `PTC child result is ${bytes} bytes, over the ${limit}-byte per-call limit, so it was not delivered; the tool itself ran. Narrow the arguments and retry.`,
      toolCallId,
    },
  } as const;
}

/**
 * Guest result for a child whose result fits one message but would bring the
 * results the Worker has not taken yet over `maxBridgeResultBytes` (parallel
 * large calls while the guest is busy). Only this call fails; the program can
 * run fewer calls at once and retry. Same shape as ptcResultTooLargeFailure.
 */
export function ptcUnconsumedResultsTooLargeFailure(
  toolCallId: string,
  bytes: number,
  pendingBytes: number,
  limit: number,
) {
  return {
    ...ptcResultTooLargeFailure(toolCallId, bytes, limit),
    error: {
      code: PTC_RESULT_TOO_LARGE,
      message: `PTC child result is ${bytes} bytes; with ${pendingBytes} bytes of earlier results the program has not taken yet, the total would exceed the ${limit}-byte limit, so it was not delivered; the tool itself ran. Run fewer large calls in parallel or read in smaller batches, then retry.`,
      toolCallId,
    },
  } as const;
}

/**
 * Guest result for a call refused by the call budget. The call never reached a
 * tool, so it has no child record; `toolCallId` is the guest request id. The
 * refusal happens before the tool is looked up, so it cannot tell a native
 * tool from an MCP one and always carries the empty data of a call that did
 * not run.
 */
export function ptcToolCallLimitRefusal(requestId: string, maxToolCalls: number) {
  return {
    status: 'failed',
    isError: true,
    data: {},
    truncation: { truncated: 'unknown' },
    error: {
      code: PTC_TOOL_CALL_LIMIT_EXCEEDED,
      message: `PTC refused this call after reaching the ${maxToolCalls}-call limit; it was not executed.`,
      toolCallId: requestId,
    },
  } as const;
}

export interface PtcLimits {
  readonly maxHeapBytes: number;
  readonly maxComputeMs: number;
  readonly maxWallClockMs: number;
  readonly shutdownGraceMs: number;
  readonly maxToolCalls: number;
  readonly maxConcurrentToolCalls: number;
  readonly maxBridgeMessageBytes: number;
  readonly maxBridgeResultBytes: number;
  readonly maxOuterResultBytes: number;
  readonly maxConsoleBytes: number;
}

export type PtcToolExecutionMode = 'parallel' | 'sequential';

export interface PtcToolDescriptor {
  readonly name: string;
  readonly executionMode?: PtcToolExecutionMode;
}

export interface PtcToolCall {
  readonly requestId: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}

/**
 * The pipeline owns the actual execution and projects only guest-safe data
 * here. Retained facts remain host-owned even when guest code drops a result.
 */
export interface PtcToolCallResult {
  readonly result?: unknown;
  readonly isError?: boolean;
  readonly error?: PtcFailure;
  readonly terminateAgent?: boolean;
  /** Authoritative post-hook record; absent only in isolated executor tests. */
  readonly record?: PtcPersistedChildCall;
  readonly retainedFacts?: readonly PtcRetainedFact[];
  /** `task_output` polling observations; never part of `retainedFacts`. */
  readonly taskOutputReads?: readonly PtcTaskOutputReadRecord[];
  /** Host-delivered media; guest JS receives only corresponding refs. */
  readonly media?: readonly ToolResultContent[];
  /** Per-media-index size notes added by the host image encoder. */
  readonly mediaNotes?: Readonly<Record<number, string>>;
  readonly refs?: readonly { readonly uri: string; readonly mimeType?: string }[];
}

export interface PtcToolBridge {
  readonly toolNames: readonly string[];
  /** Allocates the host-visible child identity before the side effect begins. */
  describe?(input: {
    readonly requestId: string;
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
  }): PtcPersistedChildCall | undefined;
  invoke(call: PtcToolCall): Promise<PtcToolCallResult>;
  stop(reason: PtcStopReason): void | Promise<void>;
  drain(): Promise<void>;
}

export type PtcStopReason =
  | 'cancelled'
  | 'wall_clock_exceeded'
  | 'compute_budget_exceeded'
  | 'tool_call_limit_exceeded'
  | 'bridge_limit_exceeded'
  | 'tool_result_delivery_failed'
  | 'guest_finished_with_pending_calls'
  | 'worker_error';

type PtcFailureCode =
  | PtcStopReason
  | 'invalid_code'
  | 'invalid_tool_call'
  | 'invalid_tool_result'
  | 'guest_error'
  | 'worker_exit';

export interface PtcFailure {
  /** Pipeline error codes remain source-owned (for example PTC_PERMISSION_DENIED). */
  readonly code: PtcFailureCode | string;
  readonly message: string;
  readonly toolCallId?: string;
  readonly retryable?: boolean;
  /**
   * Set only when QuickJS could not compile the program itself, so no child
   * call ran. A `SyntaxError` thrown while the program runs (JSON.parse)
   * arrives as a rejected promise and stays an ordinary guest error.
   */
  readonly syntaxError?: boolean;
}

export interface PtcChildCallRecord {
  readonly requestId: string;
  readonly name: string;
  readonly state: 'accepted' | 'completed' | 'failed' | 'unknown';
  readonly retainedFacts: readonly unknown[];
}

/** Monotonic host start/completion order for child calls within one `run_code`. */
export interface PtcChildCallLifecycle {
  readonly startedSeq: number;
  readonly completedSeq?: number;
}

export interface PtcMediaDelivery {
  readonly childToolCallId: string;
  readonly content: ToolResultContent;
  readonly refs: readonly { readonly uri: string; readonly mimeType?: string }[];
  readonly dimensionNote?: string;
}
/** Durable outer-tool metadata. It deliberately excludes raw child output. */
type PtcPersistedChildCall = AgentCorePtcToolCallRecord;
export type PtcRetainedFact = AgentCorePtcRetainedFact;
export type PtcTaskOutputReadRecord = AgentCorePtcTaskOutputReadRecord;
export type PtcExecutionDetails = AgentCorePtcExecutionDetails;

export type PtcExecutionResult = (
  | {
      readonly status: 'completed';
      readonly value: unknown;
      /** Exact JSON text of the returned value; absent when the code returned nothing. */
      readonly valueJson?: string;
      readonly childCalls: readonly PtcChildCallRecord[];
      readonly details: PtcExecutionDetails;
      readonly media: readonly PtcMediaDelivery[];
      readonly incomplete: boolean;
      /** Undefined fields the return value lost to JSON.stringify rules. */
      readonly droppedUndefinedPaths?: readonly string[];
      readonly droppedUndefinedCount?: number;
    }
  | {
      readonly status: 'failed' | 'cancelled' | 'timed_out';
      readonly error: PtcFailure;
      readonly childCalls: readonly PtcChildCallRecord[];
      readonly details: PtcExecutionDetails;
      readonly media: readonly PtcMediaDelivery[];
      readonly incomplete: boolean;
    }
) & {
  /** Values this program persisted, with their keys and encoded bytes. */
  readonly storeWrites?: PtcStoreCommit;
  /** `load` calls that reached the host; kept in memory only. */
  readonly storeLoads?: number;
  /** Writes the host refused (size or key rules); kept in memory only. */
  readonly storeRejected?: number;
  /** Calls refused by the call budget without running; kept in memory only. */
  readonly refusedToolCalls?: number;
  /** Largest serialized child result in bytes, delivered or not; kept in memory only. */
  readonly maxChildResultBytes?: number;
  /** Children whose result failed with PTC_RESULT_TOO_LARGE; kept in memory only. */
  readonly oversizedChildren?: number;
  /** console.* output, also after a failure; kept in memory only, never in details. */
  readonly console?: PtcConsoleOutput;
  /** Every `import()` attempt, successful or refused; kept in memory only. */
  readonly scriptLoads?: readonly PtcScriptLoadRecord[];
};

export interface PtcConsoleOutput {
  readonly text: string;
  readonly bytes: number;
  /** More was printed than `maxConsoleBytes`; the rest was dropped. */
  readonly truncated: boolean;
}

/** One file the guest actually imported, recorded even when the program fails. */
export interface PtcScriptSource {
  readonly path: string;
  readonly scope: PtcScriptScope;
  readonly sha256: string;
}

/**
 * One `import()` attempt, for the load metric. A refusal has no scope, because
 * the loader rejects the specifier before it can tell which directory it is in.
 */
export interface PtcScriptLoadRecord {
  readonly scope: PtcScriptScope | 'unknown';
  readonly status: 'ok' | 'not_found' | 'rejected' | 'too_large';
}

/** JSON type of a stored value, read from its encoded first byte. */
export type PtcStoredValueType = 'Array' | 'Object' | 'String' | 'Number' | 'Boolean' | 'null';

/**
 * One stored key as the program start sees it: name, JSON type, encoded size
 * and the optional one-line description. Never the value itself, so a program
 * that loads nothing costs the host no read (lazy loading).
 */
export interface PtcStoreIndexEntry {
  readonly key: string;
  readonly type: PtcStoredValueType;
  readonly bytes: number;
  readonly desc?: string;
}

/** One `store(key, value, desc)` call, already encoded by the guest. */
export interface PtcStoreWrite {
  readonly key: string;
  readonly valueJson: string;
  readonly desc?: string;
}

/** What one program persisted, for the outer result and the run_code log. */
export interface PtcStoreCommit {
  readonly keys: readonly string[];
  readonly bytes: number;
}

/**
 * Longest key `store` and `load` accept. The guest's setup script, the Worker
 * and the host store all read it from here, so the three cannot drift.
 */
export const PTC_STORE_MAX_KEY_LENGTH = 256;

/** The key rule's message; `fn` names the entry point that refused the call. */
export function ptcStoreKeyMessage(fn: 'store' | 'load'): string {
  return `PTC ${fn} key must be a string of 1 to ${PTC_STORE_MAX_KEY_LENGTH} characters.`;
}

/**
 * The whole write rule in one place: key shape, encoded size and desc type.
 * The Worker applies it to what the guest sends and the host store applies it
 * again to what it stages, so both refuse the same writes with the same text.
 */
export function validatePtcStoreWrite(write: PtcStoreWrite, maxValueBytes: number): void {
  if (typeof write.key !== 'string' || write.key.length === 0) {
    throw new Error('PTC store key must be a non-empty string.');
  }
  if (write.key.length > PTC_STORE_MAX_KEY_LENGTH) {
    throw new Error(`PTC store key is longer than ${PTC_STORE_MAX_KEY_LENGTH} characters.`);
  }
  if (typeof write.valueJson !== 'string') {
    throw new Error('PTC store value must be JSON text.');
  }
  const bytes = new TextEncoder().encode(write.valueJson).byteLength;
  if (bytes > maxValueBytes) {
    throw new Error(
      `PTC stored value is ${bytes} bytes, over the ${maxValueBytes}-byte limit; store a smaller value.`,
    );
  }
  // A long desc is not an error: it is only a reminder label, so it is cut
  // when the record is written instead of failing the program's store call.
  if (write.desc !== undefined && typeof write.desc !== 'string') {
    throw new Error('PTC store desc must be a string.');
  }
}

/**
 * The shared memory one blocked `load` is answered through: `Int32Array(buffer,
 * 0, 2)` is `[state, bytesWritten]` and the value starts at `headerBytes`. The
 * Worker allocates it and parks on it, the host writes the answer into it; both
 * sides read the layout from here so the two cannot disagree.
 */
export const PTC_STORE_LOAD = {
  /** The Worker is parked and the host has not answered yet. */
  pending: 0,
  /** The host answered; `bytesWritten` is the value's length, or `missing`. */
  ready: 1,
  /** The execution stopped while the Worker was parked. */
  stopped: 2,
  /** Size of the two control words before the value. */
  headerBytes: 8,
  /** `bytesWritten` of an answer that found no value under the key. */
  missing: -1,
} as const;

/**
 * The store as one program sees it. Writes are staged and only persisted when
 * the program itself ends (returned or threw); a stopped, timed-out or crashed
 * program discards them, so a timed-out program never leaves half its work
 * behind.
 */
export interface PtcProgramStore {
  /**
   * Applies a pending history rebuild (rewind, edit-and-resend, withdraw, or a
   * Fork) before this program reads the index. Awaited once per program, at the
   * point that is already async.
   */
  prepare(): Promise<void>;
  /** Keys this program may load, without their values. */
  index(): readonly PtcStoreIndexEntry[];
  /** The stored value's JSON text, or undefined when the key is unknown. */
  read(key: string): Promise<string | undefined>;
  /** Stages one guest write. Throws when the host refuses it. */
  stage(write: PtcStoreWrite): void;
  /**
   * Persists the staged writes and reports what was written.
   *
   * `isStillCommitted` is asked before the bytes go out and again after: a
   * program stopped or timed out while its commit was in flight keeps nothing,
   * so the host's terminal result and what the Session can `load` agree.
   */
  commit(isStillCommitted?: () => boolean): Promise<PtcStoreCommit>;
  /**
   * What this program has already published, readable synchronously.
   *
   * `commit` resolves through a microtask, so between the index update and the
   * caller's `await` a stop can arrive; this is set in the same synchronous
   * block as the index, so the host can tell "already stored" from "not yet"
   * without waiting for the promise.
   */
  published(): PtcStoreCommit | undefined;
  /** Drops the staged writes without persisting them. */
  discard(): void;
}

interface PtcGuestStartMessage {
  readonly type: 'start';
  readonly code: string;
  readonly toolNames: readonly string[];
  /** Absent: the Worker installs no module loader, so `import()` fails as before. */
  readonly scriptRoots?: PtcScriptRoots;
  /** Tools this Turn offers only as direct calls; the guest names that reason when one is called. */
  readonly directOnlyToolNames?: readonly string[];
  /**
   * Tools the guest may call as `tools.<name>` that stay out of
   * `Object.keys(tools)`; every name is also in `toolNames`.
   */
  readonly hiddenToolNames?: readonly string[];
  /**
   * Keys the program may load; empty when the Session stored nothing yet.
   * Absent when this Turn has no store (`beta.ptcStore` off): the Worker then
   * wires no `store` / `load`, so the program sees neither global and calling
   * one fails the way it did before the feature existed.
   */
  readonly storeIndex?: readonly PtcStoreIndexEntry[];
  /**
   * The program's `inputs` object, already validated and serialized by
   * `serializePtcInputs`. Absent when the call carried none: the Worker then
   * binds an empty frozen `{}`.
   */
  readonly inputsJson?: string;
  readonly limits: Pick<
    PtcLimits,
    'maxHeapBytes' | 'maxComputeMs' | 'maxToolCalls' | 'maxConsoleBytes' | 'maxBridgeMessageBytes'
  >;
}

export interface PtcGuestToolResultMessage {
  readonly type: 'tool_result';
  readonly requestId: string;
  readonly resultJson?: string;
  readonly error?: PtcFailure;
}

interface PtcGuestStopMessage {
  readonly type: 'stop';
  readonly reason: PtcStopReason;
}

/**
 * A `load(key)` that needs the host: the Worker allocated `buffer` from the
 * index size and now blocks on it, so the host answers by writing the value
 * into the shared memory instead of replying with a message.
 */
interface PtcGuestStoreLoadMessage {
  readonly type: 'store_load';
  readonly requestId: string;
  readonly key: string;
  /** `Int32Array(buffer, 0, 2)` is `[state, bytesWritten]`; the value starts at byte 8. */
  readonly buffer: SharedArrayBuffer;
}

export type PtcGuestInboundMessage =
  | PtcGuestStartMessage
  | PtcGuestToolResultMessage
  | PtcGuestStopMessage;

interface PtcGuestReadyMessage {
  readonly type: 'ready';
}

interface PtcGuestToolCallMessage {
  readonly type: 'tool_call';
  readonly requestId: string;
  readonly name: string;
  readonly argsJson: string;
}

/** Worker has accepted a reply, so its bytes no longer occupy the host bridge queue. */
interface PtcGuestToolConsumedMessage {
  readonly type: 'tool_consumed';
  readonly requestId: string;
}

/**
 * The program's running `store` / `load` tally, sent as the calls happen rather
 * than with the terminal message: a program that is stopped or killed still
 * reports what it really did. The numbers are absolute, so the host assigns
 * them and a repeated or late message cannot double-count.
 */
interface PtcGuestStoreCountMessage {
  readonly type: 'store_count';
  readonly loads: number;
  readonly rejected: number;
}

/** One `store(key, value, desc)` call; the host stages it until the program ends. */
interface PtcGuestStoreWriteMessage {
  readonly type: 'store_write';
  readonly key: string;
  readonly valueJson: string;
  readonly desc?: string;
}

/** A guest-side call budget refused one call before any host tool could run. */
interface PtcGuestLimitRejectedMessage {
  readonly type: 'limit_rejected';
  readonly budget: 'tool_calls';
}

interface PtcGuestActivityMessage {
  readonly type: 'activity';
  readonly active: boolean;
}

/** console.* text the Worker kept within the console budget, in call order. */
/** The Worker read one allowed script file for `import()`. */
interface PtcGuestScriptLoadedMessage {
  readonly type: 'script_loaded';
  readonly source: PtcScriptSource;
}

/** The loader refused one `import()`; the guest sees a catchable error either way. */
interface PtcGuestScriptRejectedMessage {
  readonly type: 'script_rejected';
  readonly status: 'not_found' | 'rejected' | 'too_large';
}

interface PtcGuestConsoleMessage {
  readonly type: 'console';
  readonly text: string;
  /** Set once, on the message that reached the budget. */
  readonly truncated?: boolean;
}

interface PtcGuestCompletedMessage {
  readonly type: 'completed';
  /** Absent when the code returned no value (`undefined`). */
  readonly valueJson?: string;
  readonly pendingRequestIds: readonly string[];
  readonly droppedUndefinedPaths?: readonly string[];
  readonly droppedUndefinedCount?: number;
}

interface PtcGuestFailedMessage {
  readonly type: 'failed';
  readonly error: PtcFailure;
  readonly pendingRequestIds: readonly string[];
}

/**
 * A Worker teardown step that failed after the program already produced its
 * result. Bounded, and never a script body or a file path.
 */
export interface PtcRuntimeDiagnostic {
  /** Which teardown step failed; neither one changes the program's result. */
  readonly code: 'runtime_dispose_failed' | 'context_dispose_failed';
  /** First 200 characters of the thrown message. */
  readonly message: string;
}

interface PtcGuestDiagnosticMessage extends PtcRuntimeDiagnostic {
  readonly type: 'diagnostic';
}

export type PtcGuestOutboundMessage =
  | PtcGuestReadyMessage
  | PtcGuestDiagnosticMessage
  | PtcGuestActivityMessage
  | PtcGuestToolCallMessage
  | PtcGuestToolConsumedMessage
  | PtcGuestLimitRejectedMessage
  | PtcGuestScriptLoadedMessage
  | PtcGuestScriptRejectedMessage
  | PtcGuestConsoleMessage
  | PtcGuestStoreLoadMessage
  | PtcGuestStoreWriteMessage
  | PtcGuestStoreCountMessage
  | PtcGuestCompletedMessage
  | PtcGuestFailedMessage;

export function mergedPtcLimits(overrides: Partial<PtcLimits> = {}): PtcLimits {
  return { ...PTC_LIMITS, ...overrides };
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function parsePtcToolArgs(value: string): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(value);
  if (!isPlainRecord(parsed) || !isJsonValue(parsed)) {
    throw new Error('Tool arguments must be a JSON object with safe property names.');
  }
  return parsed;
}

export function serializePtcValue(value: unknown, maximumBytes: number): string {
  if (!isPtcJsonValue(value))
    throw new PtcSerializationError('invalid_tool_result', 'Value is not JSON-serializable.');
  const json = JSON.stringify(value);
  if (json === undefined)
    throw new PtcSerializationError('invalid_tool_result', 'Value is not JSON-serializable.');
  const bytes = utf8ByteLength(json);
  if (bytes > maximumBytes) {
    throw new PtcSerializationError(
      'bridge_limit_exceeded',
      `Serialized value exceeds the ${maximumBytes}-byte PTC transport limit.`,
      bytes,
    );
  }
  return json;
}

/**
 * A `run_code` `inputs` payload the host refused before any program ran.
 * Separate from {@link PtcSerializationError} because the rule differs: the
 * bridge's own rule rejects `__proto__`, `constructor` and `prototype` as
 * property names, while `inputs` is model-authored JSON data that legitimately
 * carries JSON Schemas, ASTs or frontend configs with those keys.
 */
export class PtcInputsSerializationError extends Error {
  constructor(
    readonly code: 'invalid_inputs' | 'bridge_limit_exceeded',
    message: string,
    /** UTF-8 size of the serialized payload; set for bridge_limit_exceeded. */
    readonly bytes?: number,
  ) {
    super(message);
    this.name = 'PtcInputsSerializationError';
  }
}

/**
 * Validates and serializes the `inputs` object of one `run_code` call.
 *
 * An absent or empty object costs nothing and crosses no bridge: both return
 * `{ keysCount: 0, bytes: 0 }`, and the Worker binds an empty frozen `{}`.
 * Everything else must be plain JSON at most 100 levels deep; `__proto__`,
 * `constructor` and `prototype` are allowed as own data keys, because the
 * guest parses the text with the native `JSON.parse` (CreateDataProperty, no
 * prototype setter). Over `maximumBytes` the call is refused before it can
 * exhaust the guest heap.
 */
export function serializePtcInputs(
  inputs: unknown,
  maximumBytes: number = PTC_LIMITS.maxBridgeMessageBytes,
): { readonly inputsJson?: string; readonly keysCount: number; readonly bytes: number } {
  if (inputs === undefined) return { keysCount: 0, bytes: 0 };
  if (!isPlainRecord(inputs)) {
    throw new PtcInputsSerializationError(
      'invalid_inputs',
      'run_code inputs must be a JSON object.',
    );
  }
  const keysCount = Object.keys(inputs).length;
  if (keysCount === 0) return { keysCount: 0, bytes: 0 };
  assertPtcInputsValue(inputs);
  const json = JSON.stringify(inputs);
  const bytes = utf8ByteLength(json);
  if (bytes > maximumBytes) {
    throw new PtcInputsSerializationError(
      'bridge_limit_exceeded',
      `Serialized run_code inputs exceed the ${maximumBytes}-byte PTC transport limit.`,
      bytes,
    );
  }
  return { inputsJson: json, keysCount, bytes };
}

function invalidPtcInputs(): PtcInputsSerializationError {
  return new PtcInputsSerializationError(
    'invalid_inputs',
    'run_code inputs must be JSON-serializable up to 100 levels deep.',
  );
}

/**
 * The values one `inputs` node carries, or none when the node is a JSON leaf.
 * Throws when the node is not JSON at all.
 */
function ptcInputsChildren(value: unknown): readonly unknown[] {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return [];
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return [];
    throw invalidPtcInputs();
  }
  if (Array.isArray(value)) return Array.from(value);
  if (!isPlainRecord(value)) throw invalidPtcInputs();
  // Descriptors, not `value[key]`: a getter is never invoked, and a
  // `__proto__` own data property is read as data.
  return Object.keys(value).map((key) => Object.getOwnPropertyDescriptor(value, key)?.value);
}

/**
 * Walks every nested value of an `inputs` object. Iterative on purpose: a deep
 * payload must not overflow the host's stack, and the 100-level limit below
 * already bounds a cyclic one, so no seen-set is needed.
 */
function assertPtcInputsValue(root: Readonly<Record<string, unknown>>): void {
  const stack: { readonly value: unknown; readonly depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { readonly value: unknown; readonly depth: number };
    if (depth > 100) throw invalidPtcInputs();
    for (const child of ptcInputsChildren(value)) stack.push({ value: child, depth: depth + 1 });
  }
}

export class PtcSerializationError extends Error {
  constructor(
    readonly code: 'invalid_tool_result' | 'bridge_limit_exceeded',
    message: string,
    /** UTF-8 size of the serialized value; set for bridge_limit_exceeded. */
    readonly bytes?: number,
  ) {
    super(message);
    this.name = 'PtcSerializationError';
  }
}

/**
 * The bridge's JSON rule: finite numbers, plain objects without reserved keys
 * (`__proto__`, `constructor`, `prototype`) and at most 100 levels deep.
 * Callers use it to drop third-party payloads that the bridge would refuse.
 */
export function isPtcJsonValue(value: unknown): boolean {
  return isJsonValue(value);
}

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 100) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value))
    return Array.from(value).every((entry) => isJsonValue(entry, depth + 1));
  if (!isPlainRecord(value)) return false;
  return Object.entries(value).every(
    ([key, entry]) =>
      key !== '__proto__' &&
      key !== 'constructor' &&
      key !== 'prototype' &&
      isJsonValue(entry, depth + 1),
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

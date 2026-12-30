import { setTimeout as sleep } from 'node:timers/promises';
import {
  attachProgrammaticErrorData,
  defineRuntimeTool,
  repairRuntimeToolInput,
  type RuntimeTool,
  type ToolExecutionContext,
  type ToolResult,
  withProgrammaticResult,
} from '@mavis/agent-core/tools';
import type { LocalRuntimeTurnToolContext } from '@mavis/harness';
import { Type } from '@sinclair/typebox';
import { createComputerBatchTool, KEY_REPEAT_PROPERTY } from './batch-tool.js';
import { isBackgroundInputRefusal } from './observation/background-refusal.js';
import { computerUseToolResult } from './observation/client.js';
import { shouldAutoFallbackToWindowScreenshot } from './observation/interactive-compact.js';
import type { ComputerUseClient } from './contracts.js';
import { ACTIONS, computerUseDescription, computerUseProperties } from './actions.js';
import {
  isElementRef,
  resolveElementRef,
  resolveWindowRef,
  sessionObservations,
  type WindowBaseline,
} from './observation/observation-cache.js';
import { thrownComputerUseData } from './result/action-data.js';
import { APP_LIST_PAGE_ARGUMENTS } from './result/app-list.js';
import {
  describeReread,
  REREAD_FAILED,
  SCREENSHOT_MAY_BE_GONE,
  SCREENSHOT_REPLACED,
  type WindowChanges,
  ZOOM_DOES_NOT_RESTORE_PIXELS,
} from './result/window-changes.js';
import {
  isAbortOrDisableError,
  withTurnFailureGuard,
  type ComputerUseFailureStreaks,
} from './result/failure-guard.js';
import { isComputerUseEnabled, registerComputerUseCall } from './state.js';
import {
  ZOOM_DESCRIPTION,
  ZOOM_PROPERTIES,
  type ZoomRegion,
  zoomWindowObservation,
} from './observation/zoom.js';

/** The tool-context field Computer Use reads; only local Turn preparation sets it. */
type ComputerUseToolContext = ToolExecutionContext &
  Partial<Pick<LocalRuntimeTurnToolContext, 'computerUseAttended'>>;

/** Only a watched Turn may stop for the background desktop setup card. */
function attendedRequest(ctx: ToolExecutionContext): { interactive?: true } {
  return (ctx as ComputerUseToolContext).computerUseAttended === true ? { interactive: true } : {};
}

/**
 * The gateway's damage to arguments (`{"item": [...]}` arrays, numbers as strings) is
 * undone before schema validation; null targets and values of an allowed type stay as sent.
 */
function prepareComputerUseArguments(args: unknown, schema: unknown): Record<string, unknown> {
  return repairRuntimeToolInput(schema, args).value as Record<string, unknown>;
}

/**
 * Every registered Computer Use tool name, the Task capability ceiling; this does not
 * enable or instantiate tools. computer_batch is last: it composes the single tools and,
 * unlike them, has no native result shape for run_code.
 */
export const COMPUTER_USE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...ACTIONS.map(([name]) => name),
  'computer_zoom',
  'computer_batch',
]);

type ReadSessionTitle = (sessionId: string) => Promise<string | null | undefined>;
type ComputerUseKind = Parameters<ComputerUseClient['call']>[0]['kind'];
/** Per session: pids whose window-scoped background input the driver refused. */
export type BackgroundAttempts = Map<string, Set<number>>;
export type { ComputerUseFailureStreaks };

/** The client and turn a Computer Use call runs in; one per tool execution. */
interface ComputerUseCaller {
  client: ComputerUseClient;
  readSessionTitle: ReadSessionTitle | undefined;
  ctx: ToolExecutionContext;
  signal?: AbortSignal;
  /** Shared by every tool built together, so computer_batch items pass the same gate. */
  backgroundAttempts: BackgroundAttempts;
  /** False for a read the model never sees: it must not become the "before" of a change list. */
  updateBaseline?: boolean;
  /** True for host-internal re-reads so they never auto-upgrade to screenshot capture. */
  hostInternalRead?: boolean;
  /** One-time desktop notes taken by reads the model never sees; the tool's result tells them. */
  unseenNotes: DesktopFallbackNote[];
}

interface DesktopFallbackNote {
  readonly hostDesktopFallback: string;
  readonly note: string;
}

/**
 * Read on every operation so renamed sessions keep the same native identity.
 * Display lookup failures must not prevent an otherwise valid operation.
 */
async function currentSessionTitle(
  readSessionTitle: ReadSessionTitle | undefined,
  sessionId: string,
): Promise<string | null | undefined> {
  try {
    return await readSessionTitle?.(sessionId);
  } catch {
    return undefined;
  }
}

/** Stops a call before it is registered: the toggle, an abort, then the macOS foreground gate. */
function refusedBeforeDispatch(
  caller: ComputerUseCaller,
  name: string,
  kind: ComputerUseKind,
  input: unknown,
): ToolResult | undefined {
  if (!isComputerUseEnabled()) {
    const text = 'Computer Use is not enabled';
    return { tool_name: name, text, content: [{ type: 'text' as const, text }], isError: true };
  }
  if (caller.signal?.aborted) throw new Error('computer_aborted');
  const refusal = foregroundGateRefusal(
    kind,
    input,
    caller.backgroundAttempts.get(caller.ctx.sessionId),
  );
  if (!refusal) return undefined;
  return withProgrammaticResult(
    {
      tool_name: name,
      text: refusal,
      content: [{ type: 'text' as const, text: refusal }],
      isError: true,
    },
    { data: { code: FOREGROUND_GATE_CODE, completion: 'not_started' } },
  );
}

function hasDeliveredDriverImage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.isError !== true && Array.isArray(record.images) && record.images.length > 0;
}

function mergeInitialDesktopFallback(initialValue: unknown, nextValue: unknown): unknown {
  if (!initialValue || typeof initialValue !== 'object') return nextValue;
  if (!nextValue || typeof nextValue !== 'object') return nextValue;
  const initial = initialValue as Record<string, unknown>;
  const next = nextValue as Record<string, unknown>;
  if (typeof initial.hostDesktopFallback !== 'string' || next.hostDesktopFallback !== undefined) {
    return nextValue;
  }
  return {
    ...next,
    hostDesktopFallback: initial.hostDesktopFallback,
    ...(typeof initial.hostDesktopFallbackWords === 'string'
      ? { hostDesktopFallbackWords: initial.hostDesktopFallbackWords }
      : {}),
  };
}

function throwIfAborted(signal: AbortSignal, caughtError?: unknown): void {
  if (caughtError !== undefined) {
    if (isAbortOrDisableError(caughtError, signal) || !isComputerUseEnabled()) throw caughtError;
    return;
  }
  if (!isComputerUseEnabled()) throw new Error('computer_disabled');
  if (signal.aborted) throw signal.reason ?? new Error('computer_aborted');
}

async function maybeRetryAppStateWithAutoScreenshot(input: {
  readonly caller: ComputerUseCaller;
  readonly kind: ComputerUseKind;
  readonly rawInput: Record<string, unknown> | undefined;
  readonly initialValue: unknown;
  readonly retryWithScreenshot: () => Promise<unknown>;
  readonly signal: AbortSignal;
}): Promise<{ readonly value: unknown; readonly autoScreenshotFallback: boolean }> {
  const { caller, kind, rawInput, initialValue, retryWithScreenshot, signal } = input;
  const updateBaseline = caller.updateBaseline ?? true;
  if (kind !== 'app_state' || caller.hostInternalRead || !updateBaseline || signal.aborted) {
    return { value: initialValue, autoScreenshotFallback: false };
  }
  if (!shouldAutoFallbackToWindowScreenshot(initialValue, rawInput)) {
    return { value: initialValue, autoScreenshotFallback: false };
  }
  try {
    const withScreenshot = await retryWithScreenshot();
    throwIfAborted(signal);
    if (hasDeliveredDriverImage(withScreenshot)) {
      return {
        value: mergeInitialDesktopFallback(initialValue, withScreenshot),
        autoScreenshotFallback: true,
      };
    }
  } catch (error) {
    throwIfAborted(signal, error);
    // Keep the initial AX observation if the fallback screenshot capture fails.
  }
  return { value: initialValue, autoScreenshotFallback: false };
}

function handleActionCatch(error: unknown, name: string, kind: ComputerUseKind): ToolResult {
  const recovery = windowTargetRecovery(error);
  const data = thrownComputerUseData(error);
  if (!recovery) {
    attachProgrammaticErrorData(error, data);
    throw describeCompletion(error, kind);
  }
  return withProgrammaticResult(
    {
      tool_name: name,
      text: recovery,
      content: [{ type: 'text' as const, text: recovery }],
      isError: true,
    },
    { data: { ...data, code: (error as Error).message } },
  );
}

interface PendingDesktopFallback {
  readonly hostDesktopFallback: string;
  readonly hostDesktopFallbackWords?: string;
}

/**
 * Per session: a one-time fallback reason the client already emitted (and marked told) on a call
 * whose final ToolResult failed before showing the note (for example paged app_list out-of-range
 * offset), kept for the next successful observation or launch in that session.
 */
const pendingSessionFallbacks = new Map<string, PendingDesktopFallback>();

function extractDesktopFallback(value: unknown): PendingDesktopFallback | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.hostDesktopFallback !== 'string' ||
    !/^shadow_[a-z0-9_]+$/.test(record.hostDesktopFallback)
  ) {
    return undefined;
  }
  return {
    hostDesktopFallback: record.hostDesktopFallback,
    ...(typeof record.hostDesktopFallbackWords === 'string'
      ? { hostDesktopFallbackWords: record.hostDesktopFallbackWords }
      : {}),
  };
}

function withPendingDesktopFallback(
  pending: PendingDesktopFallback | undefined,
  value: unknown,
): unknown {
  if (!pending) return value;
  if (typeof value === 'string') return { text: value, ...pending };
  return mergeInitialDesktopFallback(pending, value);
}

function setPendingSessionFallback(sessionId: string, fallback: PendingDesktopFallback): void {
  if (
    !pendingSessionFallbacks.has(sessionId) &&
    pendingSessionFallbacks.size >= MAX_TRACKED_SESSIONS
  ) {
    const oldest = pendingSessionFallbacks.keys().next().value;
    if (oldest !== undefined) pendingSessionFallbacks.delete(oldest);
  }
  pendingSessionFallbacks.set(sessionId, fallback);
}

function buildResultWithSessionFallback(input: {
  readonly sessionId: string;
  readonly name: string;
  readonly value: unknown;
  readonly rawInput: Record<string, unknown> | undefined;
  readonly observations: ReturnType<typeof sessionObservations>;
  readonly updateBaseline: boolean;
  readonly autoScreenshotFallback: boolean;
}): { readonly effectiveValue: unknown; readonly toolResult: ToolResult } {
  const isShadow =
    Boolean(input.value && typeof input.value === 'object') &&
    (input.value as Record<string, unknown>).shadowDesktop === true;
  if (isShadow) pendingSessionFallbacks.delete(input.sessionId);
  const pendingFallback = isShadow ? undefined : pendingSessionFallbacks.get(input.sessionId);
  const effectiveValue = withPendingDesktopFallback(pendingFallback, input.value);
  const candidateFallback = extractDesktopFallback(effectiveValue);
  const toolResult = computerUseToolResult(input.name, effectiveValue, input.rawInput, {
    observations: input.observations,
    updateBaseline: input.updateBaseline,
    ...(input.autoScreenshotFallback ? { autoScreenshotFallback: true } : {}),
  });
  if (candidateFallback) {
    if (typeof toolResult.programmatic?.data?.hostDesktopFallback === 'string') {
      pendingSessionFallbacks.delete(input.sessionId);
    } else {
      setPendingSessionFallback(input.sessionId, candidateFallback);
    }
  }
  return { effectiveValue, toolResult };
}

/** One gated, abortable Computer Use call; shared by every tool and by computer_batch. */
async function runComputerUseAction(
  caller: ComputerUseCaller,
  name: string,
  kind: ComputerUseKind,
  input: unknown,
): Promise<ToolResult> {
  const { client, readSessionTitle, ctx, signal } = caller;
  const refused = refusedBeforeDispatch(caller, name, kind, input);
  if (refused) return refused;

  const combined = registerComputerUseCall(signal);
  try {
    const sessionTitle = await currentSessionTitle(readSessionTitle, ctx.sessionId);
    if (!isComputerUseEnabled()) throw new Error('computer_disabled');
    if (combined.signal.aborted) throw new Error('computer_aborted');
    const payload = await resolveElementTarget(caller, driverPayload(kind, input));
    const observations = sessionObservations(ctx.sessionId);
    const unseen = unseenPixelRefusal(observations, name, kind, payload);
    if (unseen) return unseen;
    const baseRequest = {
      kind,
      sessionId: ctx.sessionId,
      ...(sessionTitle != null ? { sessionTitle } : {}),
      turnId: ctx.turnId,
      ...attendedRequest(ctx),
      generation: 0,
    };
    const initialValue = await callDriver(
      client,
      { ...baseRequest, payload },
      { observations, signal: combined.signal },
    );
    const rawInput = input as Record<string, unknown> | undefined;
    const { value, autoScreenshotFallback } = await maybeRetryAppStateWithAutoScreenshot({
      caller,
      kind,
      rawInput,
      initialValue,
      signal: combined.signal,
      retryWithScreenshot: () =>
        callDriver(
          client,
          { ...baseRequest, payload: { ...payload, include_screenshot: true } },
          { observations, signal: combined.signal },
        ),
    });
    const { effectiveValue, toolResult } = buildResultWithSessionFallback({
      sessionId: ctx.sessionId,
      name,
      value,
      rawInput,
      observations,
      updateBaseline: caller.updateBaseline ?? true,
      autoScreenshotFallback,
    });
    if (isBackgroundInputRefusal(effectiveValue, name)) {
      recordBackgroundRefusal(caller.backgroundAttempts, ctx.sessionId, kind, payload);
    }
    return toolResult;
  } catch (error) {
    return handleActionCatch(error, name, kind);
  } finally {
    combined.release();
  }
}

/** A thrown call releases the lease, whose end_session drops every snapshot (measured). */
async function callDriver(
  client: ComputerUseClient,
  request: Parameters<ComputerUseClient['call']>[0],
  options: { observations: ReturnType<typeof sessionObservations>; signal: AbortSignal },
): Promise<unknown> {
  try {
    return await client.call(request, options.signal);
  } catch (error) {
    options.observations.endPixelContexts();
    throw error;
  }
}

/** Kinds whose x/y (from_x for a drag) are pixels of a window screenshot. */
const PIXEL_KINDS: ReadonlySet<string> = new Set([
  'click',
  'drag',
  'type',
  'select_text',
  'key',
  'scroll',
]);

const UNSEEN_PIXELS =
  'screenshot_context_missing: The screenshot these x/y would map to is one you have not seen in full: computer_zoom took it after your last full screenshot of this window stopped applying (a later read replaced it, or the window screenshot is now another size). Call computer_app_state for this window with include_screenshot:true and take x/y from that new image. The action was not started.';

/**
 * The driver maps x/y to its latest screenshot of the window, and computer_zoom takes
 * one the model only sees a crop of. When the model's full screenshot no longer applied
 * at that zoom, its x/y may come from an older layout the driver would map silently
 * (measured: after a resize, old x/y pressed another button), so they are refused here.
 */
function unseenPixelRefusal(
  observations: ReturnType<typeof sessionObservations>,
  name: string,
  kind: string,
  payload: Record<string, unknown>,
): ToolResult | undefined {
  const windowRef = payload.window_ref;
  if (!PIXEL_KINDS.has(kind) || payload.scope === 'desktop' || typeof windowRef !== 'string') {
    return undefined;
  }
  if (!isCoordinateTarget(payload) || observations.pixelContext(windowRef) !== 'unseen') {
    return undefined;
  }
  return withProgrammaticResult(
    {
      tool_name: name,
      text: UNSEEN_PIXELS,
      content: [{ type: 'text' as const, text: UNSEEN_PIXELS }],
      isError: true,
    },
    { data: { code: 'screenshot_context_missing', completion: 'not_started' } },
  );
}

/** Whether x/y of the window still mapped to a screenshot before an action ran. */
function hadPixelContext(ctx: ToolExecutionContext, windowRef: unknown): boolean {
  return (
    typeof windowRef === 'string' &&
    sessionObservations(ctx.sessionId).pixelContext(windowRef) !== 'none'
  );
}

/**
 * A read the host makes for itself, whose result the model never sees whole. Computer Use
 * tells why it runs on the user's own desktop only on the first successful observation of
 * a conversation, so a note this read took is kept for the tool's own result. The
 * background desktop note is not kept: it comes with every observation.
 */
async function readUnseen(
  caller: ComputerUseCaller,
  name: 'computer_app_state' | 'computer_desktop_state',
  kind: 'app_state' | 'desktop_state',
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const read = await runComputerUseAction({ ...caller, hostInternalRead: true }, name, kind, input);
  const { hostDesktopFallback, note } = read.programmatic?.data ?? {};
  if (typeof hostDesktopFallback === 'string' && typeof note === 'string') {
    caller.unseenNotes.push({ hostDesktopFallback, note });
  }
  return read;
}

/**
 * Leads the tool's result with the notes its unseen reads took, as an observation leads
 * with its own, unless the result already shows that read whole. A program that reads
 * only the data gets the note there too.
 */
function withUnseenNotes(caller: ComputerUseCaller, result: ToolResult): ToolResult {
  const notes = caller.unseenNotes.filter(({ note }) => !result.text.includes(note));
  const last = notes.at(-1);
  if (!last) return result;
  const text = [...notes.map(({ note }) => note), result.text].join('\n\n');
  const told = {
    ...result,
    text,
    content: [{ type: 'text' as const, text }, ...result.content.slice(1)],
  };
  return result.programmatic
    ? withProgrammaticResult(told, { data: { ...result.programmatic.data, ...last } })
    : told;
}

/**
 * The driver keeps one snapshot per process, so reading another window of the app
 * drops this window's tokens. Such a ref is read back once (the model never sees that
 * read, so the change list keeps its "before"); a control that is really gone still fails.
 */
async function resolveElementTarget(
  caller: ComputerUseCaller,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const observations = sessionObservations(caller.ctx.sessionId);
  const ref = payload.element_token;
  const windowRef = typeof payload.window_ref === 'string' ? payload.window_ref : undefined;
  const resolved = isElementRef(ref) ? observations.resolve(windowRef, ref) : undefined;
  if (resolved?.status === 'stale') {
    try {
      await readUnseen({ ...caller, updateBaseline: false }, 'computer_app_state', 'app_state', {
        pid: payload.pid ?? resolved.pid,
        window_ref: resolved.windowRef,
        include_screenshot: false,
      });
    } catch {
      // A failed read leaves the ref stale, and resolveElementRef reports it as before.
    }
  }
  return resolveElementRef(observations, payload);
}

const SETTLE_MS = 300;

const CHANGE_REPORTING_KINDS: Readonly<Record<string, true>> = {
  click: true,
  type: true,
  key: true,
  set_value: true,
  select_text: true,
  scroll: true,
  drag: true,
  secondary_action: true,
};

const NO_CHANGES: WindowChanges = { text: '', images: [] };

interface ObservableWindow {
  readonly pid: unknown;
  readonly windowRef: string;
}

/** The window an observation after an action reads; none for desktop scope or no window_ref. */
function observableWindowTarget(
  input: Readonly<Record<string, unknown>>,
): ObservableWindow | undefined {
  const { pid, window_ref: windowRef, scope } = input;
  return scope === 'desktop' || typeof windowRef !== 'string' ? undefined : { pid, windowRef };
}

/**
 * Waits for the UI to settle, then reads `target` once, or the desktop without one.
 * `describe` turns the read into the section the model gets, against `before`; a
 * failed settle or read (an abort rejects the sleep) becomes `failed(error)`.
 */
async function settleAndRead(
  caller: ComputerUseCaller,
  target: ObservableWindow | undefined,
  read: {
    readonly screenshot: boolean;
    readonly before: WindowBaseline | undefined;
    readonly describe: typeof describeReread;
    readonly failed: (error: unknown) => WindowChanges;
  },
): Promise<WindowChanges> {
  try {
    await sleep(SETTLE_MS, undefined, { signal: caller.signal });
    if (!target) {
      const desktop = await readUnseen(caller, 'computer_desktop_state', 'desktop_state', {});
      return read.describe(desktop, read.before, undefined);
    }
    const window = await readUnseen(caller, 'computer_app_state', 'app_state', {
      pid: target.pid,
      window_ref: target.windowRef,
      include_screenshot: read.screenshot,
    });
    const after = sessionObservations(caller.ctx.sessionId).baseline(target.windowRef);
    return read.describe(window, read.before, after);
  } catch (error) {
    return read.failed(error);
  }
}

/**
 * What the last action changed in a window this session has read, as a text section
 * without a leading separator, plus the window screenshot when `screenshot` is set (a
 * coordinate action: its next coordinates come from that image). Without a screenshot
 * it is empty when the window was never read, or only through a query (this re-read
 * then becomes the "before" of the next action). A run_code child gets nothing: the
 * program never shows the model this read, so it would cost a settle and a desktop read
 * per action and move the model's baseline. Never throws: the action has already
 * happened, so a failed read must not look like a failed action.
 */
async function observeWindowChanges(
  caller: ComputerUseCaller,
  target: ObservableWindow,
  screenshot: boolean,
  hadPixels: boolean,
): Promise<WindowChanges> {
  const observations = sessionObservations(caller.ctx.sessionId);
  // A run_code child skips the re-read, so the driver's snapshot (and the model's image) stays.
  if (
    caller.ctx.parentToolCallId ||
    (!screenshot && !observations.has(target.windowRef)) ||
    caller.signal?.aborted
  ) {
    return NO_CHANGES;
  }
  return settleAndRead(caller, target, {
    screenshot,
    before: observations.baseline(target.windowRef),
    describe: (read, before, after) => {
      const changes = describeReread(read, before, after);
      // This text-only read is now the driver's snapshot: the model's image no longer maps x/y.
      if (!hadPixels || observations.pixelContext(target.windowRef) !== 'none') return changes;
      return withPixelNote(changes, read.isError ? SCREENSHOT_MAY_BE_GONE : SCREENSHOT_REPLACED);
    },
    failed: () => {
      if (caller.signal?.aborted) return NO_CHANGES;
      // The thrown read ended the session's snapshots (callDriver).
      return hadPixels ? withPixelNote(REREAD_FAILED, SCREENSHOT_MAY_BE_GONE) : REREAD_FAILED;
    },
  });
}

/** `changes` with a line saying the model's last screenshot no longer maps x/y. */
function withPixelNote(changes: WindowChanges, note: string): WindowChanges {
  return { text: [changes.text, note].filter(Boolean).join('\n'), images: changes.images };
}

/** x/y (from_x for a drag) without an element target: the model works from a screenshot. */
function isCoordinateTarget(input: Readonly<Record<string, unknown>>): boolean {
  return input.element_token == null && (input.x != null || input.from_x != null);
}

/**
 * `text` followed by what the action(s) changed in the window `input` targets, with the
 * screenshot when that input was at x/y. `hadPixels` is read before the action(s) ran.
 */
async function withWindowChanges(
  caller: ComputerUseCaller,
  text: string,
  input: Readonly<Record<string, unknown>>,
  hadPixels: boolean,
): Promise<{ text: string; content: ToolResult['content'] }> {
  const target = observableWindowTarget(input);
  if (!target) return { text, content: [] };
  const changes = await observeWindowChanges(caller, target, isCoordinateTarget(input), hadPixels);
  return { text: changes.text ? `${text}\n\n${changes.text}` : text, content: changes.images };
}

/** One action as appendWindowChanges sees it; hadPixels is read before the action ran. */
interface ObservedAction {
  kind: string;
  input: Record<string, unknown>;
  hadPixels: boolean;
}

async function appendWindowChanges(
  caller: ComputerUseCaller,
  { kind, input, hadPixels }: ObservedAction,
  result: ToolResult,
): Promise<ToolResult> {
  if (!CHANGE_REPORTING_KINDS[kind] || result.isError) return result;
  const { text, content } = await withWindowChanges(caller, result.text, input, hadPixels);
  return {
    ...result,
    text,
    content: [{ type: 'text' as const, text }, ...result.content.slice(1), ...content],
  };
}

/**
 * computer_key repeat. One OSWorld run pressed the same
 * key 1392 times, one call each. The host presses it `repeat` times and stops at the
 * first failure, so a failed press is never followed by more input. Once a press took
 * effect, a failure reports how many did instead of the failed press's completion:
 * "not started" would read as nothing happened and invite repeating all of them.
 */
async function runKeyAction(
  run: (input: unknown) => Promise<ToolResult>,
  input: unknown,
): Promise<ToolResult> {
  const { repeat, ...payload } = (input ?? {}) as Record<string, unknown>;
  const times = typeof repeat === 'number' && Number.isInteger(repeat) ? repeat : 1;
  let result = await run(payload);
  if (times <= 1 || result.isError) return result;
  for (let pressed = 1; pressed < times; pressed += 1) {
    let failure: KeyPressFailure;
    try {
      result = await run(payload);
      if (!result.isError) continue;
      failure = {
        text: result.text,
        content: result.content.slice(1),
        data: result.programmatic?.data ?? {},
      };
    } catch (error) {
      failure = thrownKeyPressFailure(error, pressed + 1);
    }
    return partialKeyFailure(result.tool_name, failure, pressed, times);
  }
  const text = `${result.text}\nPressed ${times} times.`;
  return withProgrammaticResult(
    { ...result, text, content: [{ type: 'text' as const, text }, ...result.content.slice(1)] },
    { data: { ...result.programmatic?.data, pressed: times, requested: times } },
  );
}

interface KeyPressFailure {
  readonly text: string;
  readonly content: ToolResult['content'];
  readonly data: Readonly<Record<string, unknown>>;
}

/** A press after `pressed` successful ones failed: the counts replace the call's completion. */
function partialKeyFailure(
  toolName: string,
  failure: KeyPressFailure,
  pressed: number,
  requested: number,
): ToolResult {
  // The call's `completion` would describe the failed press as if it were the whole call.
  const { completion, ...data } = failure.data;
  const text = `Pressed ${pressed} of ${requested} times, then press ${pressed + 1} failed; no later press was sent. Do not repeat the presses that took effect.\n${failure.text}`;
  return withProgrammaticResult(
    {
      tool_name: toolName,
      text,
      content: [{ type: 'text' as const, text }, ...failure.content],
      isError: true,
    },
    {
      data: {
        ...data,
        ...(completion === undefined ? {} : { failedPressCompletion: completion }),
        pressed,
        requested,
      },
    },
  );
}

const PRESS_COMPLETION_SENTENCES: Readonly<Record<string, string>> = {
  not_started: 'was not started.',
  completed: 'completed before the error.',
  unknown: 'may have run; read the window state before pressing again.',
};

/**
 * The error ends with a completion sentence worded for a whole action; it is
 * restated for the failed press.
 */
function thrownKeyPressFailure(error: unknown, press: number): KeyPressFailure {
  const data = thrownComputerUseData(error);
  const message = error instanceof Error ? error.message : String(error);
  const completion = typeof data.completion === 'string' ? data.completion : '';
  const actionSentence = COMPLETION_SENTENCES[completion];
  const reason =
    actionSentence && message.endsWith(actionSentence)
      ? message.slice(0, -actionSentence.length).trimEnd()
      : message;
  const pressSentence = PRESS_COMPLETION_SENTENCES[completion];
  const separator = /[.!?。]$/u.test(reason) || !reason ? ' ' : '. ';
  return {
    text: pressSentence ? `${reason}${separator}Press ${press} ${pressSentence}`.trim() : reason,
    content: [],
    data,
  };
}

function batchTool(
  client: ComputerUseClient,
  readSessionTitle: ReadSessionTitle | undefined,
  state: {
    readonly backgroundAttempts: BackgroundAttempts;
    readonly failureStreaks: ComputerUseFailureStreaks;
    readonly onDemand: boolean;
  },
) {
  return createComputerBatchTool<ComputerUseCaller>({
    onDemand: state.onDemand,
    failureStreaks: state.failureStreaks,
    createCaller: (ctx, signal) => ({
      client,
      readSessionTitle,
      ctx,
      signal,
      backgroundAttempts: state.backgroundAttempts,
      unseenNotes: [],
    }),
    withDriverWindowRefs,
    hadPixelContext,
    runAction: runComputerUseAction,
    runKeyAction,
    observableWindowTarget,
    settleAndRead,
    withWindowChanges,
    withUnseenNotes,
  });
}

/**
 * A zoom while the model's full screenshot no longer applies gives it only a crop of the
 * driver's new one, so x/y stay refused (unseenPixelRefusal) and the result says so.
 */
function withZoomPixelNote(
  ctx: ToolExecutionContext,
  windowRef: string,
  zoomed: ToolResult,
): ToolResult {
  if (zoomed.isError || sessionObservations(ctx.sessionId).pixelContext(windowRef) !== 'unseen') {
    return zoomed;
  }
  const text = `${zoomed.text}\n\n${ZOOM_DOES_NOT_RESTORE_PIXELS}`;
  return {
    ...zoomed,
    text,
    content: [{ type: 'text' as const, text }, ...zoomed.content.slice(1)],
  };
}

/** computer_zoom: a crop of a fresh window screenshot of the exact window. */
function zoomTool(
  client: ComputerUseClient,
  readSessionTitle: ReadSessionTitle | undefined,
  state: {
    readonly backgroundAttempts: BackgroundAttempts;
    readonly failureStreaks: ComputerUseFailureStreaks;
    readonly onDemand: boolean;
  },
) {
  const { backgroundAttempts, failureStreaks, onDemand } = state;
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['window_ref', 'x', 'y', 'width', 'height'],
    properties: ZOOM_PROPERTIES,
  };
  return defineRuntimeTool({
    name: 'computer_zoom',
    ...(onDemand ? { loading: 'on_demand' as const } : {}),
    description: ZOOM_DESCRIPTION,
    prepareArguments: (args) => prepareComputerUseArguments(args, schema),
    schema: Type.Unsafe<Record<string, unknown>>(schema),
    execute: async (ctx: ToolExecutionContext, input: unknown, signal?: AbortSignal) =>
      withTurnFailureGuard(
        { streaks: failureStreaks, ctx, name: 'computer_zoom', signal },
        async () => {
          const resolved: unknown = withDriverWindowRefs(ctx, 'zoom', input);
          const {
            pid,
            window_ref: windowRef,
            ...region
          } = resolved as ZoomRegion & { pid?: number; window_ref: string };
          const caller: ComputerUseCaller = {
            client,
            readSessionTitle,
            ctx,
            signal,
            backgroundAttempts,
            unseenNotes: [],
          };
          const observation = await readUnseen(
            { ...caller, updateBaseline: false },
            'computer_app_state',
            'app_state',
            {
              ...(pid !== undefined ? { pid } : {}),
              window_ref: windowRef,
              include_screenshot: true,
            },
          );
          return withUnseenNotes(
            caller,
            withZoomPixelNote(ctx, windowRef, zoomWindowObservation(observation, region)),
          );
        },
      ),
  });
}

export function buildComputerUseRuntimeTools(
  client: ComputerUseClient | undefined,
  readSessionTitle?: ReadSessionTitle,
  // Tools are rebuilt every turn: the owner keeps this map so the gate remembers a session's refusals.
  backgroundAttempts: BackgroundAttempts = new Map(),
  options?:
    | ComputerUseFailureStreaks
    | { readonly failureStreaks?: ComputerUseFailureStreaks; readonly onDemand?: boolean },
): RuntimeTool[] {
  if (!client) return [];
  const opts = options instanceof Map ? { failureStreaks: options } : options;
  const failureStreaks = opts?.failureStreaks ?? new Map();
  const onDemand = opts?.onDemand === true;
  return [
    ...ACTIONS.map(([name, description, kind, properties]) => {
      const schema = {
        type: 'object',
        additionalProperties: false,
        properties: {
          ...computerUseProperties(kind, properties),
          ...(kind === 'key' ? { repeat: KEY_REPEAT_PROPERTY } : {}),
        },
        ...(['window_list', 'app_activate'].includes(kind) ? { required: ['pid'] } : {}),
        ...(kind === 'verify_state' ? { required: ['window_ref', 'expect'] } : {}),
        ...(kind === 'window_set_frame' ? { required: ['pid', 'window_ref', 'x', 'y'] } : {}),
      };
      return defineRuntimeTool({
        name,
        ...(onDemand ? { loading: 'on_demand' as const } : {}),
        description: computerUseDescription(kind, description),
        prepareArguments: (args) => prepareComputerUseArguments(args, schema),
        schema: Type.Unsafe<Record<string, unknown>>(schema),
        execute: async (ctx: ToolExecutionContext, input: unknown, signal?: AbortSignal) =>
          withTurnFailureGuard({ streaks: failureStreaks, ctx, name, signal }, async () => {
            const caller: ComputerUseCaller = {
              client,
              readSessionTitle,
              ctx,
              signal,
              backgroundAttempts,
              unseenNotes: [],
            };
            const resolved = withDriverWindowRefs(ctx, kind, input);
            const hadPixels = hadPixelContext(ctx, resolved.window_ref);
            const run = (payload: unknown) => runComputerUseAction(caller, name, kind, payload);
            try {
              const result = await (kind === 'key' ? runKeyAction(run, resolved) : run(resolved));
              return withUnseenNotes(
                caller,
                await appendWindowChanges(caller, { kind, input: resolved, hadPixels }, result),
              );
            } catch (error) {
              // The action failed after a read the model never saw: the error tells its note.
              if (error instanceof Error && caller.unseenNotes.length > 0) {
                error.message = [...caller.unseenNotes.map(({ note }) => note), error.message].join(
                  '\n\n',
                );
              }
              throw error;
            }
          }),
      });
    }),
    zoomTool(client, readSessionTitle, { backgroundAttempts, failureStreaks, onDemand }),
    batchTool(client, readSessionTitle, { backgroundAttempts, failureStreaks, onDemand }),
  ].map((tool) =>
    onDemand
      ? { ...tool, def: { ...tool.def, discoverySkills: ['computer-use:computer-use'] as const } }
      : tool,
  );
}

const INTERACTIVE_ONLY_DEFAULT_MAX_ELEMENTS = 2000;

/** Host-only options are stripped here so the driver and utility keep their wire contract. */
function driverPayload(kind: string, input: unknown): Record<string, unknown> {
  const payload = (input ?? {}) as Record<string, unknown>;
  if (kind === 'app_state' && 'interactive_only' in payload) {
    const { interactive_only: interactiveOnly, ...rest } = payload;
    return interactiveOnly === true && rest.max_elements == null
      ? { ...rest, max_elements: INTERACTIVE_ONLY_DEFAULT_MAX_ELEMENTS }
      : rest;
  }
  if (kind !== 'app_list' || !APP_LIST_PAGE_ARGUMENTS.some((key) => key in payload)) return payload;
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => !APP_LIST_PAGE_ARGUMENTS.includes(key)),
  );
}

const FOREGROUND_GATE_CODE = 'computer_foreground_requires_background_attempt';
const FOREGROUND_GATED_INPUT_KINDS: ReadonlySet<string> = new Set([
  'click',
  'type',
  'key',
  'select_text',
  'scroll',
]);
const MAX_TRACKED_SESSIONS = 256;

/** Same rule as the driver mapping: window_ref names the app, and pid 0 is a placeholder. */
function targetPid(payload: Record<string, unknown>): number | undefined {
  if (typeof payload.window_ref === 'string') {
    const match = /^w:([1-9][0-9]*):[1-9][0-9]*$/.exec(payload.window_ref);
    return match ? Number(match[1]) : undefined;
  }
  const { pid } = payload;
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function isWindowBackgroundInput(kind: string, payload: Record<string, unknown>): boolean {
  return (
    (FOREGROUND_GATED_INPUT_KINDS.has(kind) || kind === 'set_value') &&
    payload.scope !== 'desktop' &&
    payload.delivery_mode !== 'foreground'
  );
}

/**
 * macOS background-first policy: foreground input and activation steal focus
 * (and can switch Spaces), so they need a background input on the same app
 * that the driver refused in this session.
 */
function foregroundGateRefusal(
  kind: string,
  input: unknown,
  attempted: ReadonlySet<number> | undefined,
): string | undefined {
  if (process.platform !== 'darwin') return;
  const payload = (input ?? {}) as Record<string, unknown>;
  const activation = kind === 'app_activate';
  const foregroundInput =
    FOREGROUND_GATED_INPUT_KINDS.has(kind) &&
    payload.scope !== 'desktop' &&
    payload.delivery_mode === 'foreground';
  if (!activation && !foregroundInput) return;
  const pid = targetPid(payload);
  if (pid !== undefined && attempted?.has(pid)) return;
  const action = activation ? 'Activation' : 'Foreground input';
  return `${FOREGROUND_GATE_CODE}: ${action} was not sent. On macOS, try background input on this app's exact window first; foreground takes focus from the user and can switch desktop Spaces. A window covered by other windows is normal: computer_app_state with include_screenshot:true captures the exact window even when it is occluded, and background element_token or screenshot x/y input reaches it without bringing it forward. Shell screen captures show whatever is on top of the screen, not the target window. Foreground is accepted only after a background input on this app's window is refused or returns unconfirmed/noop. For text fields that ignore AX input, try single-call background computer_type with window x/y (omitting element_token) first, then single-call delivery_mode:"foreground" (which briefly fronts the window and restores the user's frontmost app) rather than persistent computer_app_activate.`;
}

function recordBackgroundRefusal(
  attempts: BackgroundAttempts,
  sessionId: string,
  kind: string,
  payload: Record<string, unknown>,
): void {
  if (!isWindowBackgroundInput(kind, payload)) return;
  const pid = targetPid(payload);
  if (pid === undefined) return;
  let pids = attempts.get(sessionId);
  if (!pids) {
    if (attempts.size >= MAX_TRACKED_SESSIONS) {
      const oldest = attempts.keys().next().value;
      if (oldest !== undefined) attempts.delete(oldest);
    }
    pids = new Set();
    attempts.set(sessionId, pids);
  }
  pids.add(pid);
}

/**
 * A short window ref (w1) becomes the driver's window_ref before anything else reads
 * the input, including a batch's items; an unknown one fails before any call.
 */
function withDriverWindowRefs(
  ctx: ToolExecutionContext,
  kind: string,
  input: unknown,
): Record<string, unknown> {
  const observations = sessionObservations(ctx.sessionId);
  try {
    const resolved = resolveWindowRef(observations, (input ?? {}) as Record<string, unknown>);
    if (!Array.isArray(resolved.actions)) return resolved;
    const actions = resolved.actions.map((item: Record<string, unknown>) =>
      resolveWindowRef(observations, item, resolved.pid),
    );
    return { ...resolved, actions };
  } catch (error) {
    attachProgrammaticErrorData(error, thrownComputerUseData(error));
    throw describeCompletion(error, kind);
  }
}

const COMPLETION_SENTENCES: Readonly<Record<string, string>> = {
  not_started: 'The action was not started.',
  completed: 'The action completed before the error; do not repeat it.',
  unknown: 'The action may have run; read the window state before repeating it.',
};

/**
 * Observation tools only read the desktop (the same kinds the Computer Use
 * client treats as observations). A failed read cannot have changed anything,
 * so "the action may have run" would be false and only prompts a needless
 * re-read; their errors keep `completion` but get no sentence.
 */
const OBSERVATION_KINDS: ReadonlySet<string> = new Set([
  'app_list',
  'window_list',
  'display_list',
  'desktop_state',
  'app_state',
  'verify_state',
]);

/**
 * A model sees only the message of a thrown error, not its `completion`.
 * Without it, it cannot tell whether an irreversible action (send, delete)
 * may already have happened, so it may repeat it or wrongly assume nothing
 * happened. The sentence is appended in place: the same error object keeps
 * its type, `code` and `completion` for every other consumer.
 */
function describeCompletion(error: unknown, kind: string): unknown {
  if (!(error instanceof Error) || OBSERVATION_KINDS.has(kind)) return error;
  const completion: unknown = Reflect.get(error, 'completion');
  const sentence = typeof completion === 'string' ? COMPLETION_SENTENCES[completion] : undefined;
  if (!sentence || error.message.endsWith(sentence)) return error;
  const message = error.message.trimEnd();
  error.message =
    `${message}${/[.!?。]$/u.test(message) || !message ? ' ' : '. '}${sentence}`.trim();
  return error;
}

function windowTargetRecovery(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  const reasons: Record<string, string> = {
    computer_window_not_found:
      'The requested window is no longer in the current application window inventory. Its old window_ref and element tokens cannot be reused.',
    computer_ambiguous_window_target:
      'The application has multiple windows; the intended window has not been identified.',
    computer_window_ref_required:
      'An exact current application window is required for this operation.',
  };
  const reason = reasons[error.message];
  if (!reason) return;
  return `${error.message}: ${reason} Refresh computer_app_list if the process may have changed, then computer_window_list for that PID. Choose only an observed window_ref and inspect it with computer_app_state before taking a fresh element token. Never guess a neighboring window ID. If the intended window is closed, use computer_app_launch in background for that application or the known document URL, then observe again. On macOS, when the application has no window at all, open one with computer_key addressed by pid alone and its New Window shortcut (cmd+n) instead: an application with no window comes to the front when it opens a document. If no matching actionable window returns, stop and report the limitation. For an identified application needing foreground recovery, announce the focus change before activation or desktop recovery; respect an explicit background-only constraint. Never act on an unidentified window.`;
}

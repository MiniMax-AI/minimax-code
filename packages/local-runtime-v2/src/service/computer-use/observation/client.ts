import { type ToolResult, withProgrammaticResult } from '@mavis/agent-core/tools';
import type {
  ComputerUseCatalogLogger,
  ComputerUseClient,
  ComputerUseMessagePort,
  ComputerUseRequest,
} from '../contracts.js';
import {
  type ComputerUseOperationalSignal,
  emptyWindowListLine,
  hasForegroundEscalationSignal,
  heldBackgroundGuidance,
  parseStructuredRecord,
  readOperationalSignal,
  secondaryActionDispatchGuidance,
  unresolvedWindowRecoveryGuidance,
} from './background-refusal.js';
import { resultNote } from './desktop-note.js';
import {
  compactApplicationMenus,
  filterInteractiveObservationRows,
  summarizeWindowButtons,
  windowInputElements,
} from './interactive-compact.js';
import { WindowObservations } from './observation-cache.js';
import { notePixelRead, screenshotContextText } from './screenshot-context.js';
import { transcodePngScreenshotToJpeg } from '../../../infra/util/model-image-preprocess.js';
import { COMPUTER_ACTION_TOOLS, computerActionData, numberValue } from '../result/action-data.js';
import { appListData, appListPage, type AppListPage } from '../result/app-list.js';
import { computerObservationData, launchedWithoutWindow } from '../result/observation-data.js';

/** Fail-closed client for sessions where the CUA utility is not connected. */
export function createUnavailableComputerUseClient(
  reason = 'computer_unavailable',
): ComputerUseClient {
  return {
    async ensureReady() {
      throw new Error(reason);
    },
    async call() {
      throw new Error(reason);
    },
    release() {},
  };
}

/** Direct request/response client used inside local-runtime-v2 utility. */
export function createComputerUsePortClient(input: {
  readonly port: ComputerUseMessagePort;
  readonly generation: number;
  readonly requestId?: () => string;
  readonly logger?: ComputerUseCatalogLogger;
  readonly onClose?: () => void;
}): ComputerUseClient {
  const pending = new Map<
    string,
    {
      request: ComputerUseRequest;
      resolve(value: unknown): void;
      reject(error: Error): void;
      cleanup(): void;
    }
  >();
  let sequence = 0;
  let closed = false;
  const nextId = input.requestId ?? (() => `computer-${Date.now().toString(36)}-${++sequence}`);
  input.port.on('message', (event) => {
    const response = event.data as {
      requestId?: string;
      generation?: number;
      ok?: boolean;
      result?: unknown;
      error?: { code?: string; message?: string; completion?: unknown };
    };
    if (!response || typeof response.requestId !== 'string') return;
    const waiter = pending.get(response.requestId);
    if (!waiter) return;
    pending.delete(response.requestId);
    waiter.cleanup();
    if (response.generation !== input.generation) {
      waiter.reject(new Error('computer_generation_mismatch'));
    } else if (response.ok) {
      waiter.resolve(response.result);
    } else {
      waiter.reject(
        Object.assign(
          new Error(response.error?.message ?? response.error?.code ?? 'computer_driver_error'),
          {
            code: response.error?.code ?? 'computer_driver_error',
            completion: response.error?.completion ?? 'unknown',
          },
        ),
      );
    }
  });
  input.port.on('close', () => {
    closed = true;
    input.logger?.info(
      { event: 'computer_use_channel_close', generation: input.generation, pending: pending.size },
      'Computer Use runtime channel closed',
    );
    for (const waiter of pending.values()) {
      waiter.cleanup();
      waiter.reject(new Error('computer_channel_closed'));
    }
    pending.clear();
    input.onClose?.();
  });
  input.port.start?.();
  return {
    async ensureReady() {
      if (closed) throw new Error('computer_channel_closed');
    },
    call(request, signal) {
      if (closed) return Promise.reject(new Error('computer_channel_closed'));
      if (signal?.aborted) return Promise.reject(new Error('computer_aborted'));
      const requestId = nextId();
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          pending.delete(requestId);
          signal?.removeEventListener('abort', onAbort);
          try {
            input.port.postMessage({
              type: 'cua-cancel',
              requestId,
              generation: input.generation,
            });
          } catch {
            // The local rejection is authoritative if the channel is already closed.
          }
          reject(new Error('computer_aborted'));
        };
        pending.set(requestId, {
          request,
          resolve,
          reject,
          cleanup: () => signal?.removeEventListener('abort', onAbort),
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          input.port.postMessage({
            version: 1,
            requestId,
            kind: request.kind,
            sessionId: request.sessionId,
            ...(request.sessionTitle !== undefined ? { sessionTitle: request.sessionTitle } : {}),
            ...(request.turnId ? { turnId: request.turnId } : {}),
            ...(request.interactive ? { interactive: true } : {}),
            generation: input.generation,
            ...(request.leaseId ? { leaseId: request.leaseId } : {}),
            payload: request.payload,
          });
        } catch (error) {
          signal?.removeEventListener('abort', onAbort);
          pending.delete(requestId);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    release(sessionId, turnId) {
      try {
        input.port.postMessage({
          type: 'cua-release',
          ...(turnId ? { turnId } : {}),
          generation: input.generation,
          ...(sessionId ? { sessionId } : {}),
        });
      } catch {
        // The lease disappears with a closed channel; release is best-effort.
      }
    },
  };
}

/** Which session remembers a window read; without one, refs last for this result only. */
export interface ComputerUseObservationTarget {
  readonly observations: WindowObservations;
  /** False when the model will not see this read, so its later diff must not start here. */
  readonly updateBaseline: boolean;
  /** True when the host automatically re-read with a screenshot because AX exposed no controls. */
  readonly autoScreenshotFallback?: boolean;
}

const AUTO_SCREENSHOT_FALLBACK_NOTE =
  'No actionable AX controls were exposed inside this window; screenshot included automatically so you can target controls with background x/y coordinates.';

const AUTO_SCREENSHOT_GEOMETRY_CONFLICT_NOTE =
  'No actionable AX controls were exposed inside this window; screenshot included automatically for visual inspection only. Geometry conflict: the AX window frame disagrees with the reported capture bounds, so do not use this window pixel transform for coordinate input; use primary-desktop foreground recovery after announcing focus, or stop if background-only is required.';

function appendTrustedResultImages(
  content: ToolResult['content'],
  record: Record<string, unknown> | undefined,
  unresolved: boolean,
): void {
  for (const image of trustedResultImages(record, unresolved)) {
    const resolved = computerUseResultImage(image);
    // Oversized screenshots are re-encoded after the call like every tool image;
    // a request leaves out any image still above the per-image provider limit.
    if (resolved) content.push({ type: 'image', ...resolved });
  }
}

function recordHasGeometryConflict(record: Record<string, unknown> | undefined): boolean {
  const state = record ? parseStructuredRecord(record) : undefined;
  return Boolean(state && hasWindowGeometryConflict(state));
}

function withAutoScreenshotNote(
  text: string,
  content: ToolResult['content'],
  record: Record<string, unknown> | undefined,
  target: ComputerUseObservationTarget | undefined,
): string {
  if (!target?.autoScreenshotFallback || !content.some((item) => item.type === 'image')) {
    return text;
  }
  const note = recordHasGeometryConflict(record)
    ? AUTO_SCREENSHOT_GEOMETRY_CONFLICT_NOTE
    : AUTO_SCREENSHOT_FALLBACK_NOTE;
  return `${note}\n\n${text}`;
}

export function computerUseToolResult(
  name: string,
  value: unknown,
  input?: Readonly<Record<string, unknown>>,
  target?: ComputerUseObservationTarget,
): ToolResult {
  const record = isRecord(value) ? value : undefined;
  const unresolved = name === 'computer_app_state' && isUnresolvedWindow(record);
  const observations = target?.observations ?? new WindowObservations();
  const view: ComputerUseResultView & Partial<AppListPage> =
    hostAppListPage(name, record, input) ??
    computerUseResultText(name, value, record, {
      input,
      observations,
      updateBaseline: target?.updateBaseline ?? true,
    });
  const content: ToolResult['content'] = [{ type: 'text', text: view.text }];
  appendTrustedResultImages(content, record, unresolved);
  let text = describeScreenshotAvailability(name, view.text, content);
  text = windowScreenshotCoordinateText(name, text, record, content);
  text = withAutoScreenshotNote(text, content, record, target);
  const failed = record?.isError === true || unresolved || view.failed === true;
  const noteData = resultNote(name, record, failed);
  if (noteData) text = `${noteData.note}\n\n${text}`;
  content[0] = { type: 'text', text };
  return assembleComputerUseResult(name, record, {
    ...view,
    text,
    content,
    unresolved,
    input,
    observations,
    ...(noteData ? { noteData } : {}),
  });
}

/**
 * A window screenshot is usually downscaled (for example
 * 1428x793 for a 1850x1053 window) and the scale was never stated. Models then rescaled
 * x/y themselves before clicking, which the host also does, so clicks missed.
 */
function windowScreenshotCoordinateText(
  name: string,
  text: string,
  record: Record<string, unknown> | undefined,
  content: ToolResult['content'],
): string {
  if (name !== 'computer_app_state' || !content.some((item) => item.type === 'image')) return text;
  const state = record ? parseStructuredRecord(record) : undefined;
  // A geometry conflict forbids this window's pixel transform; do not also invite it.
  if (!state || hasWindowGeometryConflict(state)) return text;
  const width = state?.screenshot_width;
  const height = state?.screenshot_height;
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    return text;
  }
  return `Window screenshot: ${width}x${height} pixels. Read pixel x/y for this window directly from this image; the host converts them to window coordinates, so never rescale them.\n\n${text}`;
}

/** scope installed or all of computer_app_list: a host page replaces the native summary. */
function hostAppListPage(
  name: string,
  record: Record<string, unknown> | undefined,
  input: Readonly<Record<string, unknown>> | undefined,
): (ComputerUseResultView & AppListPage) | undefined {
  if (name !== 'computer_app_list' || !record || record.isError === true) return undefined;
  const page = appListPage(parseStructuredRecord(record) ?? record, input);
  return page && { ...page, menuOmitted: false, treeTruncated: false };
}

function assembleComputerUseResult(
  name: string,
  record: Record<string, unknown> | undefined,
  view: ComputerUseResultView &
    Partial<AppListPage> & {
      readonly content: ToolResult['content'];
      readonly unresolved: boolean;
      readonly input?: Readonly<Record<string, unknown>>;
      readonly observations: WindowObservations;
      readonly noteData?: Readonly<Record<string, unknown>>;
    },
): ToolResult {
  const { content, input, observations, noteData } = view;
  const failed = record?.isError === true || view.unresolved || view.failed === true;
  // Models corrupt the driver's w:<pid>:<id>; they see and pass back the short ref.
  const text = observations.shortenWindowRefs(view.text);
  const result: ToolResult = {
    tool_name: name,
    text,
    content: [{ type: 'text', text }, ...content.slice(1)],
    ...(failed ? { isError: true } : {}),
    ...(record?.structuredJson !== undefined
      ? { details: { structuredJson: record.structuredJson } }
      : {}),
  };
  // PTC side channel only: the model, history and UI see the fields above.
  // Omitting a large application menu is the one cut this tool makes.
  const data = view.data ?? computerUseResultData(name, record, { ...view, failed, input });
  return withProgrammaticResult(result, {
    // A program that returns only data must still carry the background desktop note.
    data: observations.shortenWindowRefs(noteData ? { ...data, ...noteData } : data),
    completeness: { truncated: view.menuOmitted || view.rowsOmitted === true },
  });
}

function computerUseResultData(
  name: string,
  record: Record<string, unknown> | undefined,
  view: ComputerUseResultView & {
    readonly content: ToolResult['content'];
    readonly failed: boolean;
    readonly input?: Readonly<Record<string, unknown>>;
  },
): Record<string, unknown> {
  // A display list is a plain object; driver results carry structuredJson.
  const structured = record ? (parseStructuredRecord(record) ?? record) : undefined;
  if (COMPUTER_ACTION_TOOLS.has(name)) return computerActionData(name, structured);
  if (name === 'computer_app_list') {
    return appListData({ structured, failed: view.failed, input: view.input });
  }
  const image = view.content.find((item) => item.type === 'image');
  return computerObservationData({
    name,
    ...(structured ? { structured } : {}),
    text: view.rowsText ?? view.text,
    refs: view.refs,
    ...(image && 'mimeType' in image ? { image: { mimeType: image.mimeType } } : {}),
    failed: view.failed,
    menuOmitted: view.menuOmitted,
    treeTruncated: view.treeTruncated,
    geometryConflict: structured ? hasWindowGeometryConflict(structured) : false,
  });
}

function describeScreenshotAvailability(
  name: string,
  text: string,
  content: ToolResult['content'],
): string {
  if (name !== 'computer_app_state' || content.some((item) => item.type === 'image')) return text;
  return `No screenshot is included in this observation. Do not describe a previous image as the current rendered state; request include_screenshot:true if visual verification is needed.\n\n${text}`;
}

function trustedResultImages(
  record: Record<string, unknown> | undefined,
  unresolved: boolean,
): unknown[] {
  // A closed-window crop can contain another app even with screenshot_frame_valid=true.
  if (unresolved) return [];
  return Array.isArray(record?.images) ? record.images : [];
}

function isUnresolvedWindow(record: Record<string, unknown> | undefined): boolean {
  const state = record ? parseStructuredRecord(record) : undefined;
  return (
    typeof state?.degraded_reason === 'string' &&
    state.degraded_reason.startsWith('ax_window_unresolved')
  );
}

interface ComputerUseResultView {
  readonly text: string;
  /** compactApplicationMenus removed the application menu subtree. */
  readonly menuOmitted: boolean;
  /** The native walk was cut: node-limit text or structured truncated: true. */
  readonly treeTruncated: boolean;
  /** app_state only: the text before refs replaced the display indices of its rows. */
  readonly rowsText?: string;
  /** app_state only: element_index -> the ref shown on that row. */
  readonly refs?: ReadonlyMap<number, string>;
  /** app_state only: rows past the size cap were left out of the text. */
  readonly rowsOmitted?: boolean;
}

interface ObservationContext {
  readonly input: Readonly<Record<string, unknown>> | undefined;
  readonly observations: WindowObservations;
  readonly updateBaseline: boolean;
  readonly repeatWindowRead?: boolean;
}

function resolveRepeatWindowRead(
  name: string,
  record: Record<string, unknown> | undefined,
  context: ObservationContext,
): boolean {
  if (name !== 'computer_app_state' || !record || record.isError === true) return false;
  if (isUnresolvedWindow(record)) return false;
  const state = parseStructuredRecord(record);
  if (!state) return false;
  const pid = numberValue(context.input?.pid) ?? numberValue(state.pid);
  const windowKey = observedWindowRef(context.input, state, pid);
  return context.observations.noteWindowBoilerplate(windowKey, context.updateBaseline);
}

function normalizeNativeResultText(
  name: string,
  sourceText: string,
  record: Record<string, unknown> | undefined,
): string {
  const receiptText = COMPUTER_ACTION_TOOLS.has(name)
    ? screenshotContextText(
        sourceText.replace(/;?\s*not verified — confirm with a screenshot\.?/gu, ''),
        record,
        parseStructuredRecord,
      )
    : sourceText;
  const rawText =
    name === 'computer_window_list' ? formatWindowList(receiptText, record) : receiptText;
  return name === 'computer_desktop_state' ? desktopCoordinateText(rawText, record) : rawText;
}

function appStateCoverageSection(
  record: Record<string, unknown> | undefined,
  nativeText: string,
  repeatWindowRead: boolean,
): string {
  const conflict = recordHasGeometryConflict(record);
  return [
    truncatedObservationText(nativeText, conflict),
    windowCoverageText(record, nativeText),
    backgroundRouteText(record, repeatWindowRead),
    editableSnapshotFidelityText(record),
  ]
    .filter(Boolean)
    .join('\n\n');
}

function computerUseResultText(
  name: string,
  value: unknown,
  record: Record<string, unknown> | undefined,
  context: ObservationContext,
): ComputerUseResultView {
  const sourceText = baseComputerUseResultText(value, record);
  const verification = verificationResultText(name, sourceText, record);
  if (verification !== undefined) {
    return { text: verification, menuOmitted: false, treeTruncated: false };
  }
  const nativeText = normalizeNativeResultText(name, sourceText, record);
  const repeatWindowRead = resolveRepeatWindowRead(name, record, context);
  const body =
    name === 'computer_app_state'
      ? windowObservationBody(exposeElementState(nativeText, record), nativeText, record, {
          ...context,
          repeatWindowRead,
        })
      : { text: nativeText, menuOmitted: false, treeTruncated: false };
  const coverage =
    name === 'computer_app_state'
      ? appStateCoverageSection(record, nativeText, repeatWindowRead)
      : '';
  const appActivity = name === 'computer_app_list' ? appActivityText(record) : '';
  const observation = [appActivity, coverage, body.text].filter(Boolean).join('\n\n');
  const guidance = computerUseOperationalGuidance(record, name);
  return { ...body, text: guidance ? `${observation}\n${guidance}` : observation };
}

/** The window tree of app_state, and whether it was cut or reported incomplete. */
function windowObservationBody(
  annotatedText: string,
  nativeText: string,
  record: Record<string, unknown> | undefined,
  context: ObservationContext,
): ComputerUseResultView {
  // Refs replace driver tokens, so the driver's note about its old snapshots means nothing.
  const rawStateText = annotatedText.replace(/\n*Invalidated snapshots [^\n]*/u, '');
  const state = record ? parseStructuredRecord(record) : undefined;
  const interactiveOnly = context.input?.interactive_only === true;
  const stateText = interactiveOnly
    ? filterInteractiveObservationRows(rawStateText, state)
    : rawStateText;
  const partial = isPartialObservation(state, context.input);
  const refs = recordWindowObservation({ stateText, record, state, partial }, context);
  const guided = withRefGuidance(stateText, state, refs, context.repeatWindowRead === true);
  const compacted = compactApplicationMenus(guided, record);
  const capped =
    partial && !interactiveOnly ? { text: compacted, omitted: 0 } : capObservationRows(compacted);
  const rowsText = summarizeWindowButtons(capped.text, record);
  // A walk cut by the driver's time budget reports truncated: true and has no
  // node-limit sentence; the sentence alone would report a partial tree as whole.
  // truncation_reason stays in details only; data exposes just the boolean.
  return {
    text: rowsText.replace(/^(\s*- )\[([0-9]+)\] ?/gmu, (_row, prefix: string, index: string) => {
      const ref = refs.get(Number(index));
      return ref ? `${prefix}${ref} ` : prefix;
    }),
    rowsText,
    refs,
    menuOmitted: compacted !== guided,
    rowsOmitted: capped.omitted > 0,
    treeTruncated:
      truncatedObservationText(nativeText) !== '' ||
      state?.truncated === true ||
      capped.omitted > 0,
  };
}

/** Only a read of the whole window can show that a control is gone. */
function isPartialObservation(
  state: Record<string, unknown> | undefined,
  input: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return (
    typeof state?.filtered_element_count === 'number' ||
    (typeof input?.query === 'string' && input.query.length > 0) ||
    input?.interactive_only === true ||
    typeof input?.max_depth === 'number' ||
    typeof input?.max_elements === 'number'
  );
}

function recordWindowObservation(
  read: {
    readonly stateText: string;
    readonly record: Record<string, unknown> | undefined;
    readonly state: Record<string, unknown> | undefined;
    readonly partial: boolean;
  },
  context: ObservationContext,
): ReadonlyMap<number, string> {
  const { record, state } = read;
  const failed = record?.isError === true || isUnresolvedWindow(record);
  notePixelRead(context.observations, context.input, state, {
    screenshot: !failed && trustedResultImages(record, false).length > 0,
    seen: context.updateBaseline,
  });
  if (!state || !Array.isArray(state.elements) || state.elements.length === 0) return new Map();
  if (failed) return new Map();
  const pid = numberValue(context.input?.pid) ?? numberValue(state.pid);
  return context.observations.record({
    windowRef: observedWindowRef(context.input, state, pid),
    pid,
    partial: read.partial,
    updatesBaseline: context.updateBaseline,
    elements: state.elements.filter(isRecord),
    // Native menu tokens do not belong to the exact window's action target.
    tokens: isApplicationMenuOnlyQuery(state) ? new Map() : collectElementTokens(state.elements),
    ...observationRows(read.stateText),
  });
}

/** The ref the model reads this window by; the driver's own ids only without one. */
function observedWindowRef(
  input: Readonly<Record<string, unknown>> | undefined,
  state: Record<string, unknown>,
  pid: number | undefined,
): string {
  return (
    stringValue(input?.window_ref) ??
    stringValue(state.window_ref) ??
    `w:${pid ?? '?'}:${numberValue(state.window_id) ?? '?'}`
  );
}

/** Element rows by element_index, without indentation and index, and the rows without one. */
function observationRows(text: string): { rowBodies: Map<number, string>; textRows: string[] } {
  const rowBodies = new Map<number, string>();
  const textRows: string[] = [];
  for (const line of text.split('\n')) {
    const row = /^\s*- (?:\[(\d+)\] ?)?(.*)$/u.exec(line);
    if (!row) continue;
    const [, index, body = ''] = row;
    if (index === undefined) textRows.push(body);
    else if (!rowBodies.has(Number(index))) rowBodies.set(Number(index), body);
  }
  return { rowBodies, textRows };
}

function withRefGuidance(
  text: string,
  state: Record<string, unknown> | undefined,
  refs: ReadonlyMap<number, string>,
  repeatWindowRead = false,
): string {
  if (!state || refs.size === 0) return text;
  const conflict = hasWindowGeometryConflict(state);
  if (repeatWindowRead && !conflict) return text;
  const geometryGuidance = conflict
    ? ' Geometry conflict: the AX window frame disagrees with the reported capture bounds. Do not use AX frames or this window pixel transform for coordinate input, even though native screenshot_frame_valid is true. Fresh semantic element actions remain available if supported. For pixel recovery, announce foreground work, inspect computer_desktop_state, and use the visible target on the primary desktop with scope:desktop. Stop if the target cannot be observed there or background-only is required.'
    : '';
  return `Refs like e12 stay valid across reads of this window; pass one as element_token.${geometryGuidance}\n\n${text}`;
}

const MAX_OBSERVATION_ROWS = 300;

/** A very large tree costs every later call; query reaches what the cut leaves out. */
function capObservationRows(text: string): { text: string; omitted: number } {
  const lines = text.split('\n');
  let rows = 0;
  const cut = lines.findIndex(
    (line) => /^\s*- \[\d+\]/u.test(line) && ++rows > MAX_OBSERVATION_ROWS,
  );
  if (cut < 0) return { text, omitted: 0 };
  const rest = lines.slice(cut);
  const omitted = rest.filter((line) => /^\s*- /u.test(line)).length;
  // Notes after the tree (the node-limit sentence, for example) still apply.
  const notes = rest.filter((line) => line.trim() && !/^\s*- /u.test(line));
  return {
    text: [
      ...lines.slice(0, cut),
      `… ${omitted} more rows omitted; computer_app_state with query finds a control.`,
      ...notes,
    ].join('\n'),
    omitted,
  };
}

const taskVerificationGuidance =
  'A satisfied check proves only the supplied predicates, not completion of the user request. Derive expected values from the original user request, including all text, whitespace and non-ASCII characters; do not shorten expectations to match your own action arguments or observed output. Verify the intended target and every requested outcome before claiming completion.';

/** Surface native focus evidence that the SDK's human-readable app list omits. */
function appActivityText(record: Record<string, unknown> | undefined): string {
  const state = record ? parseStructuredRecord(record) : undefined;
  if (!Array.isArray(state?.apps)) return '';
  const active = state.apps.filter(isRecord).filter((app) => app.active === true);
  if (active.length === 0) {
    return 'No active application is identified in the returned app list. This list may be filtered or activity may be unreported; do not infer that no application has focus.';
  }
  return `Native active application observation: ${JSON.stringify(active.map(({ name, pid, bundle_id }) => ({ name, pid, bundle_id })))}. This is a point-in-time observation, not proof that focus stayed unchanged between calls. Background delivery alone does not prove focus preservation.`;
}

function verificationResultText(
  name: string,
  sourceText: string,
  record: Record<string, unknown> | undefined,
): string | undefined {
  if (name !== 'computer_verify_state') return undefined;
  const state = record ? parseStructuredRecord(record) : undefined;
  if (Array.isArray(state?.predicates)) {
    const predicates = state.predicates
      .slice(0, 8)
      .filter(isRecord)
      .map((item) => ({
        index: item.index,
        status: item.status,
        unknown_reason: item.unknown_reason,
      }));
    return `${sourceText}\n\nVerification predicates: ${JSON.stringify(predicates)}\nUnknown or unsatisfied is not success. For invalid_predicate, correct the predicate structure instead of retrying unchanged. Do not add invented selector placeholders for a window-only check. ${taskVerificationGuidance}`;
  }
  return `${sourceText}\n\n${taskVerificationGuidance}`;
}

/** The pinned macOS SDK normalizes AX values before serializing the observation. */
function editableSnapshotFidelityText(record: Record<string, unknown> | undefined): string {
  const state = record ? parseStructuredRecord(record) : undefined;
  if (
    !Array.isArray(state?.elements) ||
    !state.elements.some(
      (element) =>
        isRecord(element) &&
        ['AXTextArea', 'AXTextField', 'AXComboBox'].includes(String(element.role)),
    )
  ) {
    return '';
  }
  return "Text fidelity limitation: macOS AX snapshots may trim leading/trailing whitespace, including the final newline. The displayed value is not a lossless copy of the document. For a partial edit, use the application's targeted find/replace or a verified selection; do not rebuild the entire document from this snapshot. Whole-value replacement is appropriate only when the user explicitly supplies or authorizes the complete replacement. AX readback alone cannot prove that untouched whitespace was preserved.";
}

/** Window prerequisites do not prove a particular element's ancestry or writability. */
/** Keep current per-window state adjacent to its identity, without dropping native fields. */
function formatWindowList(rawText: string, record: Record<string, unknown> | undefined): string {
  if (record?.isError === true) return rawText;
  let state = record ? (parseStructuredRecord(record) ?? record) : undefined;
  if (!Array.isArray(state?.windows)) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      state = isRecord(parsed) ? parsed : undefined;
    } catch {
      return rawText;
    }
  }
  if (!Array.isArray(state?.windows) || !state.windows.every(isRecord)) return rawText;
  const { windows, ...metadata } = state;
  const rows = (windows as Record<string, unknown>[]).map((window) => {
    const { window_ref, is_on_screen, on_current_space, ...details } = window;
    return [
      `Window ${JSON.stringify(window_ref ?? window.window_id ?? 'unidentified')}: is_on_screen=${observedFlag(is_on_screen)}; on_current_space=${observedFlag(on_current_space)}`,
      `  Native details: ${JSON.stringify(details)}`,
    ].join('\n');
  });
  return [
    'Current window observations. is_on_screen is not foreground focus. on_current_space=null or missing means unknown, not off-Space; do not infer a need to activate or move the window from unknown Space metadata. A hidden window can reopen with the same window_ref; unchanged IDs do not mean unchanged visibility. Inspect the exact window with computer_app_state before concluding that recovery succeeded or failed.',
    `Native list metadata: ${JSON.stringify(metadata)}`,
    ...rows,
    ...(rows.length === 0 ? [emptyWindowListLine(state)] : []),
  ].join('\n');
}

function observedFlag(value: unknown): string {
  if (value === undefined) return 'unknown (not reported)';
  if (value === null) return 'unknown (null)';
  return JSON.stringify(value);
}

const MACOS_BACKGROUND_COORDINATE_TEXT =
  'Background coordinate input: supported. x/y from this exact window screenshot is delivered to this window in the background without activating it, including when other windows cover it. For an unlabeled control, ground it on the screenshot and click its x/y in the background before considering foreground; the driver refuses a window it cannot reach in the background.';

function backgroundRouteText(
  record: Record<string, unknown> | undefined,
  repeatWindowRead = false,
): string {
  const state = record ? parseStructuredRecord(record) : undefined;
  if (!state) return '';
  if (!isRecord(state.background_input))
    return !repeatWindowRead && process.platform === 'darwin' && typeof state.window_id === 'number'
      ? MACOS_BACKGROUND_COORDINATE_TEXT
      : '';
  const routes = state.background_input.routes;
  if (!Array.isArray(routes)) return '';
  const knownRoutes = ['accessibility', 'window_pointer', 'pid_keyboard'];
  const entries = routes
    .filter(
      (route) =>
        isRecord(route) &&
        knownRoutes.includes(String(route.route)) &&
        ['available', 'refused'].includes(String(route.status)),
    )
    .map(
      (route) =>
        `${route.route}: ${route.status}${typeof route.reason === 'string' ? ` (${route.reason})` : ''}`,
    );
  if (!entries.length) return '';
  return `Native background route prerequisites: ${entries.join('; ')}. These are window-level observations, not proof that a specific element is writable. Each action revalidates its target and host restrictions still apply. A refused pid_keyboard route does not disable available accessibility actions; prefer a fresh supported element action and verify its effect.`;
}

/** Derive desktop capture units from measured dimensions instead of a stale scale hint. */
function desktopCoordinateText(text: string, record: Record<string, unknown> | undefined): string {
  const state = record ? parseStructuredRecord(record) : undefined;
  if (!state || state.platform !== 'macos') return text;
  const dimensions = [
    state.screenshot_width,
    state.screenshot_height,
    state.screen_width,
    state.screen_height,
  ];
  if (
    !dimensions.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)
  )
    return text;
  const [width, height, screenWidth, screenHeight] = dimensions as [number, number, number, number];
  // The native scale_factor can be 1 even when the capture contains two pixels per point.
  // Preserve raw metadata for diagnostics; make the action-facing units unambiguous.
  return text.replace(
    /^desktop screenshot[^\n]*/u,
    `desktop screenshot ${width}x${height} px (screen ${screenWidth}x${screenHeight} pts; pixels per point: x=${width / screenWidth}, y=${height / screenHeight}). Desktop action x/y use these screenshot pixels; do not divide them by the pixels-per-point ratio.`,
  );
}

/** The pinned native driver reports its node-budget walk limit in the observation text. */
function truncatedObservationText(text: string, geometryConflict = false): string {
  if (
    !/AX tree truncated at \d+ nodes|PARTIAL TREE: the max_elements node budget ran out after \d+ node\(s\)/u.test(
      text,
    )
  ) {
    return '';
  }
  const tail = geometryConflict
    ? 'If the wider observation remains incomplete, inspect a fresh screenshot visually or use primary-desktop foreground recovery after announcing focus; do not use window pixel coordinates under a geometry conflict, and do not infer coordinates from this partial tree.'
    : 'If the wider observation remains incomplete, locate the target on a fresh screenshot of this exact window and click its x/y directly in the background; do not infer coordinates from this partial tree.';
  return `Incomplete AX observation: the native tree walk reached its node limit BEFORE semantic filtering. Zero query matches do not prove the control or menu is absent. Retry this exact window once with the same query, omitting max_elements and max_depth to use native defaults (or pass interactive_only:true / increase max_elements if already using defaults). Do not cycle through synonyms with the same or smaller limits. ${tail}`;
}

function windowCoverageText(record: Record<string, unknown> | undefined, text: string): string {
  const state = record ? parseStructuredRecord(record) : undefined;
  if (!state || isUnresolvedWindow(record)) return '';
  if (isApplicationMenuOnlyQuery(state)) {
    return 'This query matched only application menu entries, not controls inside the requested window. To execute an observed menu command, use computer_secondary_action with action:"show_menu", the same pid/window_ref, and path containing its complete displayed hierarchy (menu label then item label). This invokes the menu command; it does not require a menu element_token. Menu tokens are not window input targets. In particular, the macOS Help menu Search field does not search application content. For controls inside the document, inspect this window without query; if it is an overlay, reacquire the actual content window. Do not use set_value or window clicks/keys against menu tokens.';
  }
  if (state.filtered_element_count === 0) {
    if (truncatedObservationText(text)) return '';
    return 'Semantic query returned 0 matches. The header element count is the unfiltered total, not matching controls. After input, a placeholder may disappear from the label/value; zero matches for its old text do not prove the field is absent or input failed. Query relevant text already observed in the target, or inspect this exact window once without query if no reliable locator remains. Reacquire a fresh token and verify the expected value or a fresh screenshot before retrying input; do not guess coordinates.';
  }
  // A semantic query can retain the window title while omitting every control.
  // Absence in that subset says nothing about the full window's AX coverage.
  if (typeof state.filtered_element_count === 'number') return '';
  return unfilteredWindowCoverageText(state);
}

function unfilteredWindowCoverageText(state: Record<string, unknown>): string {
  if (!Array.isArray(state.elements)) return '';
  const elements = state.elements.filter(isRecord);
  const rootIndex = elements.findIndex((item) => item.role === 'AXWindow');
  const root = elements[rootIndex];
  if (!root) return '';
  const next = elements[rootIndex + 1];
  if (next?.role !== 'AXMenuBar' || next.depth !== root.depth) return '';
  return 'This AXWindow has no accessible child controls; the following AXMenuBar belongs to the application, not window content. This does not mean other windows in the application lack accessibility. A transparent overlay screenshot can show underlying application controls that do not belong to this AXWindow. Inspect another fresh candidate if this root identifies a watermark or decorative overlay; do not send keys or clicks to that overlay as if it were the content window.';
}

function isApplicationMenuOnlyQuery(state: Record<string, unknown>): boolean {
  if (
    typeof state.filtered_element_count !== 'number' ||
    state.filtered_element_count <= 0 ||
    !Array.isArray(state.elements)
  ) {
    return false;
  }
  const elements = state.elements.filter(isRecord);
  return (
    // Filtered results can omit AXWindow but retain a matching child before the menu.
    elements[0]?.role === 'AXMenuBar' &&
    elements[0].depth === 0 &&
    elements.every((item) => item.depth !== 0 || item.role === 'AXMenuBar')
  );
}

/** Preserve observed state independently of action support and token eligibility. */
// Keep literal payload newlines from splitting rows before state/token annotations.
function escapeMultilineElementPayloads(text: string, elements: unknown[]): string {
  let normalized = text;
  for (const element of elements) {
    if (!isRecord(element) || !Number.isInteger(element.element_index)) continue;
    for (const value of [element.label, element.value]) {
      normalized = escapeElementPayload(normalized, element.element_index as number, value);
    }
  }
  return normalized;
}

function escapeElementPayload(text: string, index: number, value: unknown): string {
  if (typeof value !== 'string' || !/[\r\n]/u.test(value)) return text;
  const row = new RegExp(`^[ \\t]*- \\[${index}\\][^\\r\\n]*`, 'mu').exec(text);
  if (!row) return text;
  const quoted = `"${value}"`;
  const start = text.indexOf(quoted, row.index);
  // Only consume a quoted payload beginning on this exact element row.
  if (start < row.index || start >= row.index + row[0].length) return text;
  return text.slice(0, start) + JSON.stringify(value) + text.slice(start + quoted.length);
}

function observedControlValue(element: Record<string, unknown>): string | undefined {
  const valueRoles = [
    'AXRadioButton',
    'AXCheckBox',
    'AXSwitch',
    'AXSlider',
    'AXIncrementor',
    'AXProgressIndicator',
    'AXLevelIndicator',
    'AXScrollBar',
  ];
  if (!valueRoles.includes(String(element.role))) return;
  const value = element.value;
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return `ax_value=${JSON.stringify(value)}`;
  }
}

function editableValueAnnotation(element: Record<string, unknown>): string | undefined {
  if (!['AXTextArea', 'AXTextField', 'AXComboBox'].includes(String(element.role))) return;
  if (typeof element.value !== 'string') {
    return 'ax_value=unknown (not reported; do not infer empty)';
  }
  if (element.value === '' || element.value !== element.value.trim()) {
    return `ax_value=${JSON.stringify(element.value)}`;
  }
}

function exposeElementState(text: string, record: Record<string, unknown> | undefined): string {
  const state = record ? parseStructuredRecord(record) : undefined;
  if (!Array.isArray(state?.elements)) return text;
  const normalizedText = escapeMultilineElementPayloads(text, state.elements);
  const annotations = new Map<number, string>();
  for (const element of state.elements) {
    if (!isRecord(element) || !Number.isInteger(element.element_index)) continue;
    annotations.set(element.element_index as number, elementStateFields(element).join(' '));
  }
  return normalizedText.replace(
    /^(\s*- \[([0-9]+)\])(.+)$/gmu,
    (_row, prefix: string, index: string, rest: string) => {
      // lastIndexOf: this marker follows the quoted payload, which could contain the same text.
      const marker = ' [actions=[click ancestor]]';
      const at = rest.lastIndexOf(marker);
      const row = `${prefix}${at < 0 ? rest : rest.slice(0, at) + rest.slice(at + marker.length)}`;
      const annotation = annotations.get(Number(index));
      return annotation ? `${row} [${annotation}]` : row;
    },
  );
}

function elementStateFields(element: Record<string, unknown>): string[] {
  // True enabled and false selected are the overwhelmingly common case and say nothing.
  const fields = [
    element.enabled === false ? 'ax_enabled=false' : undefined,
    element.selected === true ? 'ax_selected=true' : undefined,
    typeof element.expanded === 'boolean' ? `ax_expanded=${element.expanded}` : undefined,
    // Native markdown omits non-string AXValue, while structured elements
    // preserve it. For value controls, AXSelected is not their checked/value state.
    observedControlValue(element),
    editableValueAnnotation(element),
  ];
  return fields.filter((field) => field !== undefined);
}

/** Native AX frames can disagree with rendered content even when the root bounds match. */
function collectElementTokens(elements: unknown[]): Map<number, string> {
  const tokens = new Map<number, string>();
  for (const element of windowInputElements(elements)) {
    if (
      Number.isInteger(element.element_index) &&
      typeof element.element_token === 'string' &&
      element.element_token.length > 0
    ) {
      tokens.set(element.element_index as number, element.element_token);
    }
  }
  return tokens;
}

/** A capture bounds check cannot establish that AX and captured content share an origin. */
function hasWindowGeometryConflict(state: Record<string, unknown>): boolean {
  if (state.screenshot_frame_valid !== true || !Array.isArray(state.elements)) return false;
  const bounds = state.window_bounds;
  if (!isRecord(bounds)) return false;
  const root = state.elements.find((e) => isRecord(e) && e.role === 'AXWindow');
  if (!isRecord(root) || !isRecord(root.frame)) return false;
  const frame = root.frame;
  const pairs = [
    [frame.x, bounds.x],
    [frame.y, bounds.y],
    [frame.w, bounds.width],
    [frame.h, bounds.height],
  ];
  if (!pairs.flat().every((value) => typeof value === 'number' && Number.isFinite(value))) {
    return false;
  }
  if ([frame.w, frame.h, bounds.width, bounds.height].some((value) => (value as number) <= 0)) {
    return false;
  }
  // Upstream parent_index is the nearest actionable ancestor, not the native
  // parent. Offscreen native tabs/rows can therefore appear directly below
  // AXWindow. Only a disagreement between the two window frames establishes
  // a capture conflict; an out-of-viewport child does not invalidate the frame.
  return pairs.some(([ax, captured]) => Math.abs((ax as number) - (captured as number)) > 8);
}

const DESKTOP_NOTE_METADATA_KEYS: ReadonlySet<string> = new Set([
  'shadowDesktop',
  'hostDesktopFallback',
  'hostDesktopFallbackWords',
]);

function baseComputerUseResultText(
  value: unknown,
  record: Record<string, unknown> | undefined,
): string {
  if (typeof value === 'string') return value;
  if (typeof record?.text === 'string') return record.text;
  if (typeof record?.structuredJson === 'string') return record.structuredJson;
  if (record && Object.keys(record).some((key) => DESKTOP_NOTE_METADATA_KEYS.has(key))) {
    const rest = Object.fromEntries(
      Object.entries(record).filter(([key]) => !DESKTOP_NOTE_METADATA_KEYS.has(key)),
    );
    return JSON.stringify(rest) ?? String(value);
  }
  return JSON.stringify(value) ?? String(value);
}

/**
 * The provider contract sends ToolResult.content to the model, while
 * `details` is intentionally UI/runtime metadata.  Keep the CUA driver's
 * bounded escalation signal in the text channel as well, otherwise a model
 * can select a supported route without treating a driver hint as focus permission.
 */
function computerUseOperationalGuidance(
  record: Record<string, unknown> | undefined,
  name: string,
): string {
  if (!record) return '';
  const structured = parseStructuredRecord(record);
  if (!structured) return '';

  const specificGuidance = actionSpecificGuidance(name, structured);
  if (specificGuidance !== undefined) return specificGuidance;
  const guidance = formatOperationalGuidance(
    readOperationalSignal(structured),
    name,
    record.isError === true,
  );
  if (name === 'computer_type' && structured.code === 'same_pid_keyboard_ambiguity') {
    return `The process-scoped keyboard route was refused. type_text may already have attempted an AXSelectedText write before refusing its keyboard fallback; this code alone does not prove that no input was attempted or applied. Inspect the exact field and rendered application state before any retry, and report unconfirmed effects as unknown rather than zero input. ${guidance}`;
  }
  return guidance;
}

function actionSpecificGuidance(
  name: string,
  structured: Record<string, unknown>,
): string | undefined {
  if (name === 'computer_app_launch') return launchObservationGuidance(structured);
  if (name === 'computer_type' && structured.code === 'type_text_incomplete') {
    return 'Partial text input requires observation before retrying. The driver may infer delivered_chars and retry_from_character from AX value length changes; rich-text formatting, normalized whitespace, or paragraph splitting can make this different from the actual inserted prefix. Inspect the exact editor and compare its content and structure with the requested text. Do not blindly append a suffix or resend the whole payload. Repair only the observed mismatch within the authorized edit scope. For rich-text paragraphs, use separate text and Return operations and verify the resulting blocks. Coordinates on type/key perform a new focus click and can move the caret or collapse a selection: omit x/y when continuing at a verified caret or replacing a verified selection.';
  }

  if (name === 'computer_set_value' && structured.effect === 'unverifiable') {
    return 'The native value change is unverified. Check both the displayed value and the dependent application UI (for example search results). AXValue can change visible text without triggering the application input handler. If the dependent UI does not update, do not repeat set_value or press Return repeatedly: inspect the exact field, select its existing text when replacing it, and use computer_type with a fresh field token. Verify the resulting UI before continuing.';
  }
  if (isUnverifiedActivation(name, stringValue(structured.code))) {
    return activationFocusGuidance(structured);
  }
  return undefined;
}

function activationFocusGuidance(structured: Record<string, unknown>): string | undefined {
  const observed = isRecord(structured.observed) ? structured.observed : {};
  const focusedId = observed.focused_window_id;
  const requestedId = structured.window_id;
  if (
    observed.front_process_matches_target === true &&
    Number.isInteger(focusedId) &&
    Number(focusedId) > 0 &&
    Number.isInteger(requestedId) &&
    Number(requestedId) > 0 &&
    focusedId !== requestedId
  ) {
    return `Exact foreground activation was not verified. This application's observed focused_window_id=${focusedId} differs from the requested window_id=${requestedId}; a modal or another surface may own focus. Do not repeat activation or send keys to the original window. Call computer_window_list for the same pid and inspect the focused candidate with computer_app_state. Continue on its fresh window_ref and tokens only if the observed content confirms the intended task panel; the different ID is not permission to retarget input blindly. If it is an attached sheet without its own AXWindow, inspect the known initiating document for the matching sheet controls. If neither route resolves the task surface, inspect computer_desktop_state and use the visible intended control after announcing foreground work, unless background-only was requested.`;
  }
  return undefined;
}

function launchObservationGuidance(structured: Record<string, unknown>): string {
  const state = isRecord(structured.launch_state) ? structured.launch_state : {};
  if (launchedWithoutWindow(structured))
    return 'The application is running without any window, so there is nothing to observe or type into yet. Open a window in the background: call computer_key with only this pid (no window_ref) and the application\'s New Window or New Document shortcut, normally key "n" with modifiers ["cmd"]. Addressed this way the shortcut runs the application\'s menu command without bringing the application forward. Then call computer_window_list and computer_app_state on the new window before any input. Do not create a file and pass it in urls just to get a window: an application with no window comes to the front when it opens a document. To open an existing document, open a window this way first and pass the document in urls afterwards. Do not relaunch, kill or activate the application, and do not use shell or AppleScript. If the shortcut is refused, the application has no such menu command available: stop and tell the user the application has to be brought to the front to continue.';
  if (typeof state.window_readiness === 'string') {
    return state.window_readiness === 'observed'
      ? 'Only observed_window_ids had accessible window contents during the post-launch probe. This does not prove the requested document opened. Refresh the selected exact window before input; verify the requested document identity. Never treat a different filename as an alias or edit an unrelated existing document.'
      : 'Launch was requested, but no accessible content window was verified within the bounded observation. The listed CG windows may be closed remnants. Do not send input to those windows without a fresh successful app state. Reacquire windows once; if still unresolved, use the observed desktop launcher after announcing foreground work, unless the user requires background-only. Do not repeat actions on the old window. Document identity remains unverified.';
  }

  if (state.process_running === true && state.window_ready === false) {
    const recover =
      process.platform === 'darwin'
        ? 'send the application\'s New Window or New Document shortcut (normally key "n" with modifiers ["cmd"]) with computer_key and only the pid, or after announcing foreground work and unless the user requires background-only, inspect computer_desktop_state and use the visible OS launcher'
        : 'after announcing foreground work and unless the user requires background-only, try computer_app_activate once; if no content window appears, inspect computer_desktop_state and use the visible OS launcher';
    return `The process is running but no usable window opened. Repeating background launch or sleeping does not reopen a closed document window. Refresh windows first; if still unresolved, ${recover}. Reacquire the new window before acting. Otherwise report that reopening needs foreground assistance.`;
  }
  return formatOperationalGuidance(readOperationalSignal(structured), 'computer_app_launch');
}

const windowMenuRecoveryGuidance =
  'If the target remains registered but inaccessible after a move or activation, inspect an accessible window of the same application for its native Window menu. Use only an observed menu entry uniquely identifying the original document to select it, then refresh the original target window and verify its contents. The other window is only a route to the application menu, not a substitute document to read or edit. If the entry is absent or ambiguous, do not guess.';

function isUnverifiedDispatch(
  signal: ComputerUseOperationalSignal,
  resultFailed: boolean,
): boolean {
  const { code, effect, degradedReason, recommended, refusedReason } = signal;
  return (
    effect === 'unverifiable' &&
    !resultFailed &&
    !code &&
    !recommended &&
    !signal.degraded &&
    !degradedReason &&
    !signal.routeRefused &&
    !refusedReason
  );
}

function formatOperationalGuidance(
  signal: ComputerUseOperationalSignal,
  name: string,
  resultFailed = false,
): string {
  const { code, effect, degradedReason, refusedReason } = signal;
  if (isUnverifiedDispatch(signal, resultFailed)) {
    // An ordinary dispatch receipt carries no extra text.
    // The generic "UI effect is unverified, inspect fresh state" paragraph was attached
    // to every action (5177 times in 45 OSWorld runs) and stayed resident in context.
    // Verification is still requested where it changes behavior: the menu note below.
    return name === 'computer_secondary_action' ? secondaryActionDispatchGuidance() : '';
  }
  if (isUnverifiedActivation(name, code)) {
    const elementRoute =
      process.platform === 'linux'
        ? 'If fresh AX controls are available, act through their element tokens on this exact window_ref and verify the effect; each input activates the window again, so do not assume keyboard focus from this result alone.'
        : 'If fresh AX controls are available, continue through their background element tokens and verify the effect; do not assume foreground keyboard delivery is safe.';
    return `Exact foreground activation was not verified; this does not establish that the window lacks accessible controls. Do not repeat activation. Inspect computer_app_state for this exact window first, with include_screenshot:true if visual targeting is needed. ${elementRoute} ${windowMenuRecoveryGuidance} If no actionable window or menu route exists, inspect computer_desktop_state; use the visible OS launcher after announcing foreground work, unless the user requires background-only, then reacquire its window. Do not treat process_activated or request_accepted as proof of foreground focus.`;
  }
  if (!needsRecoveryGuidance(signal, name)) return '';

  const lines = ['CUA observation requires recovery.'];
  appendGuidanceLine(lines, code, 'code');
  appendGuidanceLine(lines, effect, 'effect');
  appendGuidanceLine(lines, degradedReason, 'degraded_reason');
  const reason = refusedReason ?? degradedReason?.split(':', 1)[0];
  appendGuidanceLine(lines, reason, 'background_refusal');
  if (name === 'computer_app_state' && degradedReason?.startsWith('ax_window_unresolved')) {
    lines.push(
      'The exact AX window binding is unresolved. off_space_or_ax_unresolved is a combined refusal, not proof of another Space or missing permission. Unknown/null Space metadata does not resolve that uncertainty. Do not claim that activation or moving the window is required or will fix it; report the observed binding failure when background-only was requested.',
    );
    lines.push(windowMenuRecoveryGuidance);
    lines.push(unresolvedWindowRecoveryGuidance());
  } else {
    const inputGuidance = inputRecoveryGuidance(signal, name);
    if (inputGuidance) lines.push(inputGuidance);
  }
  return lines.join(' ');
}

function inputRecoveryGuidance(signal: ComputerUseOperationalSignal, name: string): string {
  const held = heldBackgroundGuidance(signal, name);
  if (held) return held;
  // Linux input has a single route, the activated foreground window, and no delivery_mode field.
  const linux = process.platform === 'linux';
  if (hasForegroundEscalationSignal(signal)) {
    return linux
      ? 'On Linux every input already goes to the activated foreground window; there is no other delivery route to switch to. First verify that the prior action had no effect to avoid duplicate input, then observe again: refresh computer_window_list and computer_app_state and re-check that the target window still exists and is the intended window. Retry against that exact window_ref only after this fresh observation confirms the target; otherwise report the failure. Do not escalate permission denial, cancellation, or unresolved target ownership. Never drop the window target to bypass an ownership refusal.'
      : 'Prefer supported background actions. When the background route is unavailable, tell the user which app will take focus and why BEFORE foreground input; no additional confirmation is needed. Respect an explicit background-only constraint. Do not escalate permission denial, cancellation, or unresolved target ownership. After announcing foreground work, and unless the user requires background-only, you may retry the refused action against the same window_ref with delivery_mode:"foreground"; first verify that the prior action had no effect to avoid duplicate input. Never drop the window target to bypass an ownership refusal. Do not infer another Space from this result; on_current_space=true means the window belongs to the current Space.';
  }
  return '';
}

function isUnverifiedActivation(name: string, code: string | undefined): boolean {
  return (
    name === 'computer_app_activate' &&
    code?.startsWith('bring_to_front_') === true &&
    code.endsWith('_unverified')
  );
}

function needsRecoveryGuidance(signal: ComputerUseOperationalSignal, name: string): boolean {
  // Individual keyboard route refusals do not invalidate a healthy AX tree.
  if (name === 'computer_app_state' && !signal.degraded && !signal.degradedReason) return false;
  return Boolean(
    signal.degraded ||
    signal.degradedReason ||
    signal.recommended ||
    hasForegroundEscalationSignal(signal),
  );
}

function appendGuidanceLine(lines: string[], value: string | undefined, label: string): void {
  if (value) lines.push(`${label}: ${value}`);
}

function computerUseResultImage(
  value: unknown,
): { readonly data: string; readonly mimeType: string } | undefined {
  if (!isRecord(value)) return undefined;
  let data: string | undefined;
  if (typeof value.dataBase64 === 'string') data = value.dataBase64;
  else if (typeof value.data === 'string') data = value.data;
  if (!data) return undefined;
  const mimeType = typeof value.mimeType === 'string' ? value.mimeType : 'image/png';
  return transcodePngScreenshotToJpeg(data, mimeType) ?? { data, mimeType };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

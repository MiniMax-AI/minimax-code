import {
  backgroundRoutes,
  booleanValue,
  definedFields,
  isRecord,
  numberValue,
  stringValue,
} from './action-data.js';

/** What computerUseToolResult already computed for the model-visible result. */
export interface ComputerObservationInput {
  readonly name: string;
  /** Parsed native structured result, or the plain result object itself. */
  readonly structured?: Readonly<Record<string, unknown>>;
  /** Final model-visible text, rows still `- [index]`; content fields are given only where it shows them. */
  readonly text: string;
  /** element_index -> the ref shown on that row of the output. */
  readonly refs?: ReadonlyMap<number, string>;
  /** The first image actually attached to the result. */
  readonly image?: { readonly mimeType: string };
  readonly failed: boolean;
  readonly menuOmitted: boolean;
  readonly treeTruncated: boolean;
  readonly geometryConflict: boolean;
}

/**
 * PTC `data` of the read-only Computer Use tools. Content fields (labels,
 * values, titles) are given only where the output shows them, so a program
 * never reads more than the model was shown. AX frames and the window
 * bounds of app_state are left out on purpose: its output forbids using AX
 * coordinates for input.
 */
export function computerObservationData(input: ComputerObservationInput): Record<string, unknown> {
  const structured = input.structured ?? {};
  if (input.name === 'computer_app_state') return appStateData(input, structured);
  if (input.failed) return definedFields({ code: stringValue(structured.code) });
  switch (input.name) {
    case 'computer_window_list':
      return windowListData(structured, input.text);
    case 'computer_app_launch':
      return appLaunchData(structured, input.text);
    case 'computer_desktop_state':
      return {
        screenshot: screenshotData(structured, input.image),
        ...definedFields({
          screenWidth: numberValue(structured.screen_width),
          screenHeight: numberValue(structured.screen_height),
        }),
      };
    case 'computer_display_list':
      return displayListData(structured, input.text);
    case 'computer_verify_state':
      return verifyStateData(structured, input.image);
    default:
      return {};
  }
}

function appStateData(
  input: ComputerObservationInput,
  structured: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const ids = definedFields({
    pid: positiveInteger(structured.pid),
    windowId: positiveInteger(structured.window_id),
  });
  if (input.failed) {
    return {
      ...ids,
      ...definedFields({ degradedReason: stringValue(structured.degraded_reason) }),
      screenshot: { included: false },
    };
  }
  const routes = backgroundRoutes(structured);
  return {
    ...ids,
    ...definedFields({
      degradedReason: stringValue(structured.degraded_reason),
      elementCount: numberValue(structured.element_count),
      filteredElementCount: numberValue(structured.filtered_element_count),
    }),
    menuOmitted: input.menuOmitted,
    treeTruncated: input.treeTruncated,
    geometryConflict: input.geometryConflict,
    ...(routes.length > 0 ? { backgroundRoutes: routes } : {}),
    screenshot: screenshotData(structured, input.image),
    elements: shownElements(structured.elements, input.text, input.refs),
  };
}

/**
 * Only elements whose `- [index]` row is in the output; an omitted menu
 * subtree has no rows left, so it drops out here too. A label or value is kept
 * only when that row shows it. `token` is the row's ref, so programs written
 * as "act on e.token" get an id that survives later reads.
 */
const ACTIONABLE_TEXT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  'AXButton',
  'AXPopUpButton',
  'AXMenuButton',
  'AXLink',
  'AXRadioButton',
  'AXCheckBox',
  'AXSwitch',
  'AXTab',
  'AXRow',
  'AXOutlineRow',
  'AXMenuItem',
  'AXMenuBarItem',
  'AXDisclosureTriangle',
]);

function shownElements(
  elements: unknown,
  text: string,
  refs: ReadonlyMap<number, string> | undefined,
): Record<string, unknown>[] {
  if (!Array.isArray(elements)) return [];
  const rows = new Map<number, string>();
  for (const line of text.split('\n')) {
    const match = /^\s*- \[(\d+)\]/u.exec(line);
    if (match && !rows.has(Number(match[1]))) rows.set(Number(match[1]), line);
  }
  const records = elements.filter(isRecord);
  return records.flatMap((element, position) => {
    const index = element.element_index;
    const row = Number.isInteger(index) ? rows.get(index as number) : undefined;
    if (row === undefined) return [];
    const ref = refs?.get(index as number);
    const role = stringValue(element.role);
    const label = shownLabel(row, element.label);
    const actions = shownActions(row, element.actions);
    const childText = isTextBearingControl(role, actions)
      ? shownDescendantStaticText({
          records,
          parentPos: position,
          rows,
          parentRow: row,
          ownLabel: label,
        })
      : undefined;
    return [
      definedFields({
        index,
        role,
        label,
        text: childText,
        value:
          typeof element.value === 'string'
            ? quotedIn(row, element.value)
            : annotatedValue(row, element.value),
        actions,
        ref,
        token: ref,
        depth: numberValue(element.depth),
        enabled: booleanValue(element.enabled),
        selected: booleanValue(element.selected),
        selectedChars: shownSelectedChars(row, element.selected_chars),
        expanded: booleanValue(element.expanded),
      }),
    ];
  });
}

function shownSelectedChars(row: string, rawSelectedChars: unknown): number | undefined {
  const count = positiveInteger(rawSelectedChars);
  if (count === undefined) return undefined;
  return new RegExp(`(?:^|[\\s\\[])selected_chars=${count}(?=[\\s\\]]|$)`, 'u').test(row)
    ? count
    : undefined;
}

function shownLabel(row: string, rawLabel: unknown): string | undefined {
  if (typeof rawLabel === 'string' && rawLabel) {
    if (quotedIn(row, rawLabel) !== undefined || row.includes(`(${rawLabel})`)) {
      return rawLabel;
    }
    return undefined;
  }
  const paren = /^\s*- \[\d+\]\s+\S+\s+\(([^()\r\n]+)\)(?:\s|$)/u.exec(row);
  return paren?.[1]?.trim() || undefined;
}

function shownActions(row: string, rawActions: unknown): string[] | undefined {
  const block = /\[actions=\[([^\]]+)\]\]/u.exec(row)?.[1];
  if (!block) return undefined;
  const shown = new Set(
    block
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
  if (Array.isArray(rawActions)) {
    const matched = rawActions.filter(
      (item): item is string => typeof item === 'string' && shown.has(item),
    );
    return matched.length > 0 ? matched : undefined;
  }
  return shown.size > 0 ? [...shown] : undefined;
}

function isTextBearingControl(
  role: string | undefined,
  actions: readonly string[] | undefined,
): boolean {
  if (role && ACTIONABLE_TEXT_CONTAINER_ROLES.has(role)) return true;
  return actions?.includes('press') === true;
}

function shownTextOnChildRow(childRow: string, child: Record<string, unknown>): string | undefined {
  const fromValue = typeof child.value === 'string' ? quotedIn(childRow, child.value) : undefined;
  if (fromValue !== undefined) return fromValue.trim();
  const fromLabel = typeof child.label === 'string' ? quotedIn(childRow, child.label) : undefined;
  return fromLabel?.trim();
}

function readShownStaticChildRow(
  child: Record<string, unknown>,
  rows: ReadonlyMap<number, string>,
): string | undefined {
  if (child.role !== 'AXStaticText' || !Number.isInteger(child.element_index)) return undefined;
  const childRow = rows.get(child.element_index as number);
  return childRow ? shownTextOnChildRow(childRow, child) : undefined;
}

function collectShownChildRowsText(
  records: readonly Record<string, unknown>[],
  parentPos: number,
  rows: ReadonlyMap<number, string>,
): string | undefined {
  const parentDepth = numberValue(records[parentPos]?.depth);
  if (parentDepth === undefined || parentDepth < 1) return undefined;
  const parts: string[] = [];
  for (let i = parentPos + 1; i < records.length; i += 1) {
    const child = records[i]!;
    const childDepth = numberValue(child.depth);
    if (childDepth === undefined || childDepth <= parentDepth) break;
    const text = readShownStaticChildRow(child, rows);
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function extractStaticChildText(child: Record<string, unknown>): string {
  if (child.role !== 'AXStaticText') return '';
  const val = typeof child.value === 'string' ? child.value.trim() : '';
  if (val) return val;
  return typeof child.label === 'string' ? child.label.trim() : '';
}

/**
 * Aggregates trimmed descendant AXStaticText strings under `records[parentPos]`
 * in tree order. Shared by `interactive_only` row formatting and PTC
 * `data.elements` projection so multi-child texts match identically.
 */
export function collectDescendantStaticTexts(
  records: readonly Record<string, unknown>[],
  parentPos: number,
): string | undefined {
  const parentDepth = numberValue(records[parentPos]?.depth);
  if (parentDepth === undefined || parentDepth < 1) return undefined;
  const parts: string[] = [];
  for (let index = parentPos + 1; index < records.length; index += 1) {
    const child = records[index]!;
    const childDepth = numberValue(child.depth);
    if (childDepth === undefined || childDepth <= parentDepth) break;
    const text = extractStaticChildText(child);
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function inlinedStaticTextOnParentRow(
  records: readonly Record<string, unknown>[],
  parentPos: number,
  parentRow: string,
): string | undefined {
  const aggregated = collectDescendantStaticTexts(records, parentPos);
  if (!aggregated) return undefined;
  if (quotedIn(parentRow, aggregated) !== undefined || parentRow.includes(`(${aggregated})`)) {
    return aggregated;
  }
  return undefined;
}

function shownDescendantStaticText(input: {
  readonly records: readonly Record<string, unknown>[];
  readonly parentPos: number;
  readonly rows: ReadonlyMap<number, string>;
  readonly parentRow: string;
  readonly ownLabel: string | undefined;
}): string | undefined {
  const joined =
    collectShownChildRowsText(input.records, input.parentPos, input.rows) ??
    inlinedStaticTextOnParentRow(input.records, input.parentPos, input.parentRow);
  return joined && joined !== input.ownLabel ? joined : undefined;
}

/**
 * Rows quote payloads natively ("x") or JSON-escaped when they span lines;
 * window titles and display labels are inside JSON in the output.
 */
function quotedIn(shown: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return shown.includes(`"${value}"`) || shown.includes(JSON.stringify(value)) ? value : undefined;
}

/** Non-string AX values appear only through the host's ax_value annotation. */
function annotatedValue(row: string, value: unknown): number | boolean | undefined {
  if (typeof value !== 'boolean' && numberValue(value) === undefined) return undefined;
  return row.includes(`ax_value=${JSON.stringify(value)}`)
    ? (value as number | boolean)
    : undefined;
}

/** Screenshot size is the pixel space of x/y coordinates, reported by the driver. */
function screenshotData(
  structured: Readonly<Record<string, unknown>>,
  image: ComputerObservationInput['image'],
): Record<string, unknown> {
  if (!image) return { included: false };
  return {
    included: true,
    ...definedFields({
      width: positiveInteger(structured.screenshot_width),
      height: positiveInteger(structured.screenshot_height),
    }),
    mimeType: image.mimeType,
  };
}

function windowListData(
  structured: Readonly<Record<string, unknown>>,
  text: string,
): Record<string, unknown> {
  if (!Array.isArray(structured.windows)) return {};
  return {
    ...definedFields({
      pid: positiveInteger(structured.pid),
      note: listedWithoutWindow(structured) ? WINDOWLESS_LAUNCH_NOTE : undefined,
    }),
    windows: structured.windows.filter(isRecord).flatMap((window) => {
      const windowId = positiveInteger(window.window_id ?? window.windowId);
      const windowRef = stringValue(window.window_ref);
      if (windowId === undefined || !windowRef) return [];
      return [
        definedFields({
          windowRef,
          windowId,
          title: quotedIn(text, window.title),
          isOnScreen: booleanValue(window.is_on_screen),
          onCurrentSpace:
            window.on_current_space === null ? null : booleanValue(window.on_current_space),
          bounds: rect(window.bounds),
        }),
      ];
    }),
  };
}

/** A macOS launch that left the app running with no window to observe or address. */
export function launchedWithoutWindow(structured: Readonly<Record<string, unknown>>): boolean {
  if (process.platform !== 'darwin') return false;
  const state = isRecord(structured.launch_state) ? structured.launch_state : {};
  return (
    state.process_running === true &&
    state.window_readiness !== 'observed' &&
    Array.isArray(structured.windows) &&
    structured.windows.length === 0
  );
}

/** A macOS window_list for a running pid that reported an empty window array. */
export function listedWithoutWindow(structured: Readonly<Record<string, unknown>>): boolean {
  return (
    process.platform === 'darwin' &&
    positiveInteger(structured.pid) !== undefined &&
    Array.isArray(structured.windows) &&
    structured.windows.length === 0
  );
}

export const WINDOWLESS_LAUNCH_NOTE =
  'The app is running with no window. Open one in the background with computer_key: pid only, key "n", modifiers ["cmd"], then computer_window_list. Do not create a file or pass urls to get a window: that brings the app to the front.';

function appLaunchData(
  structured: Readonly<Record<string, unknown>>,
  text: string,
): Record<string, unknown> {
  const state = isRecord(structured.launch_state) ? structured.launch_state : {};
  const observation = isRecord(structured.observation) ? structured.observation : {};
  const coverage = isRecord(observation.coverage) ? observation.coverage : {};
  return definedFields({
    pid: positiveInteger(structured.pid),
    processRunning: booleanValue(state.process_running),
    windowReadiness: stringValue(state.window_readiness),
    observedWindowIds: Array.isArray(state.observed_window_ids)
      ? state.observed_window_ids.filter((id) => positiveInteger(id) !== undefined)
      : undefined,
    observationComplete: booleanValue(coverage.complete),
    windows: Array.isArray(structured.windows)
      ? structured.windows.filter(isRecord).flatMap((window) => {
          const windowId = positiveInteger(window.window_id);
          if (windowId === undefined) return [];
          return [
            definedFields({
              windowRef: stringValue(window.window_ref),
              windowId,
              title: quotedIn(text, window.title),
            }),
          ];
        })
      : undefined,
    note: launchedWithoutWindow(structured) ? WINDOWLESS_LAUNCH_NOTE : undefined,
  });
}

function displayListData(
  structured: Readonly<Record<string, unknown>>,
  text: string,
): Record<string, unknown> {
  const cursor = isRecord(structured.cursor) ? structured.cursor : undefined;
  return definedFields({
    coordinateSpace: stringValue(structured.coordinate_space),
    matchesNativeWindowCoordinates: booleanValue(structured.matches_native_window_coordinates),
    cursor: cursor
      ? definedFields({
          x: numberValue(cursor.x),
          y: numberValue(cursor.y),
          displayId: stringValue(cursor.display_id),
        })
      : undefined,
    displays: Array.isArray(structured.displays)
      ? structured.displays.filter(isRecord).map((display) =>
          definedFields({
            id: stringValue(display.id),
            label: quotedIn(text, display.label),
            primary: booleanValue(display.primary),
            internal: booleanValue(display.internal),
            bounds: rect(display.bounds),
            workArea: rect(display.work_area),
            scaleFactor: numberValue(display.scale_factor),
            rotation: numberValue(display.rotation),
          }),
        )
      : undefined,
  });
}

/** The output lists at most eight predicates; so does data. */
function verifyStateData(
  structured: Readonly<Record<string, unknown>>,
  image: ComputerObservationInput['image'],
): Record<string, unknown> {
  const predicates = Array.isArray(structured.predicates)
    ? structured.predicates
        .slice(0, 8)
        .filter(isRecord)
        .map((item) =>
          definedFields({
            index: numberValue(item.index),
            status: stringValue(item.status),
            unknownReason: stringValue(item.unknown_reason),
          }),
        )
    : [];
  return { predicates, ...(image ? { screenshot: screenshotData(structured, image) } : {}) };
}

function rect(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, width, height } = value;
  const numbers = [x, y, width, height].map(numberValue);
  if (numbers.some((item) => item === undefined)) return undefined;
  return { x: numbers[0]!, y: numbers[1]!, width: numbers[2]!, height: numbers[3]! };
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

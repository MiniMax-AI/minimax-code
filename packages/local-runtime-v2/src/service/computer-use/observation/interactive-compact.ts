import { isRecord, numberValue, stringValue } from '../result/action-data.js';
import { collectDescendantStaticTexts } from '../result/observation-data.js';
import { parseStructuredRecord } from './background-refusal.js';

const INTERACTIVE_OBSERVATION_ROLES: ReadonlySet<string> = new Set([
  'AXButton',
  'AXPopUpButton',
  'AXMenuButton',
  'AXLink',
  'AXTextField',
  'AXTextArea',
  'AXSearchField',
  'AXComboBox',
  'AXCheckBox',
  'AXRadioButton',
  'AXSwitch',
  'AXSlider',
  'AXTab',
  'AXTabGroup',
  'AXMenuItem',
  'AXMenuBarItem',
  'AXDisclosureTriangle',
  'AXIncrementor',
  'AXColorWell',
]);

const INTERACTIVE_OBSERVATION_ACTIONS: ReadonlySet<string> = new Set([
  'press',
  'confirm',
  'cancel',
  'pick',
  'open',
  'show_menu',
  'increment',
  'decrement',
]);

const TOKEN_GATED_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'AXRow',
  'AXOutlineRow',
  'AXScrollArea',
  'AXScrollBar',
]);

const SCROLL_CONTAINER_ROLES: ReadonlySet<string> = new Set(['AXScrollArea', 'AXScrollBar']);

const INTERACTIVE_CONTEXT_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  'AXWindow',
  'AXSheet',
  'AXDialog',
  'AXPopover',
  'AXMenuBar',
  'AXMenu',
]);

function nextMenuBarDepth(
  currentDepth: number | undefined,
  element: Record<string, unknown>,
): number | undefined {
  let depth = currentDepth;
  if (depth !== undefined && typeof element.depth === 'number' && element.depth <= depth) {
    depth = undefined;
  }
  if (element.role === 'AXMenuBar' && element.depth === 0) return 0;
  return depth;
}

function findRootMenuBarIndex(state: Record<string, unknown> | undefined): number | undefined {
  if (
    !state ||
    typeof state.filtered_element_count === 'number' ||
    !Array.isArray(state.elements)
  ) {
    return undefined;
  }
  const menu = state.elements.find(
    (element) =>
      isRecord(element) &&
      element.role === 'AXMenuBar' &&
      element.depth === 0 &&
      Number.isInteger(element.element_index),
  );
  return isRecord(menu) ? (menu.element_index as number) : undefined;
}

/** Keep large application menus from externalizing the window's actionable controls. */
export function compactApplicationMenus(
  text: string,
  record: Record<string, unknown> | undefined,
): string {
  if (text.length <= 16_000) return text;
  const menuIndex = findRootMenuBarIndex(record ? parseStructuredRecord(record) : undefined);
  if (menuIndex === undefined) return text;
  const start = text.search(new RegExp(`^- \\[${menuIndex}\\] AXMenuBar\\b`, 'mu'));
  if (start < 0 || /^- (?:\[[0-9]+\] )?AXWindow\b/mu.test(text.slice(start))) return text;
  return `${text.slice(0, start).trimEnd()}\n\nApplication menu subtree omitted from this large default observation. Window controls and their refs are retained. To inspect a menu, call computer_app_state with query set to the visible menu label (for example 文件 or File). The header total includes omitted menu elements.`;
}

/** Yields window elements while skipping top-level application menu subtrees. */
export function* windowInputElements(elements: unknown[]): Generator<Record<string, unknown>> {
  let applicationMenuDepth: number | undefined;
  for (const element of elements) {
    if (!isRecord(element)) continue;
    applicationMenuDepth = nextMenuBarDepth(applicationMenuDepth, element);
    if (applicationMenuDepth !== undefined) continue;
    yield element;
  }
}

function hasInteractiveAction(actions: unknown): boolean {
  if (!Array.isArray(actions)) return false;
  return actions.some(
    (action) => typeof action === 'string' && INTERACTIVE_OBSERVATION_ACTIONS.has(action),
  );
}

function hasNonEmptyElementToken(element: Record<string, unknown>): boolean {
  return typeof element.element_token === 'string' && element.element_token.trim().length > 0;
}

function isInteractiveControlElement(element: Record<string, unknown>): boolean {
  const role = stringValue(element.role);
  if (role && INTERACTIVE_OBSERVATION_ROLES.has(role)) return true;
  if (role && TOKEN_GATED_INTERACTIVE_ROLES.has(role) && hasNonEmptyElementToken(element)) {
    return true;
  }
  if (element.selected === true) return true;
  return hasInteractiveAction(element.actions);
}

function isKeptContainer(role: string, depth: number): boolean {
  return (depth === 0 && role === 'AXWindow') || INTERACTIVE_CONTEXT_CONTAINER_ROLES.has(role);
}

function planInteractiveRows(records: readonly Record<string, unknown>[]): {
  readonly keptIndices: ReadonlySet<number>;
  readonly inlineChildTexts: ReadonlyMap<number, string>;
} {
  const keptIndices = new Set<number>();
  const inlineChildTexts = new Map<number, string>();
  for (let i = 0; i < records.length; i += 1) {
    const element = records[i]!;
    const index = element.element_index;
    if (!Number.isInteger(index)) continue;
    const role = stringValue(element.role) ?? '';
    const depth = numberValue(element.depth) ?? 0;
    const isControl = isInteractiveControlElement(element);
    if (!isKeptContainer(role, depth) && !isControl) continue;
    keptIndices.add(index as number);
    if (!isControl || SCROLL_CONTAINER_ROLES.has(role)) continue;
    const joined = collectDescendantStaticTexts(records, i);
    if (joined) inlineChildTexts.set(index as number, joined);
  }
  return { keptIndices, inlineChildTexts };
}

function lineAlreadyShowsText(line: string, text: string): boolean {
  return (
    line.includes(`"${text}"`) || line.includes(JSON.stringify(text)) || line.includes(`(${text})`)
  );
}

const TRAILING_ROW_ANNOTATIONS =
  /(?:\s+\[(?:actions=\[[^\]]*\]|ax_[^\]"[]*(?:"(?:\\.|[^"\\])*"[^\]"[]*)*|(?:enabled|selected|expanded|focused)=[^\]]+|disabled|selected|focused|expanded|checked)\])+$/u;

function formatKeptElementLine(
  line: string,
  prefixLength: number,
  childText: string | undefined,
): string {
  if (!childText || lineAlreadyShowsText(line, childText)) return line;
  const annotationMatch = TRAILING_ROW_ANNOTATIONS.exec(line.slice(prefixLength));
  const quoted = ` ${JSON.stringify(childText)}`;
  if (!annotationMatch) return `${line}${quoted}`;
  const insertAt = prefixLength + annotationMatch.index;
  return `${line.slice(0, insertAt)}${quoted}${line.slice(insertAt)}`;
}

/**
 * Compacts dense document/WebView AX trees to interactive controls plus root/dialog
 * containers, inlining descendant AXStaticText onto each control row.
 */
function rootWindowButtonIndices(state: Record<string, unknown> | undefined): Set<number> {
  if (
    !state ||
    typeof state.filtered_element_count === 'number' ||
    !Array.isArray(state.elements)
  ) {
    return new Set();
  }
  const root = state.elements.find(
    (node) => isRecord(node) && node.role === 'AXWindow' && node.depth === 0,
  );
  if (!isRecord(root) || !Number.isInteger(root.element_index)) return new Set();
  return new Set(
    state.elements
      .filter(
        (node): node is Record<string, unknown> =>
          isRecord(node) &&
          node.role === 'AXButton' &&
          node.parent_index === root.element_index &&
          Number.isInteger(node.element_index),
      )
      .map((node) => node.element_index as number),
  );
}

/** Keep window-owned buttons discoverable when a large document tree is externalized. */
export function summarizeWindowButtons(text: string, record: Record<string, unknown> = {}): string {
  if (text.length <= 16_000 || record.isError === true) return text;
  const state = parseStructuredRecord(record);
  if (isUnresolvedWindowState(state)) return text;
  const indices = rootWindowButtonIndices(state);
  if (indices.size === 0) return text;
  const lines = text
    .split('\n')
    .filter((line) => {
      const match = /^\s*- \[(\d+)\] AXButton\b/u.exec(line);
      return Boolean(match && indices.has(Number(match[1])));
    })
    .slice(0, 12);
  if (lines.length === 0) return text;
  return `Window AXButton controls (up to 12 under the rendered window root; native layout containers may be collapsed; not semantic labels). Identify controls from a fresh screenshot before acting; do not infer close/minimize from order or position alone.\n${lines.map((line) => line.trim()).join('\n')}\n\nFull window observation follows:\n${text}`;
}

export function filterInteractiveObservationRows(
  stateText: string,
  state: Record<string, unknown> | undefined,
): string {
  if (!state || !Array.isArray(state.elements)) return stateText;
  const explicitQuery = typeof state.filtered_element_count === 'number';
  const records = explicitQuery
    ? state.elements.filter(isRecord)
    : [...windowInputElements(state.elements)];
  const { keptIndices, inlineChildTexts } = planInteractiveRows(records);
  const out: string[] = [];
  for (const line of stateText.split('\n')) {
    if (!/^\s*- /u.test(line)) {
      out.push(line);
      continue;
    }
    const match = /^(\s*- \[(\d+)\])(.*)$/u.exec(line);
    if (!match) continue;
    const elementIndex = Number(match[2]);
    if (!keptIndices.has(elementIndex)) continue;
    out.push(formatKeptElementLine(line, match[1]!.length, inlineChildTexts.get(elementIndex)));
  }
  return out.join('\n');
}

function isUnresolvedWindowState(state: Record<string, unknown> | undefined): boolean {
  return (
    typeof state?.degraded_reason === 'string' &&
    state.degraded_reason.startsWith('ax_window_unresolved')
  );
}

function isUnlabeledRootChromeButton(
  element: Record<string, unknown>,
  rootIndex: number | undefined,
): boolean {
  if (rootIndex === undefined || element.role !== 'AXButton') return false;
  return !element.label && !element.value && element.parent_index === rootIndex;
}

function isActionableInteractiveControl(
  element: Record<string, unknown>,
  root: Record<string, unknown> | undefined,
  rootIndex: number | undefined,
): boolean {
  if (element === root || isUnlabeledRootChromeButton(element, rootIndex)) return false;
  const token = element.element_token;
  const hasToken = typeof token === 'string' && token.trim().length > 0;
  return hasToken && isInteractiveControlElement(element);
}

function hasInteractiveWindowControl(elements: readonly Record<string, unknown>[]): boolean {
  const root = elements.find(
    (node) => node.role === 'AXWindow' && (node.depth === 0 || node.depth === undefined),
  );
  const rootIndex = Number.isInteger(root?.element_index)
    ? (root!.element_index as number)
    : undefined;
  return elements.some((element) => isActionableInteractiveControl(element, root, rootIndex));
}

function parseImagelessResolvedWindowState(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || value.isError === true) return undefined;
  if (Array.isArray(value.images) && value.images.length > 0) return undefined;
  const state = parseStructuredRecord(value);
  if (!state || isUnresolvedWindowState(state) || !Array.isArray(state.elements)) return undefined;
  return state;
}

/**
 * Decides whether a window read without `include_screenshot` exposed zero usable
 * controls and should automatically re-read once with a screenshot attached.
 * Under `interactive_only`, non-interactive static text (which `filterInteractiveObservationRows`
 * drops) never blocks the screenshot fallback.
 */
export function shouldAutoFallbackToWindowScreenshot(
  value: unknown,
  input: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (input?.include_screenshot !== undefined) return false;
  if (typeof input?.query === 'string' && input.query.trim().length > 0) return false;
  const state = parseImagelessResolvedWindowState(value);
  if (!state) return false;
  const rawElements = state.elements as unknown[];
  if (rawElements.length === 0 || state.degraded === true) return true;
  if (input?.interactive_only !== true) return false;
  return !hasInteractiveWindowControl([...windowInputElements(rawElements)]);
}

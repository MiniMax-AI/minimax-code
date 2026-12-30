/**
 * What the host remembers about the windows a session has read: a short ref per
 * control that survives re-reads (driver element tokens die with their snapshot),
 * and the last full read of each window, so an action can report what it changed
 * instead of the model reading the whole tree again.
 */

/** One observation of a window, as computerUseToolResult parsed it. */
export interface WindowObservationInput {
  readonly windowRef: string;
  readonly pid: number | undefined;
  /** Query or depth/size limited read: the elements are a subset of the window. */
  readonly partial: boolean;
  /** False for a host-internal read: the model never saw it, so it is not a "before". */
  readonly updatesBaseline: boolean;
  readonly elements: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** element_index -> driver token, only for controls that can be acted on. */
  readonly tokens: ReadonlyMap<number, string>;
  /** element_index -> compact row text, without indentation, `- ` and index. */
  readonly rowBodies: ReadonlyMap<number, string>;
  /** Rows of the tree without an index (labels, static text). */
  readonly textRows: readonly string[];
}

/**
 * What pixel x/y of a window map to on the driver, as far as the host can tell:
 * - none: no screenshot; the driver refuses x/y (screenshot_context_missing).
 * - seen: a screenshot the model saw in full, or a zoom's of the same size taken while
 *   such a screenshot still applied.
 * - unseen: a screenshot only computer_zoom took while the model's full screenshot no
 *   longer applied (or had another size). The driver would map x/y to it, but the
 *   model's x/y came from another image, so the host refuses them.
 */
export type PixelContext = 'none' | 'seen' | 'unseen';

type ScreenshotSize = PixelRead['screenshot'];

/** Both sizes known and equal: the same pixel space. */
function sameScreenshotSize(before: ScreenshotSize, after: ScreenshotSize): boolean {
  if (before?.width === undefined || before.height === undefined) return false;
  return before.width === after?.width && before.height === after.height;
}

/** One read of a window as the driver's pixel context sees it. */
export interface PixelRead {
  /** Size of the screenshot the read carried; undefined for a read without one or a failed read. */
  readonly screenshot: { readonly width?: number; readonly height?: number } | undefined;
  /** The model got this read's screenshot in full (false for zoom and host-internal reads). */
  readonly seen: boolean;
}

export type RefResolution =
  | { readonly status: 'resolved'; readonly token: string }
  /** The ref exists but a later read (of this window or another of its process) dropped its token. */
  | { readonly status: 'stale'; readonly windowRef: string; readonly pid: number | undefined }
  | { readonly status: 'unknown' };

interface ObservedRow {
  readonly id: number;
  readonly parentId: number | undefined;
  readonly role: string;
  readonly label: string;
  readonly ref: string | undefined;
  readonly body: string;
  readonly value: string | undefined;
  readonly enabled: boolean | undefined;
  readonly selected: boolean | undefined;
  readonly expanded: boolean | undefined;
}

/** Last full read of a window; the before and after of a change list. */
export interface WindowBaseline {
  readonly rows: readonly ObservedRow[];
  readonly textRows: readonly string[];
}

interface ElementNode {
  readonly index: number;
  readonly parentIndex: number | undefined;
  readonly role: string;
  readonly label: string;
  readonly element: Readonly<Record<string, unknown>>;
}

interface WindowEntry {
  pid: number | undefined;
  /** Identity -> control id; an id is never given to another identity. */
  readonly identities: Map<string, number>;
  readonly issuedRefs: Set<string>;
  /** Ref -> driver token of the latest read that listed the control. */
  tokens: Map<string, string>;
  /** The latest read did not cover the whole window, so absent refs may still exist. */
  partial: boolean;
  baseline: WindowBaseline | undefined;
  /** What x/y map to on the driver (see PixelContext). */
  pixels: PixelContext;
  /** Size of the screenshot `pixels` refers to. */
  pixelSize: { readonly width?: number; readonly height?: number } | undefined;
  /** Static guidance paragraphs were already emitted in an earlier read of this window. */
  boilerplateShown: boolean;
  /**
   * Refs a query read gave controls the last full read did not have, keyed by the
   * read's grouping; the next full read adopts them by role and label.
   */
  readonly queryOnly: Map<string, { readonly id: number; readonly roleLabel: string }>;
}

const MAX_WINDOWS_PER_SESSION = 32;
const MAX_SESSIONS = 64;
const MAX_CHANGE_LINES = 40;
const MAX_ROW_CHARS = 200;
const MAX_VALUE_CHARS = 80;
const CHANGE_CONTEXT_CHARS = 20;

const OBJECT_REPLACEMENT = /\uFFFC/gu;

const CHANGE_FIELDS = ['value', 'enabled', 'selected', 'expanded'] as const;

export function isElementRef(value: unknown): value is string {
  return typeof value === 'string' && /^e[1-9]\d*$/u.test(value);
}

/**
 * Models pass a ref; the driver only knows the token of its latest snapshot. An
 * unusable ref fails before the driver is called, so nothing was started.
 */
export function resolveElementRef(
  observations: WindowObservations,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const ref = payload.element_token;
  if (!isElementRef(ref)) return payload;
  const windowRef = typeof payload.window_ref === 'string' ? payload.window_ref : undefined;
  const resolved = observations.resolve(windowRef, ref);
  if (resolved.status === 'resolved') return { ...payload, element_token: resolved.token };
  const reason =
    resolved.status === 'stale'
      ? 'a newer read of this application replaced its target'
      : 'it is not in the latest read of this window';
  throw Object.assign(
    new Error(
      `computer_stale_ref: ${ref} cannot be used because ${reason}. Read the window again with computer_app_state and use a ref from that result.`,
    ),
    { code: 'computer_stale_ref', completion: 'not_started' },
  );
}

/** The driver's window_ref, `w:<pid>:<window id>`; models corrupt it, so they see `w1`. */
const DRIVER_WINDOW_REF = /\bw:\d+:\d+\b/gu;

/**
 * A short window ref in `window_ref` becomes the driver's, and so does a bare window id
 * with a pid (`fallbackPid` is a batch's top-level pid); an unknown ref fails.
 */
export function resolveWindowRef(
  observations: WindowObservations,
  payload: Record<string, unknown>,
  fallbackPid?: unknown,
): Record<string, unknown> {
  const ref = payload.window_ref;
  if (typeof ref === 'string' && /^[1-9]\d*$/u.test(ref)) {
    // Models copy window_id=... from a read header into window_ref.
    const pid = payload.pid ?? fallbackPid;
    if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
      return { ...payload, window_ref: `w:${pid}:${ref}` };
    }
    throw windowRefError(
      'computer_invalid_window_ref',
      `${ref} is a window id, not a window_ref. Pass the window_ref (such as w1) from computer_window_list.`,
    );
  }
  if (typeof ref !== 'string' || !/^w[1-9]\d*$/u.test(ref)) return payload;
  const windowRef = observations.driverWindowRef(ref);
  if (windowRef !== undefined) return { ...payload, window_ref: windowRef };
  throw windowRefError(
    'computer_unknown_window_ref',
    `${ref} is not a window ref of this session. Call computer_window_list with the application's pid and use a window_ref from that result.`,
  );
}

function windowRefError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code, completion: 'not_started' });
}

/** Refs and baselines of one session; numbering is shared by its windows. */
export class WindowObservations {
  private nextId = 1;
  private nextWindow = 1;
  /** Driver window_ref -> short ref, and back; kept for the session like element refs. */
  private readonly shortWindowRefs = new Map<string, string>();
  private readonly driverWindowRefs = new Map<string, string>();
  private readonly windows = new Map<string, WindowEntry>();

  /** Refs of this read by element_index; only rows with a driver token get one. */
  record(input: WindowObservationInput): ReadonlyMap<number, string> {
    const entry = this.touchWindow(input.windowRef);
    entry.pid = input.pid;
    const nodes = elementNodes(input.elements, input.partial);
    const ids = input.partial ? this.matchPartial(entry, nodes) : this.matchFull(entry, nodes);
    const refs = new Map<number, string>();
    const tokens = new Map<string, string>();
    for (const node of nodes) {
      const id = ids.get(node.index);
      const token = input.tokens.get(node.index);
      if (id === undefined || token === undefined) continue;
      const ref = `e${id}`;
      refs.set(node.index, ref);
      tokens.set(ref, token);
      entry.issuedRefs.add(ref);
    }
    entry.tokens = tokens;
    entry.partial = input.partial;
    if (!input.partial) entry.queryOnly.clear();
    this.invalidateSiblingWindows(entry);
    if (!input.partial && input.updatesBaseline) {
      entry.baseline = {
        rows: baselineRows(nodes, ids, refs, input.rowBodies),
        textRows: input.textRows.map(normalizedText),
      };
    }
    return refs;
  }

  has(windowRef: string): boolean {
    return this.windows.has(windowRef);
  }

  /**
   * Returns true if static per-window guidance was already emitted in this session;
   * marks it shown when `markShown` is true so later reads stay compact without
   * mutating earlier messages in history.
   */
  noteWindowBoilerplate(windowRef: string, markShown: boolean): boolean {
    const existing = this.windows.get(windowRef);
    const alreadyShown = existing?.boilerplateShown === true;
    if (markShown) {
      const entry = this.touchWindow(windowRef);
      entry.boilerplateShown = true;
    }
    return alreadyShown;
  }

  /**
   * A read of this window, with or without elements, succeeded or not. On the native
   * driver (0.34.1, measured) a read without a screenshot (a query, one with no matching
   * element, the host's re-read after an element action) ends the window's pixel
   * context and one with a screenshot starts it; a read of another window of the same
   * process changes neither. A failed read is counted as ending it.
   */
  notePixelRead(windowRef: string, pid: number | undefined, read: PixelRead): PixelContext {
    if (!read.screenshot && !this.windows.has(windowRef)) return 'none';
    const entry = this.touchWindow(windowRef);
    if (pid !== undefined) entry.pid ??= pid;
    const size = read.screenshot;
    if (!size) {
      entry.pixels = 'none';
      entry.pixelSize = undefined;
      return entry.pixels;
    }
    const kept = entry.pixels === 'seen' && sameScreenshotSize(entry.pixelSize, size);
    entry.pixels = read.seen || kept ? 'seen' : 'unseen';
    entry.pixelSize = size;
    return entry.pixels;
  }

  pixelContext(windowRef: string): PixelContext {
    return this.windows.get(windowRef)?.pixels ?? 'none';
  }

  /**
   * A Computer Use call that throws (even one refused before the driver, such as an
   * invalid argument) releases the lease, and its end_session drops every snapshot of
   * the session (measured), so no window keeps a pixel context.
   */
  endPixelContexts(): void {
    for (const entry of this.windows.values()) {
      entry.pixels = 'none';
      entry.pixelSize = undefined;
    }
  }

  baseline(windowRef: string): WindowBaseline | undefined {
    return this.windows.get(windowRef)?.baseline;
  }

  driverWindowRef(shortRef: string): string | undefined {
    return this.driverWindowRefs.get(shortRef);
  }

  /** Every driver window_ref in a result (text or PTC data) replaced by its short ref. */
  shortenWindowRefs<T>(value: T): T {
    if (typeof value === 'string') {
      return value.replace(DRIVER_WINDOW_REF, (ref) => this.shortWindowRef(ref)) as T;
    }
    if (Array.isArray(value))
      return value.map((item: unknown) => this.shortenWindowRefs(item)) as T;
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, this.shortenWindowRefs(field)]),
    ) as T;
  }

  private shortWindowRef(windowRef: string): string {
    const known = this.shortWindowRefs.get(windowRef);
    if (known !== undefined) return known;
    const shortRef = `w${this.nextWindow++}`;
    this.shortWindowRefs.set(windowRef, shortRef);
    this.driverWindowRefs.set(shortRef, windowRef);
    return shortRef;
  }

  /** Without a window_ref the ref finds its window: refs are unique across a session. */
  resolve(windowRef: string | undefined, ref: string): RefResolution {
    const found = [...this.windows].find(([key, candidate]) =>
      windowRef === undefined ? candidate.issuedRefs.has(ref) : key === windowRef,
    );
    const [key, entry] = found ?? [];
    if (key === undefined || !entry?.issuedRefs.has(ref)) return { status: 'unknown' };
    const token = entry.tokens.get(ref);
    if (token !== undefined) return { status: 'resolved', token };
    return entry.partial
      ? { status: 'stale', windowRef: key, pid: entry.pid }
      : { status: 'unknown' };
  }

  private touchWindow(windowRef: string): WindowEntry {
    const entry: WindowEntry = this.windows.get(windowRef) ?? {
      pid: undefined,
      identities: new Map(),
      issuedRefs: new Set(),
      tokens: new Map(),
      partial: true,
      baseline: undefined,
      pixels: 'none',
      pixelSize: undefined,
      boilerplateShown: false,
      queryOnly: new Map(),
    };
    this.windows.delete(windowRef);
    this.windows.set(windowRef, entry);
    if (this.windows.size > MAX_WINDOWS_PER_SESSION) {
      this.windows.delete(this.windows.keys().next().value as string);
    }
    return entry;
  }

  /**
   * The driver keeps one snapshot per process, so this read killed the others' tokens.
   * Their pixel context stays: on the driver a sibling's read, with or without a
   * screenshot, leaves this window's x/y mapped (measured).
   */
  private invalidateSiblingWindows(current: WindowEntry): void {
    if (current.pid === undefined) return;
    for (const entry of this.windows.values()) {
      if (entry === current || entry.pid !== current.pid) continue;
      entry.tokens = new Map();
      entry.partial = true;
    }
  }

  /** Top-down, so a child's identity builds on its parent's stable id, not its label. */
  private matchFull(entry: WindowEntry, nodes: readonly ElementNode[]): Map<number, number> {
    const ids = new Map<number, number>();
    const present = new Set(nodes.map((node) => node.index));
    const children = new Map<number | undefined, ElementNode[]>();
    for (const node of nodes) {
      const parent =
        node.parentIndex !== undefined && present.has(node.parentIndex)
          ? node.parentIndex
          : undefined;
      children.set(parent, [...(children.get(parent) ?? []), node]);
    }
    const queue: Array<number | undefined> = [undefined];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const parent = queue[cursor];
      const siblings = children.get(parent);
      if (!siblings) continue;
      const parentId = parent === undefined ? undefined : ids.get(parent);
      this.matchSiblings({ entry, siblings, parentId, ids });
      queue.push(...siblings.map((node) => node.index));
    }
    return ids;
  }

  private matchSiblings(input: {
    entry: WindowEntry;
    siblings: readonly ElementNode[];
    parentId: number | undefined;
    ids: Map<number, number>;
  }): void {
    const { entry, siblings, parentId, ids } = input;
    const ordinals = new Map<string, number>();
    const pending: Array<{ node: ElementNode; key: string }> = [];
    const matched = new Set<number>();
    for (const node of siblings) {
      const base = `${parentId ?? ''}\0${node.role}\0${node.label}`;
      const ordinal = ordinals.get(base) ?? 0;
      ordinals.set(base, ordinal + 1);
      const key = `${base}\0${ordinal}`;
      const id = entry.identities.get(key);
      if (id === undefined) {
        pending.push({ node, key });
      } else {
        ids.set(node.index, id);
        matched.add(id);
      }
    }
    for (const { node, key } of pending) {
      const id = this.unmatchedControlId(entry, node, parentId === undefined, matched);
      entry.identities.set(key, id);
      ids.set(node.index, id);
    }
  }

  /** No identity matched: a retitled root, a control first seen through a query, or a new one. */
  private unmatchedControlId(
    entry: WindowEntry,
    node: ElementNode,
    isRoot: boolean,
    matched: ReadonlySet<number>,
  ): number {
    const renamed = isRoot ? renamedRoot(entry, node, matched) : undefined;
    if (!renamed) return adoptQueryOnly(entry, node) ?? this.nextId++;
    for (const [known, id] of entry.identities) {
      if (id === renamed.id) entry.identities.delete(known);
    }
    return renamed.id;
  }

  /**
   * A partial read lacks the siblings and often the parents an identity needs, so its
   * rows are matched against the last full read by role and label, in document order.
   */
  private matchPartial(entry: WindowEntry, nodes: readonly ElementNode[]): Map<number, number> {
    const known = new Map<string, ObservedRow[]>();
    for (const row of entry.baseline?.rows ?? []) {
      const key = `${row.role}\0${row.label}`;
      known.set(key, [...(known.get(key) ?? []), row]);
    }
    const ids = new Map<number, number>();
    const taken = new Map<string, number>();
    for (const node of nodes) {
      const parentId = node.parentIndex === undefined ? undefined : ids.get(node.parentIndex);
      const base = `${node.role}\0${node.label}`;
      const group = `${base}\0${parentId ?? ''}`;
      const ordinal = taken.get(group) ?? 0;
      taken.set(group, ordinal + 1);
      const row = (known.get(base) ?? []).filter(
        (candidate) => parentId === undefined || candidate.parentId === parentId,
      )[ordinal];
      ids.set(node.index, row?.id ?? this.queryOnlyId(entry, node, `${group}\0${ordinal}`));
    }
    return ids;
  }

  private queryOnlyId(entry: WindowEntry, node: ElementNode, key: string): number {
    const known = entry.queryOnly.get(key);
    if (known !== undefined) return known.id;
    const id = this.nextId++;
    entry.queryOnly.set(key, { id, roleLabel: `${node.role}\0${node.label}` });
    return id;
  }
}

/** A control first seen through a query keeps that ref when a full read finds it. */
function adoptQueryOnly(entry: WindowEntry, node: ElementNode): number | undefined {
  const roleLabel = `${node.role}\0${node.label}`;
  for (const [key, candidate] of entry.queryOnly) {
    if (candidate.roleLabel !== roleLabel) continue;
    entry.queryOnly.delete(key);
    return candidate.id;
  }
  return undefined;
}

/**
 * A retitled window root would otherwise take every identity below it along.
 * Only the root is matched this way: a list row that scrolled out and the one
 * that scrolled in are different controls, however alike they look.
 */
function renamedRoot(
  entry: WindowEntry,
  node: ElementNode,
  matched: ReadonlySet<number>,
): ObservedRow | undefined {
  const candidates = (entry.baseline?.rows ?? []).filter(
    (row) => row.parentId === undefined && row.role === node.role && !matched.has(row.id),
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

function elementNodes(
  elements: ReadonlyArray<Readonly<Record<string, unknown>>>,
  partial: boolean,
): ElementNode[] {
  const nodes: ElementNode[] = [];
  const ancestors: Array<{ depth: number; index: number }> = [];
  for (const element of elements) {
    const index = element.element_index;
    if (typeof index !== 'number' || !Number.isInteger(index)) continue;
    const treeParent = depthParent(ancestors, element.depth, index);
    const structuredParent = Number.isInteger(element.parent_index)
      ? (element.parent_index as number)
      : undefined;
    nodes.push({
      index,
      // A partial read's depth points at whichever matching row came before.
      parentIndex: structuredParent ?? (partial ? undefined : treeParent),
      role: typeof element.role === 'string' ? element.role : '',
      label: typeof element.label === 'string' ? normalizedText(element.label) : '',
      element,
    });
  }
  return nodes;
}

/** Keeps `ancestors` as the open path of a depth-ordered tree; the parent of this row. */
function depthParent(
  ancestors: Array<{ depth: number; index: number }>,
  depth: unknown,
  index: number,
): number | undefined {
  if (typeof depth !== 'number') return ancestors.at(-1)?.index;
  while ((ancestors.at(-1)?.depth ?? -1) >= depth) ancestors.pop();
  const parent = ancestors.at(-1)?.index;
  ancestors.push({ depth, index });
  return parent;
}

function baselineRows(
  nodes: readonly ElementNode[],
  ids: ReadonlyMap<number, number>,
  refs: ReadonlyMap<number, string>,
  bodies: ReadonlyMap<number, string>,
): ObservedRow[] {
  return nodes.flatMap((node) => {
    const id = ids.get(node.index);
    const body = bodies.get(node.index);
    if (id === undefined || body === undefined) return [];
    return [
      {
        id,
        parentId: node.parentIndex === undefined ? undefined : ids.get(node.parentIndex),
        role: node.role,
        label: node.label,
        ref: refs.get(node.index),
        body,
        value: rowValue(node.element.value),
        enabled: booleanField(node.element.enabled),
        selected: booleanField(node.element.selected),
        expanded: booleanField(node.element.expanded),
      },
    ];
  });
}

function rowValue(value: unknown): string | undefined {
  if (typeof value === 'string') return normalizedText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function booleanField(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Embedded-object placeholders count a control's children; they carry no text. */
function normalizedText(value: string): string {
  return value.replace(OBJECT_REPLACEMENT, '').trim();
}

/** The change list of an action result: what differs between two full reads. */
export function formatWindowChanges(before: WindowBaseline, after: WindowBaseline): string {
  const previous = new Map(before.rows.map((row) => [row.id, row]));
  const current = new Set(after.rows.map((row) => row.id));
  const changed = after.rows.flatMap((row) => {
    const old = previous.get(row.id);
    return old ? changeLine(old, row) : [];
  });
  const added = after.rows.filter((row) => !previous.has(row.id)).map((row) => `+ ${rowText(row)}`);
  const removed = before.rows
    .filter((row) => !current.has(row.id))
    .map((row) => `- ${row.ref ?? clip(row.body, MAX_ROW_CHARS)}`);
  const lines = [
    ...changed,
    ...added,
    ...multisetDifference(after.textRows, before.textRows).map(
      (row) => `+ ${clip(row, MAX_ROW_CHARS)}`,
    ),
    ...removed,
    ...multisetDifference(before.textRows, after.textRows).map(
      (row) => `- ${clip(row, MAX_ROW_CHARS)}`,
    ),
  ];
  if (lines.length === 0) return 'No accessible change in this window.';
  const header = 'Changes in this window since the previous read:';
  if (lines.length <= MAX_CHANGE_LINES) return [header, ...lines].join('\n');
  const hidden = lines.length - MAX_CHANGE_LINES;
  return [
    header,
    ...lines.slice(0, MAX_CHANGE_LINES),
    `… ${hidden} more changes not listed; computer_app_state shows the full window.`,
  ].join('\n');
}

function changeLine(before: ObservedRow, after: ObservedRow): string[] {
  const parts: string[] = [];
  if (before.label !== after.label) parts.push(changePart('label', before.label, after.label));
  for (const field of CHANGE_FIELDS) {
    if (before[field] !== after[field]) {
      parts.push(changePart(field, before[field], after[field]));
    }
  }
  if (parts.length === 0) return [];
  return [`~ ${after.ref ?? clip(after.body, MAX_ROW_CHARS)}: ${parts.join('; ')}`];
}

function changePart(field: string, before: unknown, after: unknown): string {
  if (typeof before !== 'string' || typeof after !== 'string') {
    return `${field} ${JSON.stringify(before) ?? 'none'} -> ${JSON.stringify(after) ?? 'none'}`;
  }
  const [shownBefore, shownAfter] = clipDifference(before, after);
  return `${field} ${JSON.stringify(shownBefore)} -> ${JSON.stringify(shownAfter)}`;
}

/** Long values are clipped around the first difference, where the edit is visible. */
function clipDifference(before: string, after: string): string[] {
  let common = 0;
  while (common < before.length && before[common] === after[common]) common += 1;
  const start = Math.max(0, common - CHANGE_CONTEXT_CHARS);
  return [before, after].map(
    (value) => `${start > 0 ? '…' : ''}${clip(value.slice(start), MAX_VALUE_CHARS)}`,
  );
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function rowText(row: ObservedRow): string {
  const body = clip(row.body, MAX_ROW_CHARS);
  return row.ref ? `${row.ref} ${body}` : body;
}

function multisetDifference(left: readonly string[], right: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of right) counts.set(value, (counts.get(value) ?? 0) + 1);
  return left.filter((value) => {
    const remaining = counts.get(value) ?? 0;
    if (remaining === 0) return true;
    counts.set(value, remaining - 1);
    return false;
  });
}

const sessions = new Map<string, WindowObservations>();

/** Bounded because a session never announces its end to this layer. */
export function sessionObservations(sessionId: string): WindowObservations {
  const observations = sessions.get(sessionId) ?? new WindowObservations();
  sessions.delete(sessionId);
  sessions.set(sessionId, observations);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
  return observations;
}

/**
 * `mcode:surface-runtime`: the code a compiled surface bundle runs inside an Island sandbox (the
 * Desktop `srcdoc` frame and the `/testing` VM run the same text). It provides the 13 inner element
 * functions, `createPortal` and the JSX runtime surface modules import from the SDK,
 * and the driver that mounts surface instances, exports their trees as plain JSON and talks to the
 * host over one message channel.
 *
 * Platform-neutral ES2022: no DOM, no Node modules. Every intrinsic and prototype method the
 * driver relies on comes from `./intrinsics.js`, captured at module init before plugin code can
 * replace it; see that module for the coding rules this file follows.
 */

import { ELEMENT_CATALOG, ISLAND_INNER_ELEMENTS } from './catalog.js';
import type { IslandElementName } from './catalog.js';
import {
  appendItem,
  charCodeAt,
  defineData,
  defineProperty,
  freeze,
  getterDescriptor,
  hasOwn,
  includesString,
  isArray,
  isFiniteNumber,
  isSafeInteger,
  mapClear,
  mapDelete,
  mapGet,
  mapSet,
  mapSize,
  mathMax,
  objectKeys,
  promiseResolve,
  promiseThen,
  sameValue,
  SafeError,
  SafeMap,
  SafeRangeError,
  SafeSet,
  SafeString,
  SafeTypeError,
  SafeWeakSet,
  setHas,
  stringSlice,
  weakSetAdd,
  weakSetHas,
} from './intrinsics.js';
import { cloneIslandPlainJson, stringifyPlainJson } from './island-limits.js';
import type { IslandLimits } from './island-limits.js';
import { ICON_NAMES, Icon } from './tokens.js';
import type { Json } from './tree.js';

export { Icon, ICON_NAMES };

/** Enters the compiled bundle hash: a protocol or behavior change bumps it. */
export const SURFACE_RUNTIME_VERSION = '4';

// ── Elements and JSX ────────────────────────────────────────────────────────────────────────────

/** An element as a surface builds it: callback props still hold functions until the tree export. */
export interface SurfaceElement {
  readonly type: IslandElementName;
  readonly key?: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children?: readonly SurfaceNode[];
}

export type SurfaceNode = string | SurfaceElement;

/** What a surface render function returns; `null | undefined | false | []` draws nothing. */
export type SurfaceTree = SurfaceNode | readonly SurfaceNode[] | null | undefined | false;

type ElementProps = Readonly<Record<string, unknown>> | null | undefined;
type JsxType = IslandElementName | ((props: never) => unknown);

const INNER = new SafeSet<string>(ISLAND_INNER_ELEMENTS);
const RESERVED_PORTAL_ANCHOR_SCOPE = '@portal-anchor';

function isInnerElement(value: unknown): value is IslandElementName {
  return typeof value === 'string' && setHas(INNER, value);
}

function createElement(
  name: IslandElementName,
  props: ElementProps,
  explicitKey?: unknown,
): SurfaceElement {
  const spec = ELEMENT_CATALOG[name];
  const out: Record<string, unknown> = {};
  let key = explicitKey;
  let children: unknown;
  const source = props ?? {};
  const keys = objectKeys(source);
  for (let index = 0; index < keys.length; index += 1) {
    const prop = keys[index] as string;
    const value = source[prop];
    if (prop === 'children') {
      children = value;
    } else if (prop === 'key') {
      if (key === undefined || key === null) key = value;
    } else if (value !== undefined) {
      if (
        (name === 'Box' && prop === 'scope' && value === RESERVED_PORTAL_ANCHOR_SCOPE) ||
        (prop === 'hover' &&
          typeof value === 'object' &&
          value !== null &&
          hasOwn(value, 'scope') &&
          (value as { readonly scope?: unknown }).scope === RESERVED_PORTAL_ANCHOR_SCOPE)
      ) {
        throw new SafeError('Scope "@portal-anchor" is reserved for createPortal');
      }
      if (typeof value === 'function' && !includesString(spec.callbacks, prop)) {
        throw new SafeTypeError(`<${name}> does not accept a function for "${prop}"`);
      }
      defineData(out, prop, value);
    }
  }
  const nodes = normalizeChildren(children);
  if (nodes.length > 0 && spec.children === 'none') {
    throw new SafeTypeError(`<${name}> does not take children`);
  }
  if (spec.children === 'text') {
    for (let index = 0; index < nodes.length; index += 1) {
      if (typeof nodes[index] !== 'string')
        throw new SafeTypeError(`<${name}> children must be text`);
    }
  }
  return freeze({
    type: name,
    ...(key === undefined || key === null ? {} : { key: SafeString(key) }),
    props: freeze(out),
    ...(nodes.length > 0 ? { children: freeze(nodes) } : {}),
  });
}

/** Flattens arrays and fragments, drops `null / undefined / boolean / ''`, stringifies numbers. */
function normalizeChildren(value: unknown): SurfaceNode[] {
  const out: SurfaceNode[] = [];
  const visit = (child: unknown): void => {
    if (child === null || child === undefined || typeof child === 'boolean' || child === '') return;
    if (isArray(child)) {
      const length = child.length;
      for (let index = 0; index < length; index += 1) {
        if (!hasOwn(child, index)) throw new SafeTypeError('Sparse children array is not allowed');
        visit(child[index]);
      }
    } else if (typeof child === 'string') {
      appendItem(out, child);
    } else if (typeof child === 'number') {
      appendItem(out, SafeString(child));
    } else if (
      typeof child === 'object' &&
      typeof (child as { type?: unknown }).type === 'string'
    ) {
      appendItem(out, child as SurfaceElement);
    } else {
      throw new SafeTypeError(`Unsupported child of type ${typeof child}; render elements or text`);
    }
  };
  visit(value);
  return out;
}

function portalWrap(
  nodes: readonly SurfaceNode[],
  target: true | 'site',
  preserveContainer: boolean,
): SurfaceElement | null {
  if (nodes.length === 0) return null;
  const only = nodes[0];
  if (
    !preserveContainer &&
    nodes.length === 1 &&
    typeof only === 'object' &&
    isInnerElement(only.type) &&
    (!hasOwn(only.props, 'portal') || only.props.portal === undefined)
  ) {
    const props = { ...only.props };
    defineData(props, 'portal', target);
    return freeze({ ...only, props: freeze(props) });
  }
  return createElement('Box', { portal: target, children: nodes });
}

export function createPortal(children?: unknown, anchor?: unknown): SurfaceElement | null {
  const preserveContainer = isArray(children);
  const nodes = normalizeChildren(children);
  if (anchor === undefined || anchor === 'site') {
    return portalWrap(nodes, anchor === 'site' ? 'site' : true, preserveContainer);
  }
  const anchors = normalizeChildren(anchor);
  const portalled = portalWrap(nodes, true, preserveContainer);
  if (anchors.length === 0) return portalled;
  if (portalled) appendItem(anchors, portalled);
  // Only this wrapper can establish the implicit hover scope for a component anchor.
  return freeze({
    type: 'Box',
    props: freeze({ direction: 'row', align: 'center', scope: RESERVED_PORTAL_ANCHOR_SCOPE }),
    children: freeze(anchors),
  });
}

const element =
  (name: IslandElementName) =>
  (props?: ElementProps): SurfaceElement =>
    createElement(name, props);

export const Box = element('Box');
export const Text = element('Text');
export const Markdown = element('Markdown');
export const Code = element('Code');
export const Tag = element('Tag');
export const Button = element('Button');
export const Input = element('Input');
export const Select = element('Select');
export const Switch = element('Switch');
export const Spinner = element('Spinner');
export const Progress = element('Progress');
export const Link = element('Link');
export const Svg = element('Svg');

const ELEMENTS = freeze({
  Box,
  Text,
  Markdown,
  Code,
  Tag,
  Button,
  Input,
  Select,
  Switch,
  Spinner,
  Progress,
  Link,
  Svg,
});

export function Fragment(props: { readonly children?: unknown }): SurfaceNode[] {
  return normalizeChildren(props.children);
}

export function jsx(type: JsxType, props: ElementProps, key?: string | number): unknown {
  if (typeof type === 'string') {
    if (!isInnerElement(type))
      throw new SafeTypeError(`<${SafeString(type)}> cannot be drawn inside an Island`);
    return createElement(type, props, key);
  }
  if (typeof type !== 'function') throw new SafeTypeError('JSX element type must be a function');
  const merged = key === undefined ? (props ?? {}) : { ...props, key };
  return (type as (props: unknown) => unknown)(merged);
}

export const jsxs = jsx;

export function jsxDEV(type: JsxType, props: ElementProps, key?: string | number): unknown {
  return jsx(type, props, key);
}

// ── Wire protocol ───────────────────────────────────────────────────────────────────────────────

export interface IslandPointerEvent {
  readonly type: 'down' | 'move' | 'up' | 'enter' | 'leave';
  /** Character cell column and row within the Island. */
  readonly x: number;
  readonly y: number;
  /** Sub-cell position, in cells, where the client can measure it. */
  readonly fine?: { readonly x: number; readonly y: number };
  readonly button?: 'left' | 'middle' | 'right';
  readonly shift?: true;
  readonly alt?: true;
  readonly ctrl?: true;
}

export interface IslandKeyEvent {
  readonly key: string;
  readonly ctrl?: true;
  readonly shift?: true;
  readonly meta?: true;
}

export type IslandFaultPhase = 'load' | 'render' | 'run';

/**
 * Host to sandbox. `id` names one mounted instance; `renderId` grows with every request that
 * expects a tree, and the tree acknowledges the latest one it answers.
 */
export type HostToSurfaceMessage =
  | {
      readonly type: 'mount';
      readonly id: string;
      readonly renderId: number;
      readonly modulePath: string;
      readonly props: Readonly<Record<string, Json>>;
      readonly columns: number;
      readonly rows: number;
    }
  | {
      readonly type: 'setProps';
      readonly id: string;
      readonly renderId: number;
      readonly props: Readonly<Record<string, Json>>;
    }
  | {
      readonly type: 'resize';
      readonly id: string;
      readonly renderId: number;
      readonly columns: number;
      readonly rows: number;
    }
  | { readonly type: 'render'; readonly id: string; readonly renderId: number }
  | { readonly type: 'pointer'; readonly id: string; readonly event: IslandPointerEvent }
  | { readonly type: 'key'; readonly id: string; readonly event: IslandKeyEvent }
  | { readonly type: 'tick'; readonly id: string; readonly timerId: number }
  | {
      readonly type: 'held';
      readonly id: string;
      readonly callId: number;
      readonly handle: number;
      readonly value?: Json;
    }
  | { readonly type: 'dropHeld'; readonly id: string; readonly handles: readonly number[] }
  | { readonly type: 'unmount'; readonly id: string };

/**
 * Sandbox to host. `loaded` is sent once when the driver is installed; `schedule` asks the host
 * for a `render`; timers live on the host side and are cleared there on `unmount` and `fault`.
 */
export type SurfaceToHostMessage =
  | { readonly type: 'loaded' }
  | { readonly type: 'schedule'; readonly id: string }
  | { readonly type: 'unmount'; readonly id: string }
  | {
      readonly type: 'tree';
      readonly id: string;
      readonly treeSeq: number;
      readonly ackRenderId: number;
      /** The exported tree, with callbacks as `HeldPlaceholder`s; `null` draws nothing. */
      readonly treeJson: string | null;
      /** The held handles the tree uses. */
      readonly activeHandles: readonly number[];
      readonly listeners: { readonly pointer: boolean; readonly key: boolean };
    }
  /** The pointer or key listener appeared or went away outside a render. */
  | {
      readonly type: 'listeners';
      readonly id: string;
      readonly listeners: { readonly pointer: boolean; readonly key: boolean };
    }
  | {
      readonly type: 'heldSettled';
      readonly id: string;
      readonly callId: number;
      readonly ok: boolean;
    }
  | { readonly type: 'post'; readonly id: string; readonly dataJson: string }
  | {
      readonly type: 'startTimer';
      readonly id: string;
      readonly timerId: number;
      readonly ms: number;
    }
  | { readonly type: 'stopTimer'; readonly id: string; readonly timerId: number }
  | {
      readonly type: 'fault';
      readonly id: string;
      readonly phase: IslandFaultPhase;
      readonly reason: string;
    };

/**
 * A callback prop in an exported tree. Handles grow per instance and are never reused; a handle
 * stays callable until the host drops it with `dropHeld` after committing a newer tree.
 */
export interface HeldPlaceholder {
  readonly __held: number;
}

export function isHeldPlaceholder(value: unknown): value is HeldPlaceholder {
  if (typeof value !== 'object' || value === null || isArray(value)) return false;
  const keys = objectKeys(value);
  const handle = (value as { __held?: unknown }).__held;
  return (
    keys.length === 1 &&
    keys[0] === '__held' &&
    typeof handle === 'number' &&
    isSafeInteger(handle) &&
    handle > 0
  );
}

/** The value each callback prop receives from the host: none, a string or a boolean. */
const HELD_VALUE: Readonly<Record<string, 'none' | 'string' | 'boolean'>> = freeze({
  onPress: 'none',
  onInput: 'string',
  onSubmit: 'string',
  onSelect: 'string',
  onChange: 'boolean',
});

// ── Driver ──────────────────────────────────────────────────────────────────────────────────────

export interface SurfaceHost {
  send(message: SurfaceToHostMessage): void;
  /** The synchronous VM watchdog switches from load to render once an entry has loaded. */
  onMountRender?(): void;
}

/**
 * Surface entries by plugin-root module path. Each loader evaluates its entry's private module
 * table and answers the entry's exports; the driver calls it at most once.
 */
export type SurfaceLoaders = Readonly<Record<string, () => unknown>>;

export interface SurfaceDriver {
  receive(message: HostToSurfaceMessage): void;
}

type RenderFunction = (props: Readonly<Record<string, Json>>, surface: unknown) => unknown;

type LoadedEntry =
  | { readonly ok: true; readonly render: RenderFunction }
  | { readonly ok: false; readonly reason: string };

interface TimerEntry {
  readonly timerId: number;
  readonly ms: number;
  readonly fn: () => unknown;
}

type Listener = (event: unknown) => unknown;

/**
 * Timers and listeners belong to the instance, not to a render: a render function has no effect
 * hook, so a surface registers them once (typically while `surface.state` is still `undefined`)
 * and they last until disposed, unmounted or faulted. `onPointer` / `onKey` hold one slot each, so
 * registering again on every render replaces the previous listener instead of adding one.
 */
interface Instance {
  readonly id: string;
  readonly render: RenderFunction;
  props: Readonly<Record<string, Json>>;
  columns: number;
  rows: number;
  state: unknown;
  ackRenderId: number;
  treeSeq: number;
  faulted: boolean;
  rendering: boolean;
  schedulePending: boolean;
  unprompted: number;
  lastHandle: number;
  lastTimerId: number;
  readonly held: Map<number, { readonly prop: string; readonly fn: (value?: unknown) => unknown }>;
  readonly timers: Map<number, TimerEntry>;
  pointer: Listener | null;
  key: Listener | null;
}

const listenersOf = (instance: Instance) => ({
  pointer: instance.pointer !== null,
  key: instance.key !== null,
});

/**
 * Installs the sandbox side of one frame. Instances are isolated from each other: a fault ends
 * only the instance that raised it, and an entry whose evaluation threw keeps failing at `load` for
 * the life of the frame while other entries keep rendering.
 */
export function createSurfaceDriver(
  host: SurfaceHost,
  limits: IslandLimits,
  loaders: SurfaceLoaders,
): SurfaceDriver {
  const send = (message: SurfaceToHostMessage) => host.send(message);
  const onMountRender = host.onMountRender;
  const entries = new SafeMap<string, LoadedEntry>();
  const instances = new SafeMap<string, Instance>();
  /** Errors raised by a runtime cap the author hit (timers, post): they fault at `run`. */
  const runErrors = new SafeWeakSet<object>();

  const runError = (error: Error): Error => {
    weakSetAdd(runErrors, error);
    return error;
  };

  const loadEntry = (modulePath: string): LoadedEntry => {
    const cached = mapGet(entries, modulePath);
    if (cached) return cached;
    let loaded: LoadedEntry;
    const loader = hasOwn(loaders, modulePath) ? loaders[modulePath] : undefined;
    if (typeof loader !== 'function') {
      loaded = { ok: false, reason: `No surface module "${modulePath}" in this bundle` };
    } else {
      try {
        loaded = { ok: true, render: pickRender(loader()) };
      } catch (error) {
        loaded = { ok: false, reason: reasonOf(error, limits.innerFaultReasonMax) };
      }
    }
    mapSet(entries, modulePath, loaded);
    return loaded;
  };

  const fault = (instance: Instance, phase: IslandFaultPhase, error: unknown) => {
    if (instance.faulted) return;
    instance.faulted = true;
    mapClear(instance.held);
    mapClear(instance.timers);
    instance.pointer = null;
    instance.key = null;
    const tagged = typeof error === 'object' && error !== null && weakSetHas(runErrors, error);
    send({
      type: 'fault',
      id: instance.id,
      phase: tagged ? 'run' : phase,
      reason: reasonOf(error, limits.innerFaultReasonMax),
    });
  };

  /** Runs author code outside a render; a throw or rejection faults the instance at `run`. */
  const runHandler = (instance: Instance, call: () => unknown, settled?: (ok: boolean) => void) => {
    let result: unknown;
    try {
      result = call();
    } catch (error) {
      fault(instance, 'run', error);
      settled?.(false);
      return;
    }
    if (!isThenable(result)) {
      settled?.(true);
      return;
    }
    promiseThen(
      promiseResolve(result),
      () => settled?.(true),
      (error: unknown) => {
        fault(instance, 'run', error);
        settled?.(false);
      },
    );
  };

  const every = (instance: Instance, ms: unknown, fn: unknown): (() => void) => {
    if (typeof fn !== 'function') {
      throw runError(new SafeTypeError('every(ms, fn) needs a function'));
    }
    if (typeof ms !== 'number' || !isFiniteNumber(ms)) {
      throw runError(new SafeTypeError('every(ms, fn) needs a finite interval'));
    }
    if (mapSize(instance.timers) >= limits.maxActiveTimers) {
      throw runError(
        new SafeRangeError(`An Island runs at most ${limits.maxActiveTimers} timers at once`),
      );
    }
    instance.lastTimerId += 1;
    const timer: TimerEntry = {
      timerId: instance.lastTimerId,
      ms: mathMax(limits.minTimerMs, ms),
      fn: fn as () => unknown,
    };
    mapSet(instance.timers, timer.timerId, timer);
    if (!instance.faulted) {
      send({ type: 'startTimer', id: instance.id, timerId: timer.timerId, ms: timer.ms });
    }
    return () => {
      if (!mapDelete(instance.timers, timer.timerId) || instance.faulted) return;
      send({ type: 'stopTimer', id: instance.id, timerId: timer.timerId });
    };
  };

  /** Fills or clears one listener slot; outside a render the host hears about a presence change. */
  const setListener = (instance: Instance, kind: 'pointer' | 'key', fn: Listener | null) => {
    const before = instance[kind] !== null;
    instance[kind] = fn;
    if (instance.rendering || instance.faulted || before === (fn !== null)) return;
    send({ type: 'listeners', id: instance.id, listeners: listenersOf(instance) });
  };

  const listen = (instance: Instance, kind: 'pointer' | 'key', fn: unknown): (() => void) => {
    if (typeof fn !== 'function') {
      throw runError(
        new SafeTypeError(`on${kind === 'pointer' ? 'Pointer' : 'Key'}(fn) needs a function`),
      );
    }
    const listener = fn as Listener;
    if (!instance.faulted) setListener(instance, kind, listener);
    return () => {
      if (instance[kind] === listener) setListener(instance, kind, null);
    };
  };

  const setState = (instance: Instance, next: unknown) => {
    if (instance.faulted || sameValue(next, instance.state)) return;
    instance.state = next;
    if (instance.schedulePending) return;
    instance.unprompted += 1;
    if (instance.unprompted > limits.maxUnpromptedRenders) {
      fault(
        instance,
        'run',
        new SafeError(
          `setState redrew the Island ${limits.maxUnpromptedRenders} times in a row without input`,
        ),
      );
      return;
    }
    instance.schedulePending = true;
    send({ type: 'schedule', id: instance.id });
  };

  const post = (instance: Instance, data: unknown) => {
    const copy = cloneIslandPlainJson(
      data,
      limits.maxPostValues,
      limits.maxPostDepth,
      limits.maxPostChars,
    );
    if (!copy.ok) {
      throw runError(
        new SafeRangeError(`surface.post data exceeds limits: ${copy.violation.kind}`),
      );
    }
    if (!instance.faulted) send({ type: 'post', id: instance.id, dataJson: copy.json });
  };

  const createSurface = (instance: Instance): unknown => {
    const surface = {};
    const value = (name: string, fn: unknown) => defineData(surface, name, fn);
    const getter = (name: string, get: () => unknown) =>
      defineProperty(surface, name, getterDescriptor(get));
    value('elements', ELEMENTS);
    getter('state', () => instance.state);
    getter('columns', () => instance.columns);
    getter('rows', () => instance.rows);
    value('setState', (next: unknown) => setState(instance, next));
    value('every', (ms: unknown, fn: unknown) => every(instance, ms, fn));
    value('onPointer', (fn: unknown) => listen(instance, 'pointer', fn));
    value('onKey', (fn: unknown) => listen(instance, 'key', fn));
    value('post', (data: unknown) => post(instance, data));
    return freeze(surface);
  };

  /** A callback of an exported tree, registered under its handle once the export succeeds. */
  interface HeldExport {
    readonly handle: number;
    readonly prop: string;
    readonly fn: (value?: unknown) => unknown;
  }

  const exportTree = (
    instance: Instance,
    result: unknown,
  ): { json: string | null; handles: number[]; held: HeldExport[] } => {
    const handles: number[] = [];
    const held: HeldExport[] = [];
    if (result === null || result === undefined || result === false) {
      return { json: null, handles, held };
    }
    if (isArray(result) && result.length === 0) return { json: null, handles, held };
    let nodes = 0;
    const exportList = (list: readonly unknown[], depth: number): Json[] => {
      const out: Json[] = [];
      const length = list.length;
      for (let index = 0; index < length; index += 1) {
        if (!hasOwn(list, index)) throw new SafeTypeError('Sparse children array is not allowed');
        appendItem(out, exportNode(list[index], depth));
      }
      return out;
    };
    const exportNode = (node: unknown, depth: number): Json => {
      nodes += 1;
      if (nodes > limits.maxTreeNodes) {
        throw new SafeRangeError(`Island tree exceeds ${limits.maxTreeNodes} nodes`);
      }
      if (typeof node === 'string') return node;
      if (typeof node !== 'object' || node === null || isArray(node)) {
        throw new SafeTypeError(`Unsupported node of type ${typeof node}; render elements or text`);
      }
      if (depth > limits.maxTreeDepth) {
        throw new SafeRangeError(`Island tree is deeper than ${limits.maxTreeDepth}`);
      }
      const { type, key, props, children } = node as Record<string, unknown>;
      if (!isInnerElement(type)) {
        throw new SafeTypeError(`<${SafeString(type)}> cannot be drawn inside an Island`);
      }
      const callbacks = ELEMENT_CATALOG[type].callbacks;
      const out: Record<string, unknown> = {};
      const source = (props ?? {}) as Record<string, unknown>;
      const keys = objectKeys(source);
      for (let index = 0; index < keys.length; index += 1) {
        const prop = keys[index] as string;
        const value = source[prop];
        if (typeof value === 'function') {
          if (!includesString(callbacks, prop)) {
            throw new SafeTypeError(`<${type}> does not accept a function for "${prop}"`);
          }
          instance.lastHandle += 1;
          appendItem(handles, instance.lastHandle);
          appendItem(held, {
            handle: instance.lastHandle,
            prop,
            fn: value as (value?: unknown) => unknown,
          });
          defineData(out, prop, { __held: instance.lastHandle });
        } else if (
          type === 'Progress' &&
          (prop === 'value' || prop === 'max') &&
          typeof value === 'number' &&
          !isFiniteNumber(value)
        ) {
          defineData(out, prop, null);
        } else if (value !== undefined) {
          defineData(out, prop, value);
        }
      }
      const copy = cloneIslandPlainJson(
        out,
        limits.maxPropsValues,
        limits.maxPropsDepth,
        limits.maxPropsChars,
      );
      if (!copy.ok) {
        throw new SafeRangeError(`<${type}> props exceed limits: ${copy.violation.kind}`);
      }
      if (key !== undefined && typeof key !== 'string') {
        throw new SafeTypeError(`<${type}> key must be a string`);
      }
      if (children !== undefined && !isArray(children)) {
        throw new SafeTypeError(`<${type}> children must be an array`);
      }
      return {
        type,
        ...(key === undefined ? {} : { key }),
        props: copy.value,
        ...(children === undefined ? {} : { children: exportList(children, depth + 1) }),
      };
    };
    const tree = isArray(result) ? exportList(result, 1) : exportNode(result, 1);
    const json = stringifyPlainJson(tree);
    if (json.length > limits.maxTreeChars) {
      throw new SafeRangeError(`Island tree exceeds ${limits.maxTreeChars} characters`);
    }
    return { json, handles, held };
  };

  const renderInstance = (instance: Instance, renderId: number) => {
    if (instance.faulted) return;
    instance.ackRenderId = mathMax(instance.ackRenderId, renderId);
    instance.schedulePending = false;
    instance.rendering = true;
    let result: unknown;
    try {
      result = instance.render(instance.props, createSurface(instance));
    } catch (error) {
      instance.rendering = false;
      fault(instance, 'render', error);
      return;
    }
    instance.rendering = false;
    if (instance.faulted) return;
    if (isThenable(result)) {
      promiseThen(promiseResolve(result), ignore, ignore);
      fault(
        instance,
        'render',
        new SafeError('A surface render function must return its tree synchronously'),
      );
      return;
    }
    let exported: ReturnType<typeof exportTree>;
    try {
      exported = exportTree(instance, result);
    } catch (error) {
      fault(instance, 'render', error);
      return;
    }
    for (let index = 0; index < exported.held.length; index += 1) {
      const { handle, prop, fn } = exported.held[index] as HeldExport;
      mapSet(instance.held, handle, { prop, fn });
    }
    instance.treeSeq += 1;
    send({
      type: 'tree',
      id: instance.id,
      treeSeq: instance.treeSeq,
      ackRenderId: instance.ackRenderId,
      treeJson: exported.json,
      activeHandles: exported.handles,
      listeners: listenersOf(instance),
    });
  };

  const live = (id: string): Instance | undefined => {
    const instance = mapGet(instances, id);
    return instance && !instance.faulted ? instance : undefined;
  };

  const dispatch = (instance: Instance, kind: 'pointer' | 'key', event: unknown) => {
    const listener = instance[kind];
    if (!listener) return;
    instance.unprompted = 0;
    runHandler(instance, () => listener(event));
  };

  const callHeld = (message: Extract<HostToSurfaceMessage, { type: 'held' }>) => {
    const settle = (ok: boolean) =>
      send({ type: 'heldSettled', id: message.id, callId: message.callId, ok });
    const instance = live(message.id);
    const entry = instance ? mapGet(instance.held, message.handle) : undefined;
    if (!instance || !entry) return settle(false);
    const kind = HELD_VALUE[entry.prop];
    if (kind === 'none') {
      // `onPress` takes no value: a host that sends one is not pressing a button.
      if (message.value !== undefined) return settle(false);
      instance.unprompted = 0;
      return runHandler(instance, () => entry.fn(), settle);
    }
    const matches =
      kind === 'string' ? typeof message.value === 'string' : typeof message.value === 'boolean';
    if (!matches) return settle(false);
    instance.unprompted = 0;
    runHandler(instance, () => entry.fn(message.value), settle);
  };

  const mount = (message: Extract<HostToSurfaceMessage, { type: 'mount' }>) => {
    const loaded = loadEntry(message.modulePath);
    const instance: Instance = {
      id: message.id,
      render: loaded.ok ? loaded.render : () => null,
      props: message.props,
      columns: message.columns,
      rows: message.rows,
      state: undefined,
      ackRenderId: 0,
      treeSeq: 0,
      faulted: false,
      schedulePending: false,
      unprompted: 0,
      lastHandle: 0,
      lastTimerId: 0,
      rendering: false,
      held: new SafeMap(),
      timers: new SafeMap(),
      pointer: null,
      key: null,
    };
    mapSet(instances, message.id, instance);
    if (!loaded.ok) {
      fault(instance, 'load', loaded.reason);
      return;
    }
    onMountRender?.();
    renderInstance(instance, message.renderId);
  };

  const receive = (message: HostToSurfaceMessage) => {
    switch (message.type) {
      case 'mount':
        return mount(message);
      case 'setProps': {
        const instance = live(message.id);
        if (!instance) return;
        instance.props = message.props;
        instance.unprompted = 0;
        return renderInstance(instance, message.renderId);
      }
      case 'resize': {
        const instance = live(message.id);
        if (!instance) return;
        instance.columns = message.columns;
        instance.rows = message.rows;
        return renderInstance(instance, message.renderId);
      }
      case 'render': {
        const instance = live(message.id);
        return instance ? renderInstance(instance, message.renderId) : undefined;
      }
      case 'pointer':
      case 'key': {
        const instance = live(message.id);
        return instance ? dispatch(instance, message.type, message.event) : undefined;
      }
      case 'tick': {
        const instance = live(message.id);
        const timer = instance ? mapGet(instance.timers, message.timerId) : undefined;
        if (!instance || !timer) return;
        instance.unprompted = 0;
        return runHandler(instance, () => timer.fn());
      }
      case 'held':
        return callHeld(message);
      case 'dropHeld': {
        const instance = mapGet(instances, message.id);
        if (!instance) return;
        const handles = message.handles;
        for (let index = 0; index < handles.length; index += 1) {
          mapDelete(instance.held, handles[index] as number);
        }
        return;
      }
      case 'unmount':
        mapDelete(instances, message.id);
    }
  };

  send({ type: 'loaded' });
  return freeze({ receive });
}

/**
 * The render function of an entry's exports: `default` when it is a function, otherwise the only
 * exported PascalCase function.
 */
function pickRender(exports: unknown): RenderFunction {
  if ((typeof exports === 'object' && exports !== null) || typeof exports === 'function') {
    const record = exports as Record<string, unknown>;
    if (typeof record.default === 'function') return record.default as RenderFunction;
    const names = objectKeys(record);
    let only: RenderFunction | undefined;
    let found = 0;
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index] as string;
      const first = charCodeAt(name, 0);
      const value = record[name];
      if (first >= 0x41 && first <= 0x5a && typeof value === 'function') {
        found += 1;
        only = value as RenderFunction;
      }
    }
    if (found === 1 && only) return only;
  }
  throw new SafeTypeError(
    'A surface module exports a default render function or exactly one PascalCase function',
  );
}

function isThenable(value: unknown): boolean {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
}

/** The text of a fault, at most `max` characters, never splitting a surrogate pair. */
function reasonOf(error: unknown, max: number): string {
  let text: string;
  try {
    const message =
      typeof error === 'object' && error !== null
        ? (error as { message?: unknown }).message
        : undefined;
    text = typeof message === 'string' ? message : SafeString(error);
  } catch {
    text = 'Unknown error';
  }
  if (text.length <= max) return text;
  let cut = max - 1;
  const last = charCodeAt(text, cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${stringSlice(text, 0, cut)}…`;
}

function ignore(): undefined {
  return undefined;
}

/**
 * One `ctx` per activation, shared by hooks and callbacks. Each method resolves its calling
 * identity from the current Invocation; without a live Invocation it throws `INVOCATION_SETTLED`.
 */

import type {
  ExtensionCommandItem,
  ExtensionCommandSpec,
  ExtensionThemeAnchor,
  Json,
} from '@mavis/shared/plugin-extension';

import {
  BUNNY_CONTEXT_DOMAINS,
  type ExtensionBunny,
  type ExtensionBunnySessionScope,
} from '../../bunny/index.js';
import { defineExactDomainMethods, defineExactKeySet } from './exact-table.js';

export interface Disposable {
  dispose(): void;
}

export interface McpContent {
  readonly type: string;
  readonly [field: string]: Json;
}

/** MCP `CallToolResult` as-is. */
export interface McpResult {
  readonly content: readonly McpContent[];
  readonly isError?: boolean;
}

/** Failure outcome stamped at the actual dispatch boundary, never inferred from `isError`. */
export type McpCallOutcome = 'not_dispatched' | 'provider_reported' | 'unknown_after_dispatch';

export interface McpCallOptions {
  /**
   * Aborting it rejects the call with `CANCELLED` at once and aborts the MCP request; an
   * already-aborted signal rejects without calling. Build it with `new AbortController()`.
   */
  readonly signal?: AbortSignal;
}

export interface HttpFetchInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export interface HttpFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  /** Lower-case names; several `set-cookie` values are joined with a line break. */
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export interface ExtensionHttp {
  /**
   * One request to an absolute `http:` / `https:` URL; any answer resolves, whatever its status.
   * Rejects with `ARGUMENT_INVALID`, `HTTP_FETCH_RATE_LIMITED`, `HTTP_FETCH_FAILED`,
   * `HTTP_FETCH_TIMEOUT` or `HTTP_RESPONSE_TOO_LARGE`, and with `CANCELLED` when `init.signal`
   * aborts or the Invocation ends first; with `INVOCATION_SETTLED` instead when the host stopped
   * the hook itself (a drawing at its deadline, a retired activation).
   */
  fetch(url: string, init?: HttpFetchInit): Promise<HttpFetchResponse>;
}

export interface StoreChange {
  readonly key: string;
  readonly value: Json | undefined;
}

export interface ExtensionStore {
  get(key: string): Promise<Json | undefined>;
  set(key: string, value: Json): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** The listener gets the change; it uses the enclosing hook's `ctx` from its closure. */
  onDidChange(listener: (change: StoreChange) => void | Promise<unknown>): Disposable;
}

/** Takes no arguments; it uses the enclosing hook's `ctx` from its closure. */
export type ClockCallback = () => void | Promise<unknown>;

export interface ExtensionClock {
  after(ms: number, fn: ClockCallback): Disposable;
  every(ms: number, fn: ClockCallback): Disposable;
  /** Host wall clock, Unix ms. Local to the Worker; no round trip. */
  now(): number;
}

export interface ToastOptions {
  readonly tone?: 'secondary' | 'success' | 'warning' | 'danger';
}

/** `ctx.ui.open` argument: the pane `id` is the plugin's own; `title` names its tab. */
export interface PaneOpenOptions {
  readonly id: string;
  readonly title: string;
  /**
   * Ask the renderer to switch to the tab (and open the side panel). It may decline: a dialog is
   * open, the user is typing in the composer, or the window is not focused; the tab is still added.
   */
  readonly focus?: boolean;
}

export interface ExtensionUi {
  toast(text: string, opts?: ToastOptions): Promise<void>;
  /** Re-fetch for data outside `ctx.state`; state changes invalidate automatically. */
  invalidate(): void;
  /**
   * Shows this plugin's pane `id` as a tab in this session's side panel, drawn by
   * `on('ui.render', { site: 'pane', id }, hook)`. Opening an id that is already open updates its
   * title (and focuses it when asked); it never adds a second tab. Panes are not kept across an
   * app restart. Allowed from any callback.
   */
  open(options: PaneOpenOptions): Promise<void>;
  /**
   * Closes this plugin's pane tab `id` in this session; an id that is not open does nothing. Unlike
   * the user closing the tab, it does not fire `ui.close`.
   */
  close(id: string): Promise<void>;
}

/**
 * The seven colors an author gives; the host derives the rest of the theme from them. Defined with
 * the derivation itself so the runtime and the renderer share one set of names.
 */
export type { ExtensionThemeAnchor };

/** The frosted surface the window puts under the reply rows, over the drawing. */
export interface ExtensionThemeGlass {
  /** Blur behind the surface in pixels, 0..30, default 8. */
  readonly blur?: number;
  /** Hex color of the surface; default the palette's own panel color. */
  readonly tint?: string;
  /** Opacity of the surface, 0..1; default the color's own alpha (a tint without one is opaque). */
  readonly opacity?: number;
}

/** The artwork slot behind the conversation; the plugin draws `on('ui.render', { site: 'backdrop' })`. */
export interface ExtensionThemeBackdrop {
  /** The plugin's own scene name; the layer gets it back as `e.props.scene`. 1..64 characters. */
  readonly scene: string;
  /** Blur strength, 0..30, default 0. */
  readonly blur?: number;
  /** How much the artwork is dimmed, 0..100, default 22 (the wallpaper's own default). */
  readonly dim?: number;
  /**
   * The reading surface over the artwork; left out it is the window's own. `false` removes it: the
   * rows sit on the artwork, and keeping them readable is up to the drawing.
   */
  readonly glass?: ExtensionThemeGlass | false;
}

/**
 * 2..7 anchors; `surface-0` and `text-primary` are required. `#rgb`, `#rgba`, `#rrggbb` or
 * `#rrggbbaa`; the short forms are expanded before the palette is derived.
 */
export type ExtensionThemeAnchors = Partial<Record<ExtensionThemeAnchor, string>>;

/**
 * One set of anchors per mode, at least one of the two. With both, each mode is derived from its
 * own and light/dark stays the user's setting (their choice, or their theme pack's lock); with one, the window wears it in either mode, in the
 * scheme of its panels.
 */
export interface ExtensionThemeModeColors {
  readonly light?: ExtensionThemeAnchors;
  readonly dark?: ExtensionThemeAnchors;
}

/** At least one of the two; an attribute this build does not know is refused by name. */
export interface ExtensionThemeSet {
  /** Replaces the artwork slot; omitting it removes the backdrop this plugin set. */
  readonly backdrop?: ExtensionThemeBackdrop;
  /** One set of anchors for both modes, or one per mode. */
  readonly colors?: ExtensionThemeAnchors | ExtensionThemeModeColors;
}

export interface ExtensionTheme {
  /**
   * Replaces this session's plugin theme as a whole; a field left out disappears. Allowed from any
   * Invocation, a drawing included. A malformed argument rejects with `ARGUMENT_INVALID`, and so
   * does one that names neither field or an attribute this build does not know, at the top or in
   * `backdrop` and its `glass`; `clear` is what removes a theme. Anchors whose colors cannot be
   * read reject with `THEME_PALETTE_REJECTED`, whose `message` names the two colors and their
   * ratio, and the mode when the anchors were given per mode. `colors` also sets the window's base
   * color under its panels, a tint of `surface-0` (`surface-1` when named), in place of the theme
   * pack's gradient or the user's background. Over a wallpaper (the user's or an appearance
   * plugin's), with no backdrop drawn in its place, the window may adjust text, icon and syntax
   * colors to stay readable; panels and accent fills are drawn as given. One set of anchors or a
   * single half also sets the window's light/dark while the theme is set, the scheme its panels
   * come out in (light for a light `surface-0`, or `surface-1` when named); both halves leave it to
   * the user's own setting, their choice or their theme pack's lock. Other windows and the operating system's theme are not affected.
   */
  set(arg: ExtensionThemeSet): Promise<void>;
  /** Empties this session's plugin theme; any active plugin may clear, it is not ownership-checked. */
  clear(): Promise<void>;
}

export type PromptFillMode = 'replace' | 'append';

/**
 * Why a fill left the draft alone: `draft`, a `replace` met text the user already has; `modal`, a
 * dialog is open over the app; `no-composer`, no renderer answered in time.
 */
export type PromptFillReason = 'draft' | 'modal' | 'no-composer';

/**
 * `written: true` means the composer accepted the fill when it answered. The write itself follows
 * at once, best-effort: a `replace` that loses a race with the user typing at that moment is
 * dropped so the user's text survives, and a fill of either mode is dropped when a dialog opened
 * in between.
 */
export type PromptFillResult =
  | { readonly written: true }
  | { readonly written: false; readonly reason: PromptFillReason };

/** Why a suggestion did not take the slot; `no-composer`: no renderer answered in time. */
export type PromptSuggestReason =
  | 'draft-not-empty'
  | 'turn-running'
  | 'dismissed'
  | 'no-turn'
  | 'no-composer';

export type PromptSuggestResult =
  | { readonly isShown: true }
  | { readonly isShown: false; readonly reason: PromptSuggestReason };

export interface ExtensionPrompt {
  /**
   * Writes this session's composer draft; never confirms or submits. Allowed from any Invocation,
   * a drawing included.
   * `replace` (default) replaces the whole draft, including the user's @-references, but only an
   * empty one: over text the user already has it writes nothing and resolves
   * `{ written: false, reason: 'draft' }`. `append` adds the text at the end, keeps what is there
   * and is not held back by a draft. Nothing is written while a dialog is open
   * (`reason: 'modal'`) or when no composer answers (`'no-composer'`).
   */
  fill(args: { readonly text: string; readonly mode?: PromptFillMode }): Promise<PromptFillResult>;
  /**
   * Offers text as the composer's grey suggestion (one line, at most 120 characters); never fills
   * the draft or submits. The last valid write wins, a built-in suggestion included; `isShown`
   * means the suggestion took the slot, not that the user saw it. Allowed from any Invocation, a
   * drawing included.
   */
  suggest(args: { readonly text: string }): Promise<PromptSuggestResult>;
  /**
   * The composer's current draft as plain text, readable from any Invocation; the `calls:`
   * allowlist decides whether the plugin may call it. `PROMPT_READ_UNAVAILABLE` when no composer
   * answers.
   */
  read(): Promise<{ readonly text: string }>;
}

/** One part of what fills the context window, e.g. `MESSAGES` or `TOOLS`. */
export interface SessionContextPart {
  readonly kind: string;
  readonly tokens: number;
}

/**
 * How full the main agent's context window is, as of the session's latest measured model reply.
 * `tokens`, `percent` and `breakdown` are absent until a reply has been measured (a new session,
 * or a model that reported no usage).
 */
export interface SessionContextUsage {
  /** Context window of the session's model, in tokens; always present. */
  readonly window: number;
  /** Tokens in use; absent when nothing has been measured yet or the count is 0. */
  readonly tokens?: number;
  /** `tokens / window` as a whole percentage, 0–100; absent together with `tokens`. */
  readonly percent?: number;
  /** What the used tokens consist of; absent when the measurement carried no breakdown. */
  readonly breakdown?: readonly SessionContextPart[];
}

export type ModelUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
};

export interface SessionUsage {
  /** Session creation time, Unix ms. */
  readonly startedAt: number;
  readonly context: SessionContextUsage;
  /**
   * Cumulative main-agent token ledger of this session (excluding subagents and plugin
   * `ctx.model.complete` calls); absent before any model request of the session recorded usage.
   */
  readonly totals?: ModelUsage;
  /** Always empty: the runtime has no rate-limit windows to report. */
  readonly rateLimits: readonly never[];
}

/** Facts of the session an Invocation runs in, snapshotted when the Invocation starts. */
export interface ExtensionSession {
  readonly id: string;
  /** Workspace directory, platform-native absolute path. */
  readonly cwd: string;
  /** Git top-level of `cwd`; absent when the workspace is not inside a repository. */
  readonly root?: string;
  /** Source-qualified model key (`provider/model`) the session's next turn would use. */
  readonly model: string;
  /** Bunny role and coordinator ownership when this session belongs to Bunny; absent otherwise. */
  readonly bunnyScope?: ExtensionBunnySessionScope;
  /** Read-only: context fill of the session, read when called. */
  usage(): Promise<SessionUsage>;
}

export interface AgentSpawnSpec {
  readonly prompt: string;
  /** Names the child in the Subagents list; defaults to the first five words of `prompt`. */
  readonly description?: string;
  /** Built-in or plugin agent name; defaults to `worker`. Use `explore` for read-only investigation. */
  readonly agentType?: string;
  /** `provider/model`; defaults to the agent definition's model, then the session's current model. */
  readonly model?: string;
}

export interface AgentSpawnResult {
  /** Child session id; the `agentId` of this agent's `turn.complete`. */
  readonly agentId: string;
  /** The model the child resolved to; empty when the host could not read it back. */
  readonly model: string;
}

export interface AgentInfo {
  readonly id: string;
  readonly description: string;
  readonly type: string;
  readonly status: 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed';
  readonly parentId?: string;
  readonly spawnedBy?: string;
  readonly name?: string;
}

export interface ExtensionAgent {
  /** Mirrors this session's Subagents list, including ended children. Read-only. */
  list(): Promise<readonly AgentInfo[]>;
  /**
   * Starts a background sub-agent in this session and returns at once, without a permission prompt;
   * its own tools ask under the usual rules. Its answer arrives on `turn.complete` with the same
   * `agentId`, only to this plugin, and never reaches the main agent. The child outlives this
   * plugin's reload or withdrawal; a listener registered afterwards still receives its completion,
   * but completions missed while no listener was loaded are not replayed. Any Invocation may
   * spawn, a drawing included; too many running children reject with `AGENT_CONCURRENCY_LIMIT`.
   */
  spawn(spec: AgentSpawnSpec): Promise<AgentSpawnResult>;
}

/**
 * Slash commands of this conversation. A command belongs to the session and to the activation that
 * registered it: register it in `on('session.start', …)`, which runs again for every new revision,
 * and it goes away when the plugin leaves the conversation (withdrawn, disabled, uninstalled or
 * replaced by a new revision). Running it fires `on('command.run', { command }, hook)`; `name`
 * must be a string literal so validate can list it before the plugin is installed.
 */
export interface ExtensionCommands {
  /**
   * Adds `/<name>` to the conversation's `/` menu (`name`: 1–64 letters, digits, `_` or `-`;
   * `description`: 1–200 characters; `argumentHint`: 1–64 characters, shown greyed after the name,
   * e.g. `'[name]'`). Registering it again from the same plugin updates it; registering the same spec
   * again does nothing and spends no budget. Catch its rejections to fall back:
   * - `ARGUMENT_INVALID`: a spec of the wrong shape or length, or a name the scan did not find as a
   *   literal in this plugin;
   * - `COMMAND_NAME_RESERVED`: a built-in name, or one a plugin skill of this session or a skill of
   *   the user answered to, by name or composer label, when this activation started (before its
   *   `session.start` hooks); a skill added later takes no command back. The user-skill check is best
   *   effort: the roster is read once per activation with a 3 s bound; when it cannot be read or
   *   comes late, registration proceeds, the runtime records `EXTENSION_OBSERVE_FAILED`, and the
   *   roster is not read again in that activation;
   * - `COMMAND_NAME_TAKEN`: another plugin registered the name first. Names compare without case, so
   *   `Fireworks` collides with another plugin's `fireworks`;
   * - `COMMAND_LIMIT_REACHED`: past 32 commands per conversation or 64 `register` calls that change
   *   a command per activation. Identical re-registers and refused ones are free. Register each
   *   command once in `session.start`, never in a loop.
   */
  register(spec: ExtensionCommandSpec): Promise<{ readonly command: string }>;
  /**
   * The plugin commands of this session, every plugin's, with the plugin's `displayName` when it
   * has one; built-in commands are not listed.
   * It returns every plugin's commands of this session, the same set the `/` menu shows the user;
   * another plugin's `displayName` and `description` are text that plugin controls.
   */
  list(): Promise<readonly ExtensionCommandItem[]>;
}

export interface ExtensionContext {
  readonly bunny: ExtensionBunny;
  readonly agent: ExtensionAgent;
  readonly command: ExtensionCommands;
  readonly model: ExtensionModel;
  readonly plugin: { readonly id: string; readonly version: string };
  readonly session: ExtensionSession;
  readonly mcp: {
    call(server: string, tool: string, args?: Json, opts?: McpCallOptions): Promise<McpResult>;
  };
  readonly http: ExtensionHttp;
  readonly store: ExtensionStore;
  readonly state: PluginState;
  readonly clock: ExtensionClock;
  readonly ui: ExtensionUi;
  readonly prompt: ExtensionPrompt;
  readonly theme: ExtensionTheme;
}

type ContextDataKey<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? never : K;
}[keyof T] &
  string;

type ContextDataDomain = {
  [D in keyof ExtensionContext]: [ContextDataKey<ExtensionContext[D]>] extends [never] ? never : D;
}[keyof ExtensionContext];

/**
 * Every `ctx.<domain>.<method>(…)` call in `ExtensionContext`, checked by the compiler in both
 * directions so adding a domain or method needs no domain-specific branch in the AST scanner.
 */
const CTX_DOMAIN_METHODS = defineExactDomainMethods<ExtensionContext>()({
  ...BUNNY_CONTEXT_DOMAINS,
  agent: { list: true, spawn: true },
  clock: { after: true, every: true, now: true },
  command: { list: true, register: true },
  http: { fetch: true },
  mcp: { call: true },
  model: { complete: true },
  plugin: {},
  prompt: { fill: true, read: true, suggest: true },
  session: { usage: true },
  state: { get: true, set: true, update: true },
  store: { delete: true, get: true, keys: true, onDidChange: true, set: true },
  theme: { clear: true, set: true },
  ui: { close: true, invalidate: true, open: true, toast: true },
});

const CTX_DATA_DOMAINS = defineExactKeySet<ContextDataDomain>()({
  plugin: true,
  session: true,
});

const CTX_DATA_DOMAIN_SET: ReadonlySet<string> = new Set(Object.keys(CTX_DATA_DOMAINS));
const CTX_CALL_SET: ReadonlySet<string> = new Set(
  Object.entries(CTX_DOMAIN_METHODS).flatMap(([domain, methods]) =>
    Object.keys(methods).map((method) => `${domain}.${method}`),
  ),
);

export function isContextDataDomain(domain: string): boolean {
  return CTX_DATA_DOMAIN_SET.has(domain);
}

export function isContextMethodCall(domain: string, method: string): boolean {
  return CTX_CALL_SET.has(`${domain}.${method}`);
}

export interface ModelCompleteRequest {
  readonly model: string;
  readonly prompt: string;
  readonly system?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  /**
   * Aborting it returns `{ isAnswered: false, reason: 'aborted' }` at once and aborts the model
   * request; an already-aborted signal returns it without calling. It never rejects the call.
   */
  readonly signal?: AbortSignal;
}

export type ModelCompleteReason =
  | 'empty-reply'
  | 'timeout'
  | 'aborted'
  | 'model-unavailable'
  | 'provider-error';
export type ModelCompleteResult =
  | { readonly isAnswered: true; readonly text: string; readonly usage?: ModelUsage }
  | {
      readonly isAnswered: false;
      readonly reason: ModelCompleteReason;
      readonly usage?: ModelUsage;
    };

export interface ExtensionModel {
  complete(request: ModelCompleteRequest): Promise<ModelCompleteResult>;
}

// ---------------------------------------------------------------------------------------------
// ctx.state

export interface StateFieldSpec<T extends Json = Json> {
  readonly default: T;
}

export type StateSpec = { readonly [key: string]: StateFieldSpec };

/** Defaults widen to their value type so `set` is not limited to the default literal. */
export type WidenState<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends readonly (infer U)[]
        ? WidenState<U>[]
        : T extends object
          ? { [K in keyof T]: WidenState<T[K]> }
          : T;

export type StateValue<F> = F extends StateFieldSpec<infer T> ? WidenState<T> : never;

export interface StateDeclaration<S extends StateSpec = StateSpec> {
  readonly spec: S;
}

/**
 * The template's `hooks/state.ts` augments this with `{ spec: typeof state.spec }`, which gives
 * `ctx.state` literal key completion. Without it `ctx.state` is untyped.
 */
export interface ExtensionStateRegistry {}

export type RegisteredStateSpec = ExtensionStateRegistry extends {
  readonly spec: infer S extends StateSpec;
}
  ? S
  : StateSpec;

/** Reads see the snapshot taken when the Invocation started plus its own writes. */
export interface TypedPluginState<S extends StateSpec> {
  get<K extends keyof S & string>(key: K): StateValue<S[K]>;
  /** Rejects with `STATE_WRITE_IN_RENDER` during a render Invocation. */
  set<K extends keyof S & string>(key: K, value: StateValue<S[K]>): Promise<void>;
  update<K extends keyof S & string>(
    key: K,
    fn: (value: StateValue<S[K]>) => StateValue<S[K]>,
  ): Promise<void>;
}

export interface UntypedPluginState {
  get(key: string): Json | undefined;
  set(key: string, value: Json): Promise<void>;
  update(key: string, fn: (value: Json | undefined) => Json): Promise<void>;
}

export type PluginState<S extends StateSpec = RegisteredStateSpec> = string extends keyof S
  ? UntypedPluginState
  : TypedPluginState<S>;

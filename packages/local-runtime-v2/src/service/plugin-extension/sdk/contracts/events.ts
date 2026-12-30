/**
 * Author-facing event model: `register(on)`, site hooks and observe events (one.md §4). Sites
 * are an open registry; adding one means adding a member here and a row to the site table.
 */

import { commandNameKey } from '@mavis/shared/plugin-extension';
import {
  BUNNY_OBSERVE_EVENT_SPECS,
  type BunnyExtensionSites,
  type BunnyObserveEvents,
} from '../../bunny/index.js';
import type {
  AbovePromptListSiteProps,
  AbovePromptRow,
  AssistantMessageSiteProps,
  BackdropSiteProps,
  FloatingListSiteProps,
  FloatingRow,
  FloatingSiteProps,
  Json,
  RenderTree,
  SiteMatcherField,
  SpinnerMode,
  SpinnerSiteProps,
  ToolGroupCall,
  ToolGroupSiteProps,
  ToolResultSiteProps,
  ToolUseSiteProps,
  UserMessageOrigin,
  UserMessageSiteProps,
} from '@mavis/shared/plugin-extension';

import type { ExtensionContext, ModelUsage, SessionUsage } from './context.js';
import { defineExactObserveMatchers } from './exact-table.js';

export type {
  AbovePromptListSiteProps,
  AbovePromptRow,
  AssistantMessageSiteProps,
  FloatingListSiteProps,
  FloatingRow,
  FloatingSiteProps,
  SpinnerMode,
  SpinnerSiteProps,
  ToolGroupCall,
  ToolGroupSiteProps,
  ToolResultSiteProps,
  ToolUseSiteProps,
  UserMessageOrigin,
  UserMessageSiteProps,
};

/** Cross-host field; always `'desktop'` in phase one. */
export type ExtensionSurface = 'desktop' | 'web' | 'tui';

export type AbovePromptSiteProps = Readonly<Record<string, never>>;
export type PaneSiteProps = Readonly<Record<string, never>>;

type SiteEntry<P, R> = { props: P; result: R };
type IslandSiteEntry<P, R> = { props: P; result: R; readonly islands: true };
type MatchedIslandSiteEntry<P, R, M> = {
  props: P;
  result: R;
  readonly matcher?: M;
  readonly islands: true;
};

/**
 * Site registry for `on('ui.render', { site, ... }, hook)`.
 * Mark sites that mount Islands with `islands: true` to include them in Island events.
 */
export interface ExtensionSites extends BunnyExtensionSites {
  'above-prompt': IslandSiteEntry<AbovePromptSiteProps, 'band'>;
  'above-prompt-list': SiteEntry<AbovePromptListSiteProps, 'band'>;
  floating: IslandSiteEntry<FloatingSiteProps, 'band'>;
  'floating-list': SiteEntry<FloatingListSiteProps, 'band'>;
  backdrop: SiteEntry<BackdropSiteProps, 'band'>;
  pane: IslandSiteEntry<PaneSiteProps, 'pane'>;
  spinner: MatchedIslandSiteEntry<SpinnerSiteProps, 'host', { readonly mode?: SpinnerMode }>;
  'user-message': IslandSiteEntry<UserMessageSiteProps, 'host'>;
  'assistant-message': IslandSiteEntry<AssistantMessageSiteProps, 'host'>;
  'tool-use': MatchedIslandSiteEntry<ToolUseSiteProps, 'host', ToolMatcher>;
  'tool-result': MatchedIslandSiteEntry<ToolResultSiteProps, 'host', ToolMatcher>;
  'tool-group': IslandSiteEntry<ToolGroupSiteProps, 'host'>;
}

export type ExtensionSlot = keyof ExtensionSites;
export type BandSite = {
  [S in ExtensionSlot]: ExtensionSites[S]['result'] extends 'band' ? S : never;
}[ExtensionSlot];
export type HostRenderSite = {
  [S in ExtensionSlot]: ExtensionSites[S]['result'] extends 'host' ? S : never;
}[ExtensionSlot];
/** Sites drawn by `on('ui.render', { site }, hook)`. */
export type UiRenderSite = BandSite;
export type SiteProps<S extends ExtensionSlot> = ExtensionSites[S]['props'];

/** Frozen. `(slot, key)` is the site instance identity; envelope fields are pinned by the host. */
export type SlotEvent<S extends ExtensionSlot = ExtensionSlot> = S extends ExtensionSlot
  ? {
      readonly slot: S;
      readonly key: string;
      readonly surface: ExtensionSurface;
      readonly props: Readonly<SiteProps<S>>;
    }
  : never;

/**
 * `above-prompt` render options alongside `site` (boolean literals): `frameless` drops host card
 * chrome; `overlay` floats the row out of flow with click-through on empty areas.
 */
export interface AbovePromptRenderOptions {
  readonly frameless?: boolean;
  readonly overlay?: boolean;
}

/** Literal site name; only `above-prompt` takes render options. */
export type UiRenderMatcher<S extends UiRenderSite = UiRenderSite> = S extends 'above-prompt'
  ? { readonly site: S } & AbovePromptRenderOptions
  : S extends UiRenderSite
    ? { readonly site: S }
    : never;

/**
 * What a `ui.render` layer receives besides `site`: on the backdrop, the theme the instance draws;
 * on `above-prompt-list` or `floating-list`, the settled `rows` it may filter or reorder in `next(e)`.
 */
export type UiRenderEvent<S extends UiRenderSite = UiRenderSite> = S extends 'backdrop'
  ? { readonly site: S; readonly props: BackdropSiteProps }
  : S extends 'above-prompt-list'
    ? { readonly site: S; readonly props: AbovePromptListSiteProps }
    : S extends 'floating-list'
      ? { readonly site: S; readonly props: FloatingListSiteProps }
      : { readonly site: S };

/** A tree from the site's catalog; `undefined` or `null` draws nothing. */
export type UiDrawing = RenderTree | null | undefined;

/**
 * The drawing of the layers after this one in the chain (previews first, then load order, the
 * first outermost); the last layer's `next()` draws nothing (or stacks `rows` on `above-prompt-list`
 * and `floating-list`). At most once per call: a second call throws `EXTENSION_NEXT_TWICE`.
 */
export type UiRenderNext<S extends UiRenderSite = UiRenderSite> = (
  e?: UiRenderEvent<S>,
) => Promise<RenderTree>;

/** Re-runs after `ctx.ui.invalidate()` or a `ctx.state` key change. */
export type UiRenderHook<S extends UiRenderSite = UiRenderSite> = (
  ctx: ExtensionContext,
  e: UiRenderEvent<S>,
  next: UiRenderNext<S>,
) => UiDrawing | Promise<UiDrawing>;

/** Literal `id` matches across plugin owners; omit it to layer on every pane. */
export interface PaneRenderMatcher {
  readonly site: 'pane';
  readonly id?: string;
}

/** The pane drawn: its `id`, also when the matcher left `id` out. */
export interface PaneRenderEvent {
  readonly site: 'pane';
  readonly id: string;
}

/**
 * Draws a scrollable pane after its owner calls `ctx.ui.open`. Include `await next()` to retain
 * inner layers. Re-runs on `ctx.ui.invalidate()` or a change to a `ctx.state` key it read.
 */
export type PaneRenderHook = (
  ctx: ExtensionContext,
  e: PaneRenderEvent,
  next: () => Promise<RenderTree>,
) => UiDrawing | Promise<UiDrawing>;

type FlattenMatcher<T> = { readonly [K in keyof T]: T[K] };
type ExtractSiteMatcher<Entry> = 'matcher' extends keyof Entry
  ? [NonNullable<Entry['matcher']>] extends [never]
    ? never
    : NonNullable<Entry['matcher']>
  : never;

/** Matcher for a host-owned transcript/status `ui.render` site. */
export type HostRenderMatcher<S extends HostRenderSite = HostRenderSite> = S extends HostRenderSite
  ? [ExtractSiteMatcher<ExtensionSites[S]>] extends [never]
    ? { readonly site: S }
    : FlattenMatcher<{ readonly site: S } & ExtractSiteMatcher<ExtensionSites[S]>>
  : never;

export interface HostRenderEvent<S extends HostRenderSite = HostRenderSite> {
  readonly site: S;
  readonly key: string;
  readonly props: Readonly<SiteProps<S>>;
}

export type HostRenderNext<S extends HostRenderSite = HostRenderSite> = (
  e?: HostRenderEvent<S>,
) => Promise<RenderTree>;

export type HostRenderHook<S extends HostRenderSite = HostRenderSite> = (
  ctx: ExtensionContext,
  e: HostRenderEvent<S>,
  next: HostRenderNext<S>,
) => UiDrawing | Promise<UiDrawing>;

// ---------------------------------------------------------------------------------------------
// Observe events (phase one): no `next`, return value ignored (a `command.run` answer aside),
// cannot change agent behaviour.
// Besides metadata, events carry content: `turn.start.prompt` (text; attachments as metadata
// only), `tool.call.input` (the raw arguments) and `tool.result.output` (the agent-loop result).
// The host reads content only while some activated plugin of the session has a hook for that
// event, so a session nobody listens to pays nothing. Thinking is never included; an answer only
// in `turn.complete` of an agent this plugin started with `ctx.agent.spawn`.
//
// Only the agent's own tool calls are projected. A plugin's `ctx.mcp.call` goes to the audit log,
// never to `tool.call` / `tool.result`, so an observe hook calling `ctx.mcp.call` cannot trigger
// another observe hook.
//
// `agentId` is absent for the session's main agent and set to the child session id for events of
// a subagent or task the main agent started; `sessionId` is always the plugin's own session.

/** Literal values only; an absent field matches every tool. */
export interface ToolMatcher {
  /** The tool name as the agent sees it, e.g. `read` or `mcp__server__get_item`; names match exactly. */
  readonly tool?: string;
  /** MCP server segment of an MCP tool name; never matches a built-in tool. */
  readonly server?: string;
}

interface ObserveEnvelope {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentId?: string;
}

/** One attachment of the prompt, described only: its bytes are never included. */
export interface PromptAttachment {
  /** The attachment's type, e.g. `image` or `file`. */
  readonly kind: string;
  /** The file name, when it has one. */
  readonly name?: string;
}

export interface TurnStartEvent extends ObserveEnvelope {
  /** Unix ms. */
  readonly startedAt: number;
  /** The user input that started the turn; absent if unreadable. */
  readonly prompt?: {
    readonly text: string;
    readonly attachments?: readonly PromptAttachment[];
  };
}

export interface TurnCompleteEvent extends ObserveEnvelope {
  readonly status: 'completed' | 'aborted' | 'error';
  readonly durationMs: number;
  /** Summed over the turn's model requests; absent when the provider reported none. */
  readonly usage?: ModelUsage;
  /** Final reply of a plugin-spawned agent (at most 32 KB). */
  readonly answer?: string;
  /** Set when `answer` was cut at the 32 KB limit. */
  readonly answerTruncated?: true;
  /** Only on an agent this plugin spawned: how it ended. */
  readonly reason?: 'answer' | 'aborted' | 'refusal' | 'error';
}

export interface ToolCallEvent extends ObserveEnvelope {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly server?: string;
  /** Unix ms. */
  readonly startedAt: number;
  /** Raw tool argument object issued by the agent; absent if unreadable. */
  readonly input?: Json;
}

export interface ToolResultEvent extends ObserveEnvelope {
  readonly toolCallId: string;
  readonly toolName: string;
  /** `denied`: a permission rule, a Plugin Hook or the user refused the call. */
  readonly status: 'ok' | 'error' | 'denied';
  readonly durationMs: number;
  /** Agent-loop result (`text` joined by `\n`; `result` present when non-text blocks exist). */
  readonly output?: { readonly text?: string; readonly result?: Json };
}

/** Emitted when context fill or cumulative session token totals change. */
export interface SessionMeasureEvent {
  readonly sessionId: string;
  readonly context: SessionUsage['context'];
  readonly totals?: SessionUsage['totals'];
  readonly rateLimits: readonly never[];
  readonly changed: readonly ('context' | 'totals')[];
}

/**
 * Once per activation, including install, enable, preview, or reload mid-conversation.
 * Seed state or open a pane without focus; a fixed pane id makes opening idempotent after restart.
 * It does not block other work, and its return value is ignored.
 */
export interface SessionStartEvent {
  /** The conversation's working directory, the same as `ctx.session.cwd`. */
  readonly cwd: string;
}

/** Sent only to the pane owner on user close, never for `ctx.ui.close`. */
export interface UiCloseEvent {
  readonly sessionId: string;
  readonly id: string;
}

/** Literal value only; absent matches every pane of the plugin. */
export interface UiCloseMatcher {
  readonly id?: string;
}

/** Fired when the user runs `/<command>` registered by this plugin via `ctx.command.register`. */
export interface CommandRunEvent {
  readonly sessionId: string;
  /** The command name, without the leading `/`. */
  readonly command: string;
  /** Trimmed untrusted text after the command name (`''` when none). */
  readonly args: string;
}

/** Literal value only and required: the name this module passes to `ctx.command.register`. */
export interface CommandRunMatcher {
  readonly command: string;
}

/** Optional short toast text shown to the user after `command.run` (at most `COMMAND_TEXT_MAX`). */
export interface CommandRunResult {
  readonly text?: string;
}

/** Where an Island an event comes from is drawn. */
export type IslandSite = {
  [S in ExtensionSlot]: ExtensionSites[S] extends { readonly islands: true } ? S : never;
}[ExtensionSlot];

/**
 * An Island of this plugin called `surface.post(data)`. Only the plugin that drew the Island
 * receives it, one event per post, in order, at most 32 waiting per plugin and session (a post past
 * that is dropped).
 */
export interface UiMessageEvent {
  readonly sessionId: string;
  readonly site: IslandSite;
  /** The site instance id, on sites addressed by id (e.g. pane). */
  readonly id?: string;
  /** The host site instance key, on host-owned sites (matching `HostRenderEvent.key`). */
  readonly key?: string;
  /** The Island's `key`. */
  readonly element: string;
  /** The surface module, plugin-root relative (`hooks/board.tsx`). */
  readonly module: string;
  readonly data: Json;
}

/** Literal value only; absent matches every Island of the plugin. */
export interface UiMessageMatcher {
  readonly element?: string;
}

/**
 * What a `ui.message` hook answers. `props` replaces the Island's props on screen and keeps its
 * `surface.state`; the first hook answering valid `props` wins. Returning nothing changes nothing
 * on its own: write `ctx.state` (or call `ctx.ui.invalidate()`) to draw the site again.
 */
export interface UiMessageResult {
  readonly props?: Readonly<Record<string, Json>>;
}

export type UiFaultPhase = 'load' | 'render' | 'run';

/**
 * An Island of this plugin failed: its module did not load (`load`), a render threw or returned
 * something that is no tree (`render`), or a callback, timer or listener threw (`run`). The Island
 * shows a placeholder. The return value is ignored; write `ctx.state` to draw something else in its
 * place. The site is drawn again by itself at most once per failed Island.
 */
export interface UiFaultEvent {
  readonly sessionId: string;
  readonly site: IslandSite;
  /** The site instance id, on sites addressed by id (e.g. pane). */
  readonly id?: string;
  /** The host site instance key, on host-owned sites (matching `HostRenderEvent.key`). */
  readonly key?: string;
  readonly element: string;
  readonly module: string;
  readonly phase: UiFaultPhase;
  /** One line, at most 200 characters. */
  readonly reason: string;
}

export interface UiFaultMatcher {
  readonly element?: string;
}

export interface ExtensionObserveEvents extends BunnyObserveEvents {
  'session.start': { event: SessionStartEvent; matcher: never };
  'turn.start': { event: TurnStartEvent; matcher: never };
  'turn.complete': { event: TurnCompleteEvent; matcher: never };
  'tool.call': { event: ToolCallEvent; matcher: ToolMatcher };
  'tool.result': { event: ToolResultEvent; matcher: ToolMatcher };
  'session.measure': { event: SessionMeasureEvent; matcher: never };
  'ui.close': { event: UiCloseEvent; matcher: UiCloseMatcher };
  'command.run': { event: CommandRunEvent; matcher: CommandRunMatcher; result: CommandRunResult };
  'ui.message': { event: UiMessageEvent; matcher: UiMessageMatcher; result: UiMessageResult };
  'ui.fault': { event: UiFaultEvent; matcher: UiFaultMatcher };
}

export type ObserveEventName = keyof ExtensionObserveEvents;
export type ObserveEvent<E extends ObserveEventName> = Readonly<ExtensionObserveEvents[E]['event']>;

type ObserveEventsWithMatcher = {
  [E in ObserveEventName]: [ExtensionObserveEvents[E]['matcher']] extends [never] ? never : E;
}[ObserveEventName];

/** Events whose matcher may be left out: none, or one with only optional fields. */
type ObserveEventsWithoutRequiredMatcher = {
  [E in ObserveEventName]: [ExtensionObserveEvents[E]['matcher']] extends [never]
    ? E
    : Record<string, never> extends ExtensionObserveEvents[E]['matcher']
      ? E
      : never;
}[ObserveEventName];

/** The return value is ignored, except for events that declare a `result` (`command.run`, `ui.message`). */
type ObserveHookReturn<E extends ObserveEventName> = ExtensionObserveEvents[E] extends {
  readonly result: infer R;
}
  ? R | void | Promise<R | void>
  : void | Promise<unknown>;

export type ObserveHook<E extends ObserveEventName> = (
  ctx: ExtensionContext,
  e: ObserveEvent<E>,
) => ObserveHookReturn<E>;

/**
 * Only call `on()` directly at the top level of `register`, with an object-literal matcher;
 * validate extracts hooks statically and the host compares them at load.
 */
export interface On {
  <S extends UiRenderSite>(
    event: 'ui.render',
    matcher: UiRenderMatcher<S>,
    hook: UiRenderHook<S>,
  ): void;
  (event: 'ui.render', matcher: PaneRenderMatcher, hook: PaneRenderHook): void;
  <S extends HostRenderSite>(
    event: 'ui.render',
    matcher: HostRenderMatcher<S>,
    hook: HostRenderHook<S>,
  ): void;
  <E extends ObserveEventsWithoutRequiredMatcher>(event: E, hook: ObserveHook<E>): void;
  <E extends ObserveEventsWithMatcher>(
    event: E,
    matcher: ExtensionObserveEvents[E]['matcher'],
    hook: ObserveHook<E>,
  ): void;
}

/** `options` is always an empty object in phase one. */
export type Register = (on: On, options?: Readonly<Record<string, never>>) => void;

/**
 * Matcher fields for observe events; each field is a literal.
 */
export interface ObserveEventSpec {
  readonly event: ObserveEventName;
  readonly matcherFields: readonly SiteMatcherField[];
}

const toolFields = Object.freeze([
  { name: 'tool', required: false },
  { name: 'server', required: false },
] as const);

type CoreObserveEvents = Omit<ExtensionObserveEvents, keyof BunnyObserveEvents>;
type CoreObserveEventName = keyof CoreObserveEvents;

const CORE_OBSERVE_EVENT_MATCHERS = defineExactObserveMatchers<CoreObserveEvents>()({
  'session.start': [],
  'turn.start': [],
  'turn.complete': [],
  'tool.call': toolFields,
  'tool.result': toolFields,
  'session.measure': [],
  'ui.close': [{ name: 'id', required: false }],
  'command.run': [{ name: 'command', required: true }],
  'ui.message': [{ name: 'element', required: false }],
  'ui.fault': [{ name: 'element', required: false }],
});

const OBSERVE_EVENT_TABLE: readonly ObserveEventSpec[] = Object.freeze([
  ...(
    Object.entries(CORE_OBSERVE_EVENT_MATCHERS) as [
      CoreObserveEventName,
      readonly SiteMatcherField[],
    ][]
  ).map(([event, matcherFields]) => Object.freeze({ event, matcherFields })),
  ...BUNNY_OBSERVE_EVENT_SPECS,
]);

export const OBSERVE_EVENT_NAMES: readonly ObserveEventName[] = Object.freeze(
  OBSERVE_EVENT_TABLE.map((spec) => spec.event),
);

export function isObserveEventName(name: string): name is ObserveEventName {
  return (OBSERVE_EVENT_NAMES as readonly string[]).includes(name);
}

export function observeEventSpec(name: ObserveEventName): ObserveEventSpec {
  const spec = OBSERVE_EVENT_TABLE.find((candidate) => candidate.event === name);
  if (!spec) throw new Error(`Observe event "${name}" is missing from the observe event table`);
  return spec;
}

/** The fields a matcher is compared by: a command name is its key, any other value is itself. */
export function matcherIdentity(
  event: ObserveEventName,
  matcher: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (event !== 'command.run' || matcher?.command === undefined) return matcher;
  return { ...matcher, command: commandNameKey(matcher.command) };
}

export function matchesObserveHook(
  hook: { readonly slot: string; readonly matcher?: Readonly<Record<string, string>> },
  event: ObserveEventName,
  match: Readonly<Record<string, string>>,
): boolean {
  if (hook.slot !== event) return false;
  const wanted = matcherIdentity(event, hook.matcher) ?? {};
  const actual = matcherIdentity(event, match) ?? {};
  return observeEventSpec(event).matcherFields.every(
    ({ name }) => wanted[name] === undefined || wanted[name] === actual[name],
  );
}

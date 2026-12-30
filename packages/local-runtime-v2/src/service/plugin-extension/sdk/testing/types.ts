/**
 * `/testing` contract. Tests run a plugin in the host's thread through the real realm, layer
 * dispatcher and tree validator; `core`, `mcp`, `http`, `clock` and extra `mods` are injected.
 */

import type {
  BunnyNavigateTarget,
  BunnyObserveEventName,
  ExtensionBunny,
  ExtensionBunnySessionScope,
} from '../../bunny/contracts.js';
import type {
  ElementName,
  ExtensionCommandItem,
  IslandKeyEvent,
  IslandPointerEvent,
  Json,
  RenderCatalogElement,
  RenderHostNode,
  RenderTree,
  SiteSpec,
} from '@mavis/shared/plugin-extension';

import type {
  AgentInfo,
  AgentSpawnResult,
  AgentSpawnSpec,
  ExtensionThemeSet,
  McpResult,
  ModelCompleteReason,
  ModelCompleteRequest,
  ModelUsage,
  PromptSuggestResult,
  SessionUsage,
} from '../contracts/context.js';
import type {
  CommandRunResult,
  ExtensionSlot,
  HostRenderSite,
  ObserveEvent,
  Register,
  SiteProps,
  SlotEvent,
  UiRenderSite,
} from '../contracts/events.js';

export type TestMcpHandler = (
  server: string,
  tool: string,
  args: Json | undefined,
) => McpResult | Promise<McpResult>;

/** Takes the request as it would be sent, so `method` is `GET` unless the hook named another. */
export type TestHttpHandler = (request: {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}) => TestHttpResponse | Promise<TestHttpResponse>;

/** Defaults to status 200 with no headers and an empty text. */
export interface TestHttpResponse {
  readonly status?: number;
  /** Header names are lower-cased; duplicates joined with `\n` (`set-cookie`) or `, `. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly text?: string;
}

export type TestModelHandler = (
  request: ModelCompleteRequest,
) => TestModelResult | Promise<TestModelResult>;

type TestModelResult =
  | {
      readonly isAnswered: true;
      readonly text: string;
      readonly usage?: TestModelUsage;
    }
  | {
      readonly isAnswered: false;
      readonly reason: ModelCompleteReason;
      readonly usage?: TestModelUsage;
    };

type TestModelUsage = Pick<ModelUsage, 'inputTokens' | 'outputTokens'> &
  Partial<Pick<ModelUsage, 'cacheReadTokens' | 'cacheWriteTokens'>>;

/** Stand-in for the renderer's composer; `draft` defaults to empty and `suggest` to shown. */
export interface TestComposer {
  readonly draft?: string;
  readonly suggest?: (text: string) => PromptSuggestResult;
}

export interface TestAgentHandlers {
  readonly list?: () => readonly AgentInfo[] | Promise<readonly AgentInfo[]>;
  /** Answers `ctx.agent.spawn`; defaults to `{ agentId: 'agent-1', model: 'test/model' }`. */
  readonly spawn?: (spec: AgentSpawnSpec) => AgentSpawnResult | Promise<AgentSpawnResult>;
}

/** What `completeAgent` reports: the agent's `turn.complete` as its spawner receives it. */
export interface TestAgentCompletion {
  readonly agentId: string;
  readonly answer: string;
  /** Defaults to `answer`; also picks the event's `status`. */
  readonly reason?: 'answer' | 'aborted' | 'refusal' | 'error';
}

interface MountCommon {
  readonly bunny?: Partial<ExtensionBunny>;
  /** The spec is snapshotted at mount: own enumerable properties are copied, and methods retain the original object as `this`. Class instances are not supported. */
  readonly agent?: TestAgentHandlers;
  readonly model?: TestModelHandler;
  readonly composer?: TestComposer;
  /** Answers `ctx.session.usage()`; defaults to a 200 000-token window with nothing measured. */
  readonly usage?: SessionUsage;
  /** Optional `ctx.session.bunnyScope` role for testing Bunny-scoped hooks and sites. */
  readonly bunnyScope?: ExtensionBunnySessionScope;
  /** Module under test; import it from the package entry (`import { register } from './register'`). */
  readonly register: Register;
  readonly mcp?: TestMcpHandler;
  readonly http?: TestHttpHandler;
  /** `fake` (default) only advances through `MountedSite.advance`. */
  readonly clock?: 'fake' | 'real';
  /** Initial `ctx.state` of the module under test, merged over its `defineState` defaults. */
  readonly state?: Readonly<Record<string, Json>>;
}

/**
 * A site the module draws with `ui.render`: `above-prompt` and `floating` render the two-step band
 * or floating box (each plugin's own block plus `*-list`), `above-prompt-list` and `floating-list`
 * arrange `props.rows`, `pane` draws the page of `id`, and host-owned transcript/status sites take
 * `props` plus optional `key` / `core`.
 */
export type UiRenderMountOptions<
  S extends UiRenderSite | 'pane' | HostRenderSite = UiRenderSite | 'pane' | HostRenderSite,
> = MountCommon & {
  readonly site: S;
  readonly mods?: readonly Register[];
} & (S extends 'pane' ? { readonly id: string } : { readonly id?: never }) &
  (S extends HostRenderSite
    ? {
        readonly key?: string;
        readonly props: SiteProps<S>;
        readonly core?: (e: SlotEvent<S>) => RenderTree | Promise<RenderTree>;
      }
    : S extends 'above-prompt-list' | 'floating-list'
      ? { readonly props?: SiteProps<S> }
      : { readonly props?: never });

/** A tree site instance rendered through the layer chain. */
export interface MountOptions<S extends ExtensionSlot = ExtensionSlot> extends MountCommon {
  readonly slot: S;
  readonly key: string;
  readonly props?: SiteProps<S>;
  /** Matcher fields of the site instance (`id` defaults to `key`). */
  readonly match?: Readonly<Record<string, string>>;
  /** Stand-in for the host default view at the innermost layer. */
  readonly core?: (e: SlotEvent<S>) => RenderTree | Promise<RenderTree>;
  /** Other plugin modules on the same chain, outermost first. */
  readonly mods?: readonly Register[];
}

/** Side effects the host would send to the renderer. */
export type TestEffect =
  | {
      readonly type: 'bunny.navigate';
      readonly plugin: string;
      readonly target: BunnyNavigateTarget;
    }
  | { readonly type: 'ui.toast'; readonly plugin: string; readonly text: string }
  | {
      readonly type: 'ui.open';
      readonly plugin: string;
      readonly id: string;
      readonly title: string;
      readonly focus?: boolean;
    }
  | { readonly type: 'ui.close'; readonly plugin: string; readonly id: string }
  /** `ctx.theme.set`: the artwork scene and anchors as the host validated them. */
  | {
      readonly type: 'theme.set';
      readonly plugin: string;
      readonly scene?: string;
      readonly colors?: ExtensionThemeSet['colors'];
    }
  | { readonly type: 'theme.clear'; readonly plugin: string }
  | {
      readonly type: 'prompt.fill';
      readonly plugin: string;
      readonly text: string;
      readonly mode: 'replace' | 'append';
    }
  | { readonly type: 'agent.spawn'; readonly plugin: string; readonly spec: AgentSpawnSpec };

/** Host or validator finding on a mounted site; `fix` is set when the code has one. */
export interface TestDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
  readonly plugin?: string;
}

export interface MountedSite<S extends ExtensionSlot = ExtensionSlot> {
  readonly slot: S;
  readonly key: string;
  /** Latest tree as the renderer would replay it; `core` output replaces the host node. */
  tree(): RenderTree;
  /** `ctx.state` of the module under test. */
  state(): Readonly<Record<string, Json>>;
  readonly diagnostics: readonly TestDiagnostic[];
  readonly effects: readonly TestEffect[];
  /** Runs due `ctx.clock` and Island `surface.every` callbacks on the fake clock. */
  advance(ms: number): Promise<void>;
}

export interface NodeQuery {
  readonly type?: ElementName | 'host';
  readonly key?: string;
  readonly label?: string;
  /** Matches the node's own text: string children, or `label` / `text` / `source` props. */
  readonly text?: string | RegExp;
}

export interface FoundNode {
  readonly node: RenderCatalogElement | RenderHostNode;
  /** Outer child indexes, or a composite `/@island` path for an Island descendant. */
  readonly path: readonly number[] | string;
}

export type IslandTarget = string | { readonly plugin?: string; readonly key: string };

export interface WaitForOptions {
  readonly timeoutMs?: number;
}

export interface Matchers {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toBeTruthy(): void;
  toBeDefined(): void;
  toContain(expected: unknown): void;
  toMatch(expected: string | RegExp): void;
  readonly not: Omit<Matchers, 'not'>;
}

export type TestFunction = () => void | Promise<void>;

export interface ExtensionTesting {
  mount<S extends UiRenderSite | 'pane' | HostRenderSite>(
    options: UiRenderMountOptions<S>,
  ): Promise<MountedSite<S>>;
  mount<S extends ExtensionSlot>(options: MountOptions<S>): Promise<MountedSite<S>>;
  find(site: MountedSite, query: NodeQuery): FoundNode | undefined;
  findAll(site: MountedSite, query: NodeQuery): FoundNode[];
  /** Activates `Button.onPress`, `Switch.onChange`, `Select.onSelect`, or `Input.onInput`/`onSubmit`. */
  press(site: MountedSite, target?: FoundNode | NodeQuery, value?: Json): Promise<void>;
  pointer(site: MountedSite, target: IslandTarget, event: IslandPointerEvent): Promise<void>;
  key(site: MountedSite, target: IslandTarget, event: IslandKeyEvent): Promise<void>;
  resizeIsland(
    site: MountedSite,
    target: IslandTarget,
    size: { readonly columns: number; readonly rows: number },
  ): Promise<void>;
  waitFor<T>(assertion: () => T | Promise<T>, options?: WaitForOptions): Promise<T>;
  /** Fires `turn.complete` for a spawned agent and waits for re-renders. */
  completeAgent(site: MountedSite, completion: TestAgentCompletion): Promise<void>;
  /** Fires a Bunny semantic observe event (`bunny.*`) and waits for re-renders. */
  emitBunnyEvent<E extends BunnyObserveEventName>(
    site: MountedSite,
    event: E,
    payload: Omit<ObserveEvent<E>, 'sessionId'> & { readonly sessionId?: string },
  ): Promise<void>;
  /** The commands the plugins registered in the mounted site's session, as `ctx.command.list()`. */
  listCommands(site: MountedSite): Promise<readonly ExtensionCommandItem[]>;
  /** Runs `/<name> <args>` via `command.run` (`args` at most 4096 characters) and waits for re-renders. */
  runCommand(site: MountedSite, name: string, args?: string): Promise<CommandRunResult>;
  unmount(site: MountedSite): Promise<void>;
  /** Registers a test case; the `extension test` action runs them in file order. */
  test(name: string, fn: TestFunction): void;
  expect(actual: unknown): Matchers;
}

// ---------------------------------------------------------------------------------------------
// Host-facing driver: the extension host implements it; plugin code never sees it.

export type TestGestureKind = 'press' | 'input' | 'select';

export type IslandInteraction =
  | { readonly type: 'pointer'; readonly event: IslandPointerEvent }
  | { readonly type: 'key'; readonly event: IslandKeyEvent }
  | { readonly type: 'resize'; readonly columns: number; readonly rows: number };

export interface DriverIslands {
  tree(island: RenderCatalogElement): RenderTree;
  held(
    island: RenderCatalogElement,
    gestures: readonly { readonly handle: number; readonly value?: Json }[],
  ): Promise<void>;
  dispatch(target: IslandTarget, interaction: IslandInteraction): void;
}

export type DriverRender =
  | {
      readonly kind: 'tree';
      readonly renderSeq: number;
      readonly tree: RenderTree;
      readonly coreProps?: Readonly<Record<string, Json>>;
      readonly islandBundles?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'hostDefault';
      readonly renderSeq: number;
      readonly coreProps: Readonly<Record<string, Json>>;
      readonly islandBundles?: never;
    };

export interface DriverMountSpec {
  readonly bunny?: Partial<ExtensionBunny>;
  readonly agent?: TestAgentHandlers;
  readonly model?: TestModelHandler;
  readonly composer?: TestComposer;
  readonly usage?: SessionUsage;
  readonly bunnyScope?: ExtensionBunnySessionScope;
  readonly register: Register;
  readonly mods: readonly Register[];
  readonly slot: string;
  readonly key: string;
  readonly id?: string;
  readonly props: Readonly<Record<string, Json>>;
  readonly match: Readonly<Record<string, string>>;
  readonly clock: 'fake' | 'real';
  readonly mcp?: TestMcpHandler;
  readonly http?: TestHttpHandler;
  readonly state?: Readonly<Record<string, Json>>;
}

export interface DriverSite {
  readonly site: SiteSpec;
  /** Resolved site instance key after mount normalization. */
  readonly key?: string;
  readonly islands?: DriverIslands;
  /** Latest render; `undefined` before the first render settled. */
  current(): DriverRender | undefined;
  gesture(input: {
    readonly kind: TestGestureKind;
    readonly renderSeq: number;
    readonly plugin: string;
    readonly handle: number;
    readonly value?: Json;
  }): Promise<void>;
  completeAgent(completion: TestAgentCompletion): Promise<void>;
  emitBunnyEvent<E extends BunnyObserveEventName>(
    event: E,
    payload: Omit<ObserveEvent<E>, 'sessionId'> & { readonly sessionId?: string },
  ): Promise<void>;
  /** `ctx.command` of the mounted session, through the production command service. */
  readonly command: {
    list(): Promise<readonly ExtensionCommandItem[]>;
    /** `args` defaults to `''`, as when the user typed only the name. */
    run(name: string, args?: string): Promise<CommandRunResult>;
  };
  /** Waits until no re-render or callback is pending. */
  settle(): Promise<void>;
  advance(ms: number): Promise<void>;
  state(): Readonly<Record<string, Json>>;
  diagnostics(): readonly TestDiagnostic[];
  effects(): readonly TestEffect[];
  unmount(): Promise<void>;
}

export interface TestingDriver {
  mount(spec: DriverMountSpec): Promise<DriverSite>;
  /** Real-time pause used by `waitFor` between attempts. */
  sleep(ms: number): Promise<void>;
}

export interface RegisteredTest {
  readonly name: string;
  readonly fn: TestFunction;
}

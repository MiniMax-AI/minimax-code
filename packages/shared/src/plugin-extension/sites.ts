/**
 * Site table. Every consumer looks sites up here instead of hard-coding slot names, matcher
 * fields or tree constraints, so the phase-one site list can change without touching logic.
 */

import { ELEMENT_NAMES } from './catalog.js';
import type { ElementName } from './catalog.js';
import type { CompleteThemeMode, ResolvedThemeMode } from './theme-derive.js';
import { jsonEqual, TREE_LIMITS } from './tree.js';
import type { Json, RenderTree, TreeLimits } from './tree.js';

/** `page`: full panel; `card`: block inside the conversation; `line`: single-line inline bar. */
export type TreeProfile = 'page' | 'card' | 'line';

/** `hostDefault`: the innermost layer is a host view (`{ type: 'host' }`); `none`: no core. */
export type SiteCoreKind = 'none' | 'hostDefault';

/**
 * Instance ownership:
 * - `singleton`: one per session, keyed by slot (`above-prompt`, `backdrop`, `theme`).
 * - `plugin`: opened by a plugin (`ctx.ui.open`), keyed `<pluginId>/<id>`, requires `coreKind: 'none'`.
 * - `host`: created per host item lifecycle (message, tool call, spinner, tool group).
 */
export type SiteOwnerKind = 'singleton' | 'plugin' | 'host';

export interface SiteMatcherField {
  readonly name: string;
  readonly required: boolean;
}

export interface SiteSpec {
  readonly slot: string;
  readonly ownerKind?: SiteOwnerKind;
  readonly matcherFields: readonly SiteMatcherField[];
  readonly treeProfile: TreeProfile;
  readonly coreKind: SiteCoreKind;
  /** Elements a tree site accepts; absent means the whole catalog. */
  readonly elements?: readonly ElementName[];
  readonly drawnBy?: typeof UI_RENDER_EVENT;
  readonly hostOnly?: true;
  readonly svgScene?: true;
  /** True for child-window sites (`bunny-island`) where parent-document portals cannot render. */
  readonly disallowPortal?: true;
}

export interface TreeProfileSpec {
  readonly limits: TreeLimits;
  readonly singleLine: boolean;
}

export const TREE_PROFILE_SPECS: Readonly<Record<TreeProfile, TreeProfileSpec>> = Object.freeze({
  page: { limits: TREE_LIMITS, singleLine: false },
  card: { limits: TREE_LIMITS, singleLine: false },
  line: { limits: TREE_LIMITS, singleLine: true },
});

/** The event that draws plugin bands and panes: `on('ui.render', { site, ... }, hook)`. */
export const UI_RENDER_EVENT = 'ui.render';

/** `ui.render` matcher: the site name only. */
export const UI_RENDER_MATCHER_FIELDS: readonly SiteMatcherField[] = Object.freeze([
  { name: 'site', required: true },
]);

/** The backdrop site's slot and its instance key; one instance per session, drawn behind the app. */
export const BACKDROP_SITE = 'backdrop';

/**
 * What a backdrop layer receives in `e.props`: the plugin that set the session's theme, the scene
 * name it chose and the record's revision. The renderer always sends the frozen empty `NO_THEME`
 * as the instance props, so this object never travels up from the window: the runtime writes these
 * fields into every backdrop render (`themedProps` in `renderer-surface.ts`), advances the props
 * version with them, and returns the same object as the `coreProps` of a `hostDefault` answer. A
 * theme change reaches the window as an `invalidate` of the `backdrop`/`theme` instances, not as a
 * props change. A hook that is not the layer the theme names returns `next()`. No plugin theme
 * means empty names and revision 0, which is the user's own wallpaper.
 */
export interface BackdropSiteProps {
  /** Owner of the session's theme record; empty when no plugin theme is set. */
  readonly plugin: string;
  /** The scene name the owner chose; empty when no plugin theme is set. */
  readonly scene: string;
  /** Bumped on every set and clear; 0 when no plugin theme is set. */
  readonly revision: number;
}

/**
 * The bounds of `BackdropAppearance.blur` (a glass blur too) and `.dim`, and the appearance of a backdrop that names
 * none. One definition for the runtime validator, the site props it answers with and the renderer
 * that styles the layer: a widened bound can never be accepted on one side and clamped on the other.
 */
export const BACKDROP_BLUR_MAX = 30;
export const BACKDROP_DIM_MAX = 100;

/** The longest `scene` a theme may name, in characters. */
export const BACKDROP_SCENE_MAX = 64;

/**
 * What a backdrop looks like when nothing said otherwise: no blur, and the wallpaper's own dim, so
 * a theme that names neither reads like the wallpaper it replaced.
 */
export const BACKDROP_DEFAULT_APPEARANCE: BackdropAppearance = Object.freeze({ blur: 0, dim: 22 });

/**
 * How the window frosts the reading surfaces (the reply rows) over the drawing. A field the theme
 * left out keeps the window's own: an 8 px blur in the Desktop app, the palette's
 * `bg_default_primary`, at that color's own alpha.
 */
export interface BackdropGlass {
  /** 0..`BACKDROP_BLUR_MAX` pixels. */
  readonly blur?: number;
  /** `#rrggbb` or `#rrggbbaa`, as `parseThemeHex` answers it. */
  readonly tint?: string;
  /** 0..1, the surface's whole opacity; left out, the surface keeps its color's own alpha. */
  readonly opacity?: number;
}

/**
 * What the renderer draws for a session's backdrop beyond the drawing itself: the blur and dim the
 * theme asked for, applied to the site's own layer, and the glass over it. The host answers every `backdrop` render with
 * it in `coreProps`, which is otherwise empty on a site without a host view.
 */
export interface BackdropAppearance {
  /** 0..`BACKDROP_BLUR_MAX`; 0 when no plugin theme is set. */
  readonly blur: number;
  /** 0..`BACKDROP_DIM_MAX`; the wallpaper's own 22 when no plugin theme is set. */
  readonly dim: number;
  /** Absent: the window's own glass. `false`: none, the rows sit on the drawing itself. */
  readonly glass?: BackdropGlass | false;
}

/**
 * The theme site's slot and its instance key: one instance per session that carries the palette
 * the session's plugin theme derived. Host-only (`SiteSpec.hostOnly`): the runtime answers it.
 */
export const THEME_SITE = 'theme';

/**
 * The `kind: 'error'` code the runtime answers the `theme` and `backdrop` instances with while a
 * `session.start` that may set the session's theme has neither set nor cleared it (a session
 * opened for the first time, or a plugin activated mid-session), for at most the host's
 * `themeStartHoldMs`. The theme is not decided yet: the window keeps what it shows, and the runtime
 * invalidates both instances once it is.
 */
export const THEME_STARTING_CODE = 'EXTENSION_THEME_STARTING';

/**
 * What the host answers the `theme` instance with in `coreProps`: the plugin that set the session's
 * theme (empty when none), its display name when it is installed with one, and the palette it
 * derived. `scheme` is the light or dark the window wears while the theme is set: present for one set
 * of anchors or a single half, absent with no colors or with both halves, where the user's own
 * choice stands.
 */
export interface ThemeSiteCoreProps {
  readonly plugin: string;
  readonly displayName?: string;
  readonly palette?: BackdropThemePalette;
  readonly scheme?: ResolvedThemeMode;
}

/** Both modes of a derived palette: the window can switch between them without another `set`. */
export interface BackdropThemePalette {
  readonly light: CompleteThemeMode;
  readonly dark: CompleteThemeMode;
}

/**
 * The status band above the main composer, drawn in two steps under one instance
 * (`slot = key = 'above-prompt'`): every plugin's `above-prompt` hook draws its own row, then the
 * `above-prompt-list` chain filters or reorders those rows (`AbovePromptListSiteProps`).
 */
export const ABOVE_PROMPT_SITE = 'above-prompt';
export const ABOVE_PROMPT_LIST_SITE = 'above-prompt-list';

/** True for either slot of the two-step above-prompt band (`above-prompt` or `above-prompt-list`). */
export function isAbovePromptSlot(slot: string): boolean {
  return slot === ABOVE_PROMPT_SITE || slot === ABOVE_PROMPT_LIST_SITE;
}

/**
 * The floating block: a draggable box over the conversation, drawn in the same two steps as the
 * above-prompt band (`slot = key = 'floating'`): every plugin's `floating` hook draws its own
 * block, then the `floating-list` chain filters or reorders those blocks.
 */
export const FLOATING_SITE = 'floating';
export const FLOATING_LIST_SITE = 'floating-list';

/** True for either slot of the two-step floating block (`floating` or `floating-list`). */
export function isFloatingSlot(slot: string): boolean {
  return slot === FLOATING_SITE || slot === FLOATING_LIST_SITE;
}

/** A site whose hooks each draw one plugin row: `above-prompt` or `floating`. */
export function isRowSite(slot: string): boolean {
  return slot === ABOVE_PROMPT_SITE || slot === FLOATING_SITE;
}

/** A site whose hooks arrange the rows its row site drew: `above-prompt-list` or `floating-list`. */
export function isRowListSite(slot: string): boolean {
  return slot === ABOVE_PROMPT_LIST_SITE || slot === FLOATING_LIST_SITE;
}

/** The list slot that arranges the rows of either slot of a two-step band; `undefined` elsewhere. */
export function rowListSlotOf(slot: string): string | undefined {
  if (isAbovePromptSlot(slot)) return ABOVE_PROMPT_LIST_SITE;
  if (isFloatingSlot(slot)) return FLOATING_LIST_SITE;
  return undefined;
}

/** True when both slots belong to the same two-step band (row site and its list). */
export function sameRowListPair(a: string | undefined, b: string | undefined): boolean {
  return Boolean(
    a &&
    b &&
    ((isAbovePromptSlot(a) && isAbovePromptSlot(b)) || (isFloatingSlot(a) && isFloatingSlot(b))),
  );
}

/** One plugin's accepted `above-prompt` row. */
export interface AbovePromptRow {
  readonly plugin: string;
  readonly tree: RenderTree;
}

/** What a `floating` hook receives in `e.props`: nothing. */
export type FloatingSiteProps = Readonly<Record<string, never>>;

/** One plugin's accepted `floating` block. */
export type FloatingRow = AbovePromptRow;

/** What a `floating-list` layer receives in `e.props` and may pass on filtered to `next(e)`. */
export interface FloatingListSiteProps {
  readonly rows: readonly FloatingRow[];
}

/** What an `above-prompt-list` layer receives in `e.props` and may pass on filtered to `next(e)`. */
export interface AbovePromptListSiteProps {
  readonly rows: readonly AbovePromptRow[];
}

/**
 * Checks the rows an `above-prompt-list` layer passes to `next(e)` against the rows it received:
 * an array whose every item equals (`jsonEqual`) one received row, each received row used at most
 * once. Filtering and reordering pass; a changed, made-up or repeated row fails. On success the
 * answer holds the received rows themselves, never the layer's copies.
 */
export function validateAbovePromptRows(
  received: readonly AbovePromptRow[],
  candidate: unknown,
):
  | { readonly ok: true; readonly rows: readonly AbovePromptRow[] }
  | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(candidate)) return { ok: false, message: 'props.rows must be an array' };
  const used = new Set<number>();
  const rows: AbovePromptRow[] = [];
  for (let index = 0; index < candidate.length; index += 1) {
    const match = received.find((row, at) => {
      if (used.has(at) || !jsonEqual(candidate[index], row)) return false;
      used.add(at);
      return true;
    });
    if (match === undefined) {
      return {
        ok: false,
        message: `props.rows[${index}] is not an unchanged, unrepeated row this layer received`,
      };
    }
    rows.push(match);
  }
  return { ok: true, rows };
}

/** Render option keys an `above-prompt` drawing may carry alongside its `site`. */
export const ABOVE_PROMPT_RENDER_OPTION_FIELDS = Object.freeze(['frameless', 'overlay'] as const);
export type AbovePromptRenderOptionField = (typeof ABOVE_PROMPT_RENDER_OPTION_FIELDS)[number];

export function isAbovePromptRenderOptionField(
  value: string,
): value is AbovePromptRenderOptionField {
  return value === 'frameless' || value === 'overlay';
}

/**
 * A status band: text, tags, form controls (`Input`, `Select`, `Switch`), spinners, progress,
 * links, buttons, inline drawings and Islands; no `Markdown` or `Code` blocks.
 */
const ABOVE_PROMPT_ELEMENTS: readonly ElementName[] = Object.freeze([
  'Box',
  'Text',
  'Button',
  'Tag',
  'Input',
  'Select',
  'Switch',
  'Spinner',
  'Progress',
  'Link',
  'Svg',
  'Island',
]);

/**
 * What a plugin may draw behind the app: artwork and its caption, nothing the user can operate.
 * The layer sits under every interactive surface with `pointer-events: none`.
 */
const BACKDROP_ELEMENTS: readonly ElementName[] = Object.freeze(['Box', 'Text', 'Svg']);

export const SPINNER_SITE = 'spinner';
export const USER_MESSAGE_SITE = 'user-message';
export const ASSISTANT_MESSAGE_SITE = 'assistant-message';
export const TOOL_USE_SITE = 'tool-use';
export const TOOL_RESULT_SITE = 'tool-result';
export const TOOL_GROUP_SITE = 'tool-group';
export const BUNNY_MATTER_DETAIL_SITE = 'bunny-matter-detail';
export const BUNNY_ISLAND_SITE = 'bunny-island';

/**
 * Bunny's Dynamic Island renders inside a separate child BrowserWindow via React `createPortal`.
 * Keep inline elements only: exclude `Markdown`, `Code`, `Select` (parent-document dropdown portal)
 * and `Island` (parent-document sandboxed iframe).
 */
const BUNNY_ISLAND_ELEMENTS: readonly ElementName[] = Object.freeze([
  'Box',
  'Text',
  'Button',
  'Tag',
  'Input',
  'Switch',
  'Spinner',
  'Progress',
  'Link',
  'Svg',
]);

export const SPINNER_MODES = Object.freeze([
  'requesting',
  'thinking',
  'tool-use',
  'responding',
] as const);
export type SpinnerMode = (typeof SPINNER_MODES)[number];

export interface SpinnerSiteProps {
  readonly word: string;
  readonly message: string | null;
  readonly suffix: string;
  readonly mode: SpinnerMode;
}

export type UserMessageOrigin =
  | { readonly kind: 'user' }
  | { readonly kind: 'plugin'; readonly plugin: string };

export interface UserMessageSiteProps {
  readonly text: string;
  readonly origin: UserMessageOrigin;
  readonly isExpanded: boolean;
}

export interface AssistantMessageSiteProps {
  readonly text: string;
  readonly isFirstOfReply: boolean;
}

export interface ToolUseSiteProps {
  readonly toolCallId: string;
  readonly tool: string;
  readonly server?: string;
  readonly input: Json;
  readonly isRunning: boolean;
  readonly isErrored: boolean;
  readonly isInterrupted: boolean;
  readonly isExpanded?: boolean;
  readonly output?: Json;
}

export interface ToolResultSiteProps {
  readonly toolCallId: string;
  readonly tool: string;
  readonly server?: string;
  readonly output: Json;
  readonly isErrored: boolean;
  readonly isExpanded?: boolean;
}

export interface ToolGroupCall {
  readonly toolCallId: string;
  readonly tool: string;
  readonly server?: string;
  readonly input: Json;
  readonly isRunning: boolean;
  readonly isErrored: boolean;
  readonly isInterrupted: boolean;
  readonly output?: Json;
}

export interface ToolGroupSiteProps {
  readonly calls: readonly ToolGroupCall[];
  readonly isActive: boolean;
  readonly isExpanded: boolean;
  readonly isCallsOnly: boolean;
}

export interface BunnyMatterDetailSiteProps {
  readonly spaceId: string;
  readonly name: string;
  readonly active: boolean;
  readonly goal: string | null;
  readonly projects: readonly string[];
  readonly totalTasks: number;
  readonly deliverableCount: number | null;
}

export interface BunnyIslandSiteProps {
  readonly unreadCount: number;
  readonly runningTaskCount: number;
  readonly attentionCount: number;
}

export type BunnyNavigateTarget =
  | { readonly kind: 'matter'; readonly spaceId: string }
  | { readonly kind: 'assignment'; readonly taskSessionId: string }
  | { readonly kind: 'message'; readonly messageId: string };

/**
 * Shared product attention rule for whether a Bunny assignment is interrupted and awaits human
 * intervention (matching Bunny UI `assignmentDetailState === 'interrupted'`).
 *
 * Kept self-contained inside `plugin-extension/` because packaged Electron extension workers
 * unpack only `@mavis/shared/dist/plugin-extension/**`; parity-tested against
 * `@mavis/shared/bunny-assignment-purpose`.
 */
export function isBunnyAssignmentInterrupted(input: {
  readonly state?: string;
  readonly reviewing?: boolean;
  readonly completion?: { readonly state?: string; readonly reason?: string } | null;
}): boolean {
  const { completion } = input;
  if (completion) {
    if (completion.state === 'cancelled' || completion.reason === 'cancelled') return false;
    if (completion.state === 'taken_over' || completion.reason === 'taken_over') return false;
    return completion.reason === 'stalled';
  }
  return (
    input.state === 'review_failed' || (input.state === 'failed' && input.reviewing === undefined)
  );
}

const TOOL_MATCHER_FIELDS: readonly SiteMatcherField[] = Object.freeze([
  { name: 'tool', required: false },
  { name: 'server', required: false },
]);

/**
 * Sites every consumer looks up here. `backdrop` is the session's background: one instance per
 * session in place of the wallpaper, chained like `above-prompt` and filtered by each layer itself on
 * `e.props.plugin` and `e.props.scene`. `theme` is the session's derived palette, one host-only
 * instance per session that no plugin draws.
 *
 * `above-prompt` is one status band per session above the main composer: each plugin draws its own
 * row there and `above-prompt-list` arranges the rows (both evaluated for the `above-prompt`
 * instance; the list has no instance of its own). `floating` and `floating-list` work the same way
 * for the draggable block over the conversation, with the whole catalog. `pane` is a tab in the
 * session side panel that its owner plugin opens with `ctx.ui.open`; a pane hook without `id`
 * joins every pane. Host-owned transcript/status sites (`spinner`, `user-message`,
 * `assistant-message`, `tool-use`, `tool-result`, `tool-group`) wrap native conversation surfaces
 * with `hostDefault` fallback.
 */
export const DEFAULT_SITE_TABLE: readonly SiteSpec[] = Object.freeze([
  {
    slot: BACKDROP_SITE,
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'none',
    elements: BACKDROP_ELEMENTS,
    svgScene: true,
  },
  {
    slot: THEME_SITE,
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'none',
    elements: [],
    hostOnly: true,
  },
  {
    slot: ABOVE_PROMPT_SITE,
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'none',
    elements: ABOVE_PROMPT_ELEMENTS,
  },
  {
    slot: ABOVE_PROMPT_LIST_SITE,
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'none',
    elements: ABOVE_PROMPT_ELEMENTS,
  },
  {
    slot: 'pane',
    ownerKind: 'plugin',
    matcherFields: [{ name: 'id', required: false }],
    treeProfile: 'page',
    coreKind: 'none',
    drawnBy: UI_RENDER_EVENT,
  },
  { slot: FLOATING_SITE, matcherFields: [], treeProfile: 'card', coreKind: 'none' },
  { slot: FLOATING_LIST_SITE, matcherFields: [], treeProfile: 'card', coreKind: 'none' },
  {
    slot: SPINNER_SITE,
    ownerKind: 'host',
    matcherFields: [{ name: 'mode', required: false }],
    treeProfile: 'line',
    coreKind: 'hostDefault',
  },
  {
    slot: USER_MESSAGE_SITE,
    ownerKind: 'host',
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'hostDefault',
  },
  {
    slot: ASSISTANT_MESSAGE_SITE,
    ownerKind: 'host',
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'hostDefault',
  },
  {
    slot: TOOL_USE_SITE,
    ownerKind: 'host',
    matcherFields: TOOL_MATCHER_FIELDS,
    treeProfile: 'card',
    coreKind: 'hostDefault',
  },
  {
    slot: TOOL_RESULT_SITE,
    ownerKind: 'host',
    matcherFields: TOOL_MATCHER_FIELDS,
    treeProfile: 'card',
    coreKind: 'hostDefault',
  },
  {
    slot: TOOL_GROUP_SITE,
    ownerKind: 'host',
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'hostDefault',
  },
  {
    slot: BUNNY_MATTER_DETAIL_SITE,
    ownerKind: 'host',
    matcherFields: [{ name: 'spaceId', required: false }],
    treeProfile: 'card',
    coreKind: 'hostDefault',
  },
  {
    slot: BUNNY_ISLAND_SITE,
    ownerKind: 'host',
    matcherFields: [],
    treeProfile: 'card',
    coreKind: 'hostDefault',
    elements: BUNNY_ISLAND_ELEMENTS,
    disallowPortal: true,
  },
]);

/** The sites a plugin draws itself, as `SITE_ELEMENTS` names them. */
export type AuthorSite =
  | 'above-prompt'
  | 'above-prompt-list'
  | 'backdrop'
  | 'pane'
  | 'floating'
  | 'floating-list'
  | 'spinner'
  | 'user-message'
  | 'assistant-message'
  | 'tool-use'
  | 'tool-result'
  | 'tool-group'
  | 'bunny-matter-detail'
  | 'bunny-island';

/**
 * The elements each author-drawn site accepts, derived from `DEFAULT_SITE_TABLE` (a site without an
 * allow-list takes the whole catalog). Exposed to plugins as a capability query on `/ui`.
 */
export const SITE_ELEMENTS: Readonly<Record<AuthorSite, readonly ElementName[]>> = Object.freeze(
  Object.fromEntries(
    DEFAULT_SITE_TABLE.filter((site) => !isHostOnlySite(site)).map((site) => [
      site.slot,
      Object.freeze([...(site.elements ?? ELEMENT_NAMES)]),
    ]),
  ) as Record<AuthorSite, readonly ElementName[]>,
);

export interface SiteTable {
  readonly slots: readonly string[];
  get(slot: string): SiteSpec | undefined;
  has(slot: string): boolean;
}

/** `specs` is a test seam (@internal): production always reads `DEFAULT_SITE_TABLE`. */
export function createSiteTable(specs: readonly SiteSpec[] = DEFAULT_SITE_TABLE): SiteTable {
  const bySlot = new Map<string, SiteSpec>();
  for (const spec of specs) {
    if (bySlot.has(spec.slot)) throw new Error(`Duplicate site "${spec.slot}" in site table`);
    const names = spec.matcherFields.map((field) => field.name);
    if (new Set(names).size !== names.length) {
      throw new Error(`Site "${spec.slot}" declares a matcher field twice`);
    }
    if ((spec.ownerKind === 'plugin' || spec.drawnBy !== undefined) && spec.coreKind !== 'none') {
      throw new Error(`Site "${spec.slot}" owned by a plugin cannot have a host default core`);
    }
    if (spec.hostOnly) {
      if (spec.drawnBy !== undefined) {
        throw new Error(`Site "${spec.slot}" is host-only and cannot be drawn by ui.render`);
      }
      if (spec.ownerKind !== undefined && spec.ownerKind !== 'singleton') {
        throw new Error(`Site "${spec.slot}" is host-only and must be a singleton`);
      }
      if (spec.coreKind !== 'none') {
        throw new Error(`Site "${spec.slot}" is host-only and cannot have a host default core`);
      }
    }
    bySlot.set(spec.slot, Object.freeze({ ...spec }));
  }
  const slots = Object.freeze([...bySlot.keys()]);
  return Object.freeze({
    slots,
    get: (slot: string) => bySlot.get(slot),
    has: (slot: string) => bySlot.has(slot),
  });
}

const DEFAULT_TABLE = createSiteTable();

/** Every non-host-only site is drawn by `on('ui.render', { site, ... }, hook)`. */
export function isUiRenderSite(spec: SiteSpec): boolean {
  return !isHostOnlySite(spec);
}

/** A site the host answers itself (`SiteSpec.hostOnly`). */
export function isHostOnlySite(spec: SiteSpec): boolean {
  return spec.hostOnly === true;
}

export function siteMatchFieldsOf(
  slot: string,
  props: Readonly<Record<string, unknown>> | undefined,
  table: SiteTable = DEFAULT_TABLE,
): Readonly<Record<string, string>> {
  const spec = table.get(slot);
  if (!spec || !props) return {};
  const result: Record<string, string> = {};
  for (const field of spec.matcherFields) {
    const value = props[field.name];
    if (typeof value === 'string' && value.length > 0) {
      result[field.name] = value;
    }
  }
  return result;
}

function matcherMatches(
  matcher: Readonly<Record<string, string>> | undefined,
  fields: Readonly<Record<string, string | undefined>>,
): boolean {
  if (!matcher) return true;
  for (const [key, expected] of Object.entries(matcher)) {
    if (fields[key] !== expected) return false;
  }
  return true;
}

function compareMatcherSpecificity(
  site: SiteSpec,
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): number {
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return aKeys.length - bKeys.length;
  // Break equal-count ties by declaration order in `site.matcherFields` so runtime and renderer
  // select the exact same hook per plugin.
  for (const field of site.matcherFields) {
    const aHas = a !== undefined && Object.prototype.hasOwnProperty.call(a, field.name);
    const bHas = b !== undefined && Object.prototype.hasOwnProperty.call(b, field.name);
    if (aHas !== bHas) return aHas ? 1 : -1;
  }
  return 0;
}

export function pickBestSiteMatcher<
  T extends { readonly matcher?: Readonly<Record<string, string>> },
>(
  site: SiteSpec,
  candidates: readonly T[],
  fields: Readonly<Record<string, string | undefined>>,
): T | undefined {
  let best: T | undefined;
  for (const candidate of candidates) {
    if (!matcherMatches(candidate.matcher, fields)) continue;
    if (!best || compareMatcherSpecificity(site, candidate.matcher, best.matcher) > 0) {
      best = candidate;
    }
  }
  return best;
}

/** Whether a site accepts Islands from its author-drawn tree. */
export function isIslandCapableSite(site: SiteSpec | undefined): boolean {
  return (
    site !== undefined &&
    !isHostOnlySite(site) &&
    !isRowListSite(site.slot) &&
    (site.elements === undefined || site.elements.includes('Island'))
  );
}

/**
 * Instance key of a site drawn by `ui.render` as a tree: the owner plugin (URI-encoded, so it has
 * no `/`) and the plugin's own id, verbatim.
 */
export function ownedSiteKey(pluginId: string, id: string): string {
  return `${encodeURIComponent(pluginId)}/${id}`;
}

/** Inverse of `ownedSiteKey`; `undefined` when either part is empty or the owner is malformed. */
export function parseOwnedSiteKey(
  key: string,
): { readonly pluginId: string; readonly id: string } | undefined {
  const slash = key.indexOf('/');
  if (slash <= 0 || slash === key.length - 1) return undefined;
  try {
    return { pluginId: decodeURIComponent(key.slice(0, slash)), id: key.slice(slash + 1) };
  } catch {
    return undefined;
  }
}

/** Page-visible Host state. Resource identities and pending preferences never enter these values. */
export interface MiniAppHostUIState {
  readonly theme: 'light' | 'dark';
  readonly language: string;
}

export type MiniAppHostView = 'home' | 'conversation' | 'plugins' | 'schedule' | 'other';
export type MiniAppHostOverlay = { readonly type: 'settings' } | null;

export interface MiniAppHostNavigationState {
  /** Short-lived opaque value scoped to this page and its observation authorization. */
  readonly key: string;
  readonly view: MiniAppHostView;
  readonly overlay: MiniAppHostOverlay;
}

export type MiniAppHostOpenTarget =
  | { readonly id: 'home' }
  | { readonly id: 'plugins' }
  | { readonly id: 'schedule' }
  | { readonly id: 'settings'; readonly section?: 'appearance' | 'language' }
  | { readonly id: 'session'; readonly sessionId: string; readonly source: 'local' };

export type MiniAppHostOpenResult =
  | { readonly status: 'opened' }
  | { readonly status: 'cancelled'; readonly reason: 'user_cancelled' | 'superseded' };

export const MINIAPP_HOST_ERROR_CODES = Object.freeze([
  'invalid_request',
  'not_permitted',
  'permission_denied',
  'host_unavailable',
  'unsupported_source',
  'unsupported_target',
  'target_unavailable',
  'result_unknown',
] as const);

export type MiniAppHostErrorCode = (typeof MINIAPP_HOST_ERROR_CODES)[number];
/**
 * The failure `host.*` and `files.*` reject with, shaped like every other page failure:
 * `code` is the upper-case entry of `MINIAPP_PAGE_ERROR_CODES`, `message` keeps the lower-case
 * value so code that compared it still matches. Declared here rather than imported from
 * `miniapp-surface.ts`, which already imports this module; the two shapes are structurally the
 * same and `MiniAppPageError` is assignable to this one.
 */
export interface MiniAppHostError {
  readonly code: string;
  readonly message: string;
}
export interface MiniAppHostDisposable {
  dispose(): void;
}
export interface MiniAppHostSubscribeOptions {
  readonly onError?: (error: MiniAppHostError) => void;
}

export interface MiniAppHostAPI {
  /**
   * The host chat's unsent draft. `append` asks the user to confirm, then appends; sent messages
   * are never writable. Was `window.mcode.miniapp.message.append`.
   */
  readonly composer: {
    append(text: string): Promise<void>;
  };
  readonly ui: {
    getState(): Promise<MiniAppHostUIState>;
    subscribe(
      listener: (state: MiniAppHostUIState) => void,
      options?: MiniAppHostSubscribeOptions,
    ): MiniAppHostDisposable;
  };
  readonly navigation: {
    getState(): Promise<MiniAppHostNavigationState>;
    subscribe(
      listener: (state: MiniAppHostNavigationState) => void,
      options?: MiniAppHostSubscribeOptions,
    ): MiniAppHostDisposable;
    open(target: MiniAppHostOpenTarget): Promise<MiniAppHostOpenResult>;
  };
}

export type MiniAppHostFailure = { readonly success: false; readonly code: MiniAppHostErrorCode };
export type MiniAppHostUIResponse =
  | { readonly success: true; readonly state: MiniAppHostUIState }
  | MiniAppHostFailure;
export type MiniAppHostNavigationResponse =
  | { readonly success: true; readonly state: MiniAppHostNavigationState }
  | MiniAppHostFailure;
export type MiniAppHostOpenResponse =
  | { readonly success: true; readonly result: MiniAppHostOpenResult }
  | MiniAppHostFailure;

/** Host renderer -> Main only. `context` can contain routing identity and must never reach pages. */
export interface MiniAppHostPublishedState {
  readonly ui: MiniAppHostUIState;
  readonly navigation: {
    readonly context: string;
    readonly view: MiniAppHostView;
    readonly overlay: MiniAppHostOverlay;
  } | null;
}

/** Main -> fixed Host document only; no MiniApp caller identity is accepted from the page. */
export interface MiniAppHostOpenRequest {
  readonly requestId: string;
  readonly target: MiniAppHostOpenTarget;
}

/** Private Host renderer bridge, never exposed to a MiniApp page. */
export interface MiniAppHostRendererAPI {
  handshake(): Promise<{ readonly success: true; readonly epoch: string } | MiniAppHostFailure>;
  publish(epoch: string, state: MiniAppHostPublishedState): void;
  onOpenRequest(
    handler: (request: MiniAppHostOpenRequest) => Promise<MiniAppHostOpenResponse>,
  ): () => void;
  onCancelOpen(handler: (requestId: string) => void): () => void;
}

/** Manifest `hostAccess` entries. UI preferences and user-activated opens need no observation grant. */
export const MINIAPP_HOST_ACCESS_ITEMS = ['navigation.read'] as const;
export type MiniAppHostAccess = (typeof MINIAPP_HOST_ACCESS_ITEMS)[number];
export function isMiniAppHostAccess(value: unknown): value is MiniAppHostAccess {
  return MINIAPP_HOST_ACCESS_ITEMS.some((item) => item === value);
}

export function isMiniAppHostErrorCode(value: unknown): value is MiniAppHostErrorCode {
  return (MINIAPP_HOST_ERROR_CODES as readonly unknown[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const VIEWS: readonly unknown[] = ['home', 'conversation', 'plugins', 'schedule', 'other'];
function parseView(value: unknown): MiniAppHostView | null {
  return VIEWS.includes(value) ? (value as MiniAppHostView) : null;
}

function readOverlay(value: unknown): MiniAppHostOverlay | undefined {
  if (value === null) return null;
  return isRecord(value) && value.type === 'settings' ? { type: 'settings' } : undefined;
}

/** Rebuilds the public allowlist so extra Host or page metadata cannot cross the boundary. */
export function parseMiniAppHostUIState(value: unknown): MiniAppHostUIState | null {
  if (!isRecord(value)) return null;
  const { theme, language } = value;
  return (theme === 'light' || theme === 'dark') &&
    typeof language === 'string' &&
    language.length > 0 &&
    language.length <= 64 &&
    /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u.test(language)
    ? { theme, language }
    : null;
}

export function parseMiniAppHostNavigationState(value: unknown): MiniAppHostNavigationState | null {
  if (!isRecord(value)) return null;
  const { key } = value;
  const view = parseView(value.view);
  const overlay = readOverlay(value.overlay);
  return typeof key === 'string' &&
    key.length > 0 &&
    key.length <= 256 &&
    view &&
    overlay !== undefined
    ? { key, view, overlay }
    : null;
}

export function parseMiniAppHostPublishedState(value: unknown): MiniAppHostPublishedState | null {
  if (!isRecord(value)) return null;
  const ui = parseMiniAppHostUIState(value.ui);
  if (ui && value.navigation === null) return { ui, navigation: null };
  if (!isRecord(value.navigation)) return null;
  const { context } = value.navigation;
  const view = parseView(value.navigation.view);
  const overlay = readOverlay(value.navigation.overlay);
  return ui &&
    typeof context === 'string' &&
    context.length > 0 &&
    context.length <= 8192 &&
    view &&
    overlay !== undefined
    ? { ui, navigation: { context, view, overlay } }
    : null;
}

export type MiniAppHostOpenTargetRead =
  | { readonly success: true; readonly target: MiniAppHostOpenTarget }
  | MiniAppHostFailure;

/** Reject paths, URLs and cross-Runtime fallbacks; keep source errors separate from malformed input. */
export function readMiniAppHostOpenTarget(value: unknown): MiniAppHostOpenTargetRead {
  if (!isRecord(value) || typeof value.id !== 'string')
    return { success: false, code: 'invalid_request' };
  const exact = (keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
  if (value.id === 'home' || value.id === 'plugins' || value.id === 'schedule') {
    return exact(['id'])
      ? { success: true, target: { id: value.id } }
      : { success: false, code: 'invalid_request' };
  }
  if (value.id === 'settings') {
    if (!exact(['id', 'section'])) return { success: false, code: 'invalid_request' };
    if (value.section === undefined) return { success: true, target: { id: 'settings' } };
    return value.section === 'appearance' || value.section === 'language'
      ? { success: true, target: { id: 'settings', section: value.section } }
      : { success: false, code: 'unsupported_target' };
  }
  if (value.id === 'session') {
    if (
      !exact(['id', 'sessionId', 'source']) ||
      typeof value.sessionId !== 'string' ||
      !value.sessionId.trim() ||
      value.sessionId.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(value.sessionId)
    ) {
      return { success: false, code: 'invalid_request' };
    }
    if (typeof value.source !== 'string') return { success: false, code: 'invalid_request' };
    if (value.source !== 'local') return { success: false, code: 'unsupported_source' };
    return {
      success: true,
      target: { id: 'session', sessionId: value.sessionId, source: 'local' },
    };
  }
  return { success: false, code: 'unsupported_target' };
}

export function parseMiniAppHostOpenTarget(value: unknown): MiniAppHostOpenTarget | null {
  const read = readMiniAppHostOpenTarget(value);
  return read.success ? read.target : null;
}

export function parseMiniAppHostOpenResult(value: unknown): MiniAppHostOpenResult | null {
  if (!isRecord(value)) return null;
  if (value.status === 'opened') return { status: 'opened' };
  return value.status === 'cancelled' &&
    (value.reason === 'user_cancelled' || value.reason === 'superseded')
    ? { status: 'cancelled', reason: value.reason }
    : null;
}

function parseFailure(value: Record<string, unknown>): MiniAppHostFailure | null {
  return value.success === false && isMiniAppHostErrorCode(value.code)
    ? { success: false, code: value.code }
    : null;
}
export function parseMiniAppHostUIResponse(value: unknown): MiniAppHostUIResponse | null {
  if (!isRecord(value)) return null;
  const state = value.success === true ? parseMiniAppHostUIState(value.state) : null;
  return state ? { success: true, state } : parseFailure(value);
}
export function parseMiniAppHostNavigationResponse(
  value: unknown,
): MiniAppHostNavigationResponse | null {
  if (!isRecord(value)) return null;
  const state = value.success === true ? parseMiniAppHostNavigationState(value.state) : null;
  return state ? { success: true, state } : parseFailure(value);
}
export function parseMiniAppHostOpenResponse(value: unknown): MiniAppHostOpenResponse | null {
  if (!isRecord(value)) return null;
  const result = value.success === true ? parseMiniAppHostOpenResult(value.result) : null;
  return result ? { success: true, result } : parseFailure(value);
}

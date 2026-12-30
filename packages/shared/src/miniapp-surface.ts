import {
  isMiniAppHostAccess,
  type MiniAppHostAccess,
  type MiniAppHostDisposable,
  type MiniAppHostSubscribeOptions,
} from './miniapp-host.js';
import type {
  MiniAppAutostartOpenInput,
  MiniAppAutostartOpenResponse,
} from './miniapp-autostart.js';
import type { MiniAppPermissionList } from './miniapp-permissions.js';
import type {
  AskQuestionnaireMode,
  AskQuestionnaireReplyAnswer,
  AskQuestionnaireRequest,
} from './questionnaire.js';

export * from './miniapp-host.js';

/** The side-panel owner id of the Home page; Mini App tabs hosted there carry it as `sessionId`. */
export const HOME_PANEL_OWNER = 'home' as const;

/** Renderer-safe Mini App metadata. Runtime launch coordinates never cross this contract. */
export type MiniAppRuntimeStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';

/** A captured page image; never executable content or an app-provided URL. */
export interface MiniAppPageSnapshot {
  dataUrl: string;
  capturedAt: number;
}

export interface MiniAppPageSnapshotEvent {
  accountId: string;
  pluginId: string;
  snapshot: MiniAppPageSnapshot;
}

export type MiniAppPreviewCacheRequest = { accountId: string } & (
  | { action: 'read' }
  | { action: 'save'; pluginId: string; snapshot: MiniAppPageSnapshot }
  | { action: 'remove'; pluginId: string }
);

export function isMiniAppPageSnapshot(value: unknown): value is MiniAppPageSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<MiniAppPageSnapshot>;
  return (
    typeof snapshot.dataUrl === 'string' &&
    snapshot.dataUrl.length <= 500_000 &&
    /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(snapshot.dataUrl) &&
    typeof snapshot.capturedAt === 'number' &&
    Number.isFinite(snapshot.capturedAt) &&
    snapshot.capturedAt >= 0
  );
}

export interface MiniAppPreviewTarget {
  sessionId: string;
  pluginId: string;
  tabId: number;
}

/** A user closed the pop-out itself. The flags describe the session after removing its tab. */
export interface MiniAppWindowClosedEvent extends MiniAppPreviewTarget {
  closed: true;
  sessionClosed: boolean;
  hasOpenMiniApp: boolean;
}

export type MiniAppPresentationEvent =
  | MiniAppWindowClosedEvent
  | (MiniAppPreviewTarget & {
      closed?: false;
      detached: boolean;
      presentationRevision: number;
    });

export interface MiniAppDesktopWidget {
  readonly kind: 'display' | 'interactive';
  readonly size: 'small' | 'medium';
}

export interface MiniAppSurfaceSummary {
  readonly widget?: MiniAppDesktopWidget;
  readonly pluginId: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly iconUrl?: string;
  readonly runtime: {
    readonly kind: 'process';
    readonly status: MiniAppRuntimeStatus;
    readonly errorCode?: string;
  };
  /** Present while a newer marketplace package waits for the user to restart this Mini App. */
  readonly update?: {
    readonly state: 'available' | 'applying';
    readonly currentVersion?: string;
    readonly version?: string;
  };
  /** Host memory-management view of a running Mini App; absent when it is not running. */
  readonly memory?: MiniAppSurfaceMemory;
  /** Manifest `fileHandlers`; absent when the Mini App declares none. */
  readonly fileHandlers?: readonly MiniAppFileHandler[];
}

/**
 * Why the Host will not put a running Mini App to sleep on its own right now. `visible`: a page
 * is on screen; `in_use`: the current turn depends on it (an @ reference, or the main Agent called
 * its managed MCP tool); `transition`: it is starting, publishing, restarting or stopping, or
 * started less than a minute ago; `active`: the Host is serving a request from its backend, or
 * served one less than 10 minutes ago (still slept last under critical memory pressure).
 */
export const MINIAPP_MEMORY_PROTECTIONS = Object.freeze([
  'visible',
  'in_use',
  'transition',
  'active',
] as const);

export type MiniAppMemoryProtection = (typeof MINIAPP_MEMORY_PROTECTIONS)[number];

export function isMiniAppMemoryProtection(value: unknown): value is MiniAppMemoryProtection {
  return (MINIAPP_MEMORY_PROTECTIONS as readonly unknown[]).includes(value);
}

export interface MiniAppSurfaceMemory {
  /** Unix ms of the user's last attention (page shown or hidden, open, @ mention, Agent tool). */
  readonly lastAttendedAtMs?: number;
  readonly protection?: MiniAppMemoryProtection;
}

/** One manifest `fileHandlers` entry, renderer-safe. */
export interface MiniAppFileHandler {
  readonly id: string;
  /** Host-relative page path opened for a matching file; same rules as `surface.path`. */
  readonly path: string;
  /** Lower-case, dot-prefixed, unique across the manifest. */
  readonly extensions: readonly string[];
}

export const MINIAPP_FILE_HANDLER_ID = /^[a-z0-9-]{1,32}$/u;
export const MINIAPP_FILE_EXTENSION = /^\.[a-z0-9]{1,16}$/u;
export const MINIAPP_FILE_HANDLERS_MAX = 256;
export const MINIAPP_FILE_HANDLER_EXTENSIONS_MAX = 256;
/** Extensions summed over every handler of one manifest. */
export const MINIAPP_FILE_HANDLER_TOTAL_EXTENSIONS_MAX = 512;
export const MINIAPP_FILE_OPEN_MAX_PATHS = 64;
export const MINIAPP_FILE_HANDLER_PATH_MAX_LENGTH = 4096;

/**
 * A normalized `fileHandlers[].path`: host-relative (`/`, not `//`, no `://`), no backslash,
 * query or fragment, canonical (no `.` / `..` / empty segment except a trailing `/`), at most
 * `MINIAPP_FILE_HANDLER_PATH_MAX_LENGTH` characters and free of control characters. The manifest
 * reader and the Main broker both apply it, so a handler one accepts the other cannot refuse.
 */
export function isMiniAppFileHandlerPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > MINIAPP_FILE_HANDLER_PATH_MAX_LENGTH ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('://') ||
    /[\\?#\u0000-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  const segments = value.slice(1).split('/');
  return segments.every(
    (segment, index) =>
      segment !== '.' && segment !== '..' && (segment !== '' || index === segments.length - 1),
  );
}

type FileHandlersValidation =
  | { readonly ok: true; readonly value: MiniAppFileHandler[] }
  | {
      readonly ok: false;
      /** `path`: a `fileHandlers[].path` failed `isMiniAppFileHandlerPath`; `handlers`: anything else. */
      readonly kind: 'path' | 'handlers';
      readonly reason: string;
      /** Offending location, e.g. `fileHandlers[2].extensions[5]`; absent for the array itself. */
      readonly path?: string;
    };

const MINIAPP_FILE_HANDLER_FIELDS = new Set(['id', 'path', 'extensions']);

/**
 * The full `fileHandlers` rule set, shared by the manifest reader and the Electron broker (which
 * re-validates instead of trusting the Utility side). `path` must already be normalized: the
 * reader applies its `surface.path` normalization first. Returns a copy holding only the
 * declared fields.
 */
export function validateMiniAppFileHandlers(value: unknown): FileHandlersValidation {
  const fail = (
    reason: string,
    path?: string,
    kind: 'path' | 'handlers' = 'handlers',
  ): FileHandlersValidation => ({
    ok: false,
    kind,
    reason,
    ...(path === undefined ? {} : { path }),
  });
  if (!Array.isArray(value) || value.length === 0) {
    return fail('fileHandlers must be a non-empty array');
  }
  if (value.length > MINIAPP_FILE_HANDLERS_MAX) {
    return fail(`fileHandlers supports at most ${MINIAPP_FILE_HANDLERS_MAX} handlers`);
  }
  const ids = new Set<string>();
  const extensions = new Set<string>();
  const handlers: MiniAppFileHandler[] = [];
  for (const [index, item] of value.entries()) {
    const label = `fileHandlers[${index}]`;
    if (
      !isPlainRecord(item) ||
      Object.keys(item).some((key) => !MINIAPP_FILE_HANDLER_FIELDS.has(key))
    ) {
      return fail(`${label} must contain only id, path and extensions`, label);
    }
    if (typeof item.id !== 'string' || !MINIAPP_FILE_HANDLER_ID.test(item.id) || ids.has(item.id)) {
      return fail(`${label}.id must match [a-z0-9-]{1,32} and be unique`, `${label}.id`);
    }
    ids.add(item.id);
    if (!isMiniAppFileHandlerPath(item.path)) {
      return fail(
        `${label}.path must be a canonical host-relative route of at most ${MINIAPP_FILE_HANDLER_PATH_MAX_LENGTH} characters without an origin, query, fragment, backslash or control characters`,
        `${label}.path`,
        'path',
      );
    }
    if (
      !Array.isArray(item.extensions) ||
      item.extensions.length === 0 ||
      item.extensions.length > MINIAPP_FILE_HANDLER_EXTENSIONS_MAX
    ) {
      return fail(
        `${label}.extensions must be a non-empty array of at most ${MINIAPP_FILE_HANDLER_EXTENSIONS_MAX} extensions`,
        `${label}.extensions`,
      );
    }
    for (const [extensionIndex, extension] of item.extensions.entries()) {
      const extensionLabel = `${label}.extensions[${extensionIndex}]`;
      if (typeof extension !== 'string' || !MINIAPP_FILE_EXTENSION.test(extension)) {
        return fail(`${extensionLabel} must look like ".stl"`, extensionLabel);
      }
      if (extensions.has(extension)) {
        return fail(`${extensionLabel} repeats ${extension}`, extensionLabel);
      }
      if (extensions.size === MINIAPP_FILE_HANDLER_TOTAL_EXTENSIONS_MAX) {
        return fail(
          `fileHandlers supports at most ${MINIAPP_FILE_HANDLER_TOTAL_EXTENSIONS_MAX} extensions in total`,
          extensionLabel,
        );
      }
      extensions.add(extension);
    }
    handlers.push({ id: item.id, path: item.path, extensions: [...(item.extensions as string[])] });
  }
  return { ok: true, value: handlers };
}

/** Renderer → Main: which handler, which absolute paths. Main derives everything else. */
export interface MiniAppFileOpenInput {
  readonly handlerId: string;
  readonly paths: readonly string[];
}

/** Main → page: one open request, possibly several files. */
export interface MiniAppOpenedFile {
  readonly path: string;
  readonly name: string;
  readonly extension: string;
}
export interface MiniAppFileOpen {
  readonly handlerId: string;
  readonly files: readonly MiniAppOpenedFile[];
}

export interface MiniAppFilesAPI {
  subscribe(
    listener: (open: MiniAppFileOpen) => void,
    options?: MiniAppHostSubscribeOptions,
  ): MiniAppHostDisposable;
}

/** Last dotted segment, lower-cased, of a file name or path on either platform. */
export function miniAppFileExtension(fileName: string): string | null {
  const base = fileName.split(/[\\/]/u).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const extension = base.slice(dot).toLowerCase();
  return MINIAPP_FILE_EXTENSION.test(extension) ? extension : null;
}

const WINDOWS_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/u;
function isAbsoluteFilePath(value: string): boolean {
  return value.startsWith('/') || WINDOWS_ABSOLUTE.test(value);
}

/** A path a file open may carry: POSIX, drive or UNC absolute, as Main checks it. */
export function isMiniAppFileOpenPath(value: string): boolean {
  return (
    value.length > 0 &&
    isAbsoluteFilePath(value) &&
    !value.split(/[\\/]/u).some((segment) => segment === '.' || segment === '..')
  );
}

export function readMiniAppFileOpenInput(value: unknown): MiniAppFileOpenInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'handlerId' && key !== 'paths')) return null;
  const { handlerId, paths } = record;
  if (typeof handlerId !== 'string' || !MINIAPP_FILE_HANDLER_ID.test(handlerId)) return null;
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > MINIAPP_FILE_OPEN_MAX_PATHS ||
    !paths.every((item) => typeof item === 'string' && isMiniAppFileOpenPath(item))
  )
    return null;
  return { handlerId, paths: [...(paths as string[])] };
}

export function isMiniAppFileOpen(value: unknown): value is MiniAppFileOpen {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'handlerId' && key !== 'files')) return false;
  if (typeof record.handlerId !== 'string' || !MINIAPP_FILE_HANDLER_ID.test(record.handlerId))
    return false;
  const files = record.files;
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.every((file) => {
    if (!file || typeof file !== 'object' || Array.isArray(file)) return false;
    const entry = file as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !['path', 'name', 'extension'].includes(key)))
      return false;
    return (
      typeof entry.path === 'string' &&
      typeof entry.name === 'string' &&
      typeof entry.extension === 'string' &&
      MINIAPP_FILE_EXTENSION.test(entry.extension)
    );
  });
}

/** How many distinct Mini App backends may run at once on this device, and how many do. */
export interface MiniAppCapacity {
  readonly limit: number;
  readonly occupied: number;
}

/**
 * Why the Host put a Mini App (or one of its pages) to sleep. `count-cap`: the user opened
 * another Mini App beyond the device limit; `pressure-*`: system memory pressure.
 */
export const MINIAPP_SLEEP_REASONS = Object.freeze([
  'count-cap',
  'pressure-moderate',
  'pressure-critical',
] as const);

export type MiniAppSleepReason = (typeof MINIAPP_SLEEP_REASONS)[number];

export function isMiniAppSleepReason(value: unknown): value is MiniAppSleepReason {
  return (MINIAPP_SLEEP_REASONS as readonly unknown[]).includes(value);
}

/** Main-to-Host-renderer notice sent after the Host put Mini App pages to sleep. */
export interface MiniAppSleptEvent {
  readonly pluginId: string;
  readonly displayName?: string;
  readonly reason: MiniAppSleepReason;
  /**
   * `page`: one page slept and the backend keeps running. `app`: a whole-plugin sleep; with
   * `notify: false` it is sent when the pages slept, before the backend stop (which may still
   * fail); a `notify: true` one follows only a stop that succeeded.
   */
  readonly unit: 'page' | 'app';
  /** True only when the user should be told: a count-cap sleep whose backend stopped. */
  readonly notify: boolean;
}

export interface MiniAppSurfaceTabSummary {
  readonly guestGeneration?: number;
  readonly tabId: number;
  readonly title: string;
  readonly surfaceKind: 'miniapp';
  readonly miniApp: MiniAppSurfaceSummary;
  /** True while the page is shown in its own window instead of the File Panel. */
  readonly detached: boolean;
  /**
   * Monotonic, bumped once per completed detach and once per completed attach.
   * A fast detach->attach round trip can complete between two state polls,
   * leaving `detached` unchanged on both reads; the renderer keys its
   * presentation on this counter too so it still forces a fresh `show()`.
   */
  readonly presentationRevision: number;
  /**
   * The Host destroyed this tab's page to free memory and kept the tab; selecting it reopens the
   * page (and starts the backend when it was stopped).
   */
  readonly sleeping?: true;
}

export type MiniAppSurfaceErrorCode =
  | 'invalid_request'
  | 'runtime_unavailable'
  | 'not_found'
  | 'busy'
  | 'refresh_failed'
  | 'close_failed'
  | 'stop_failed'
  | 'start_failed'
  | 'detach_failed'
  | 'attach_failed'
  | 'no_update'
  | 'update_failed'
  | 'permission_unknown'
  | 'permission_failed';

/** Bounded, renderer-safe explanation for a retryable Mini App busy failure. */
export type MiniAppSurfaceBusyReason = 'capacity_busy' | 'operation_busy';

export type MiniAppListResponse =
  | {
      readonly success: true;
      readonly miniApps: readonly MiniAppSurfaceSummary[];
      readonly capacity?: MiniAppCapacity;
      /** Installed Mini Apps with the start-with-app switch on, in switch-on order. */
      readonly autostartPluginIds?: readonly string[];
    }
  | { readonly success: false; readonly code: MiniAppSurfaceErrorCode };

export type MiniAppOpenResponse =
  | { readonly success: true; readonly tab: MiniAppSurfaceTabSummary }
  | {
      readonly success: false;
      readonly code: 'busy';
      readonly busyReason?: MiniAppSurfaceBusyReason;
    }
  | {
      readonly success: false;
      readonly code: Exclude<MiniAppSurfaceErrorCode, 'busy'>;
      readonly busyReason?: never;
    };

export type MiniAppStartResponse =
  | { readonly success: true; readonly miniApp: MiniAppSurfaceSummary }
  | Extract<MiniAppOpenResponse, { success: false }>;

export type MiniAppOpenMode = 'window' | 'panel';

export interface MiniAppPageOpenInput {
  /** Explicit user-selected placement; omitted preserves existing callers. */
  readonly windowMode?: 'window' | 'inline';
  readonly sessionId: string;
  readonly pluginId: string;
  readonly openPage?: true;
  /**
   * The sleeping tab this open restores. When that tab was closed before the backend came up,
   * Main creates no page and answers `not_found`; the backend start itself stands.
   */
  readonly restoreTabId?: number;
  /**
   * When this App's tab in the session is asleep, only make sure the backend runs: Main
   * rebuilds no page and leaves the selection alone, and the returned tab summary carries
   * `sleeping: true`. Without a sleeping tab this is an ordinary open.
   */
  readonly keepSleepingTab?: true;
  /**
   * `false`: open or reuse the page (and deliver `fileOpen`) without presenting it: the session's
   * selected tab stays put and no pop-out window is revealed. The caller presents the tab later
   * through `present`, only while its request is still the user's latest navigation.
   */
  readonly present?: false;
  /** Open this App for files: Main validates the handler against the summary and delivers to the page. */
  readonly fileOpen?: MiniAppFileOpenInput;
}

/** Presents a Mini App tab of the session the way an open does: selects it, reveals its pop-out. */
export interface MiniAppPresentInput {
  readonly sessionId: string;
  readonly tabId: number;
  /** For a surface switch, acknowledge only once the target page is shown. */
  readonly waitForVisible?: true;
  /**
   * Autostart: a hidden pop-out window is shown minimized without taking focus; a visible or
   * minimized one is left as it is. Never combined with `waitForVisible`.
   */
  readonly minimized?: true;
}

export interface MiniAppBackgroundOpenInput {
  readonly pluginId: string;
  readonly openPage: false;
}

/** Keeps existing page-open callers precise while sharing one renderer bridge. */
export interface MiniAppOpenApi {
  (params: MiniAppAutostartOpenInput): Promise<MiniAppAutostartOpenResponse>;
  (params: MiniAppPageOpenInput): Promise<MiniAppOpenResponse>;
  (params: MiniAppBackgroundOpenInput): Promise<MiniAppStartResponse>;
}

export type MiniAppControlResponse =
  | { readonly success: true }
  | {
      readonly success: false;
      readonly code: 'busy';
      readonly busyReason?: MiniAppSurfaceBusyReason;
    }
  | {
      readonly success: false;
      readonly code: Exclude<MiniAppSurfaceErrorCode, 'busy'>;
      readonly busyReason?: never;
    };

/** Native Mini App placement; private runtime URLs remain in Main. Null bounds hide the view. */
export interface MiniAppWidgetPlacement {
  readonly compact: boolean;
  readonly sessionId: string;
  readonly pluginId: string;
  readonly tabId: number;
  readonly bounds: { x: number; y: number; width: number; height: number } | null;
}
/** Page cleanup acknowledgement; the Host continues stopping the runtime in the background. */
export type MiniAppCloseResponse =
  | { readonly success: true; readonly closedTabIds: readonly number[] }
  | { readonly success: false; readonly code: MiniAppSurfaceErrorCode };

/**
 * Request header that carries the Host-issued loopback credential to a Mini App's own
 * port. Only the name is shared; the value stays in Electron main and local-runtime.
 */
export const MINIAPP_LOOPBACK_TOKEN_HEADER = 'x-mavis-miniapp-token';

/** Bounds one untrusted page request; input behavior remains owned by the chat input. */
export const MINIAPP_COMPOSER_MAX_TEXT_LENGTH = 100_000;

const MINIAPP_COMPOSER_FAILURE_CODES = [
  'user_cancelled',
  'invalid_request',
  'text_too_large',
  'not_allowed',
  'target_unavailable',
  'result_unknown',
] as const;

/** Success acknowledges a draft append, never an Agent submission or a durable disk commit. */
export type MiniAppComposerAppendResult =
  | { readonly success: true }
  | {
      readonly success: false;
      readonly code: (typeof MINIAPP_COMPOSER_FAILURE_CODES)[number];
    };

/** Both IPC boundaries use the same allowlist and discard all non-contract fields. */
export function parseMiniAppComposerAppendResult(
  value: unknown,
): MiniAppComposerAppendResult | null {
  if (!value || typeof value !== 'object') return null;
  const result = value as Record<string, unknown>;
  if (result.success === true) return { success: true };
  const code = MINIAPP_COMPOSER_FAILURE_CODES.find((candidate) => candidate === result.code);
  return result.success === false && code ? { success: false, code } : null;
}

/** Main-to-Host-renderer only. None of these identity fields are supplied by the MiniApp. */
export interface MiniAppComposerRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly pluginId: string;
  readonly pluginName: string;
  readonly text: string;
}

/** Host-to-Main result for one requested append. */
export interface MiniAppComposerReply {
  readonly requestId: string;
  readonly result: MiniAppComposerAppendResult;
}

/** Host-renderer-only confirmation channel; never exposed to an embedded page. */
export interface MiniAppComposerHostAPI {
  onAppendRequest(
    handler: (request: MiniAppComposerRequest) => Promise<MiniAppComposerAppendResult>,
  ): () => void;
}

/** One tool in a Host tool-permission prompt; `owner` is the MCP server or Connector provider. */
export interface MiniAppToolPermissionItem {
  readonly name: string;
  readonly kind: 'mcp' | 'connector';
  readonly owner: string;
  readonly tool: string;
  /** Bounded JSON of the call arguments; only for a `call` prompt. */
  readonly argumentsPreview?: string;
}

/**
 * Main-to-Host-renderer only. `call`: one tool, allow once / always allow / deny. `request`:
 * up to `MINIAPP_TOOL_REQUEST_MAX_NAMES` tools the user ticks for "always allow".
 */
export interface MiniAppToolPermissionRequest {
  readonly requestId: string;
  readonly mode: 'call' | 'request';
  readonly pluginId: string;
  readonly pluginName: string;
  readonly tools: readonly MiniAppToolPermissionItem[];
}

export type MiniAppToolPermissionDecision = {
  readonly decision: 'allowOnce' | 'allowAlways' | 'deny';
  /** `request` + `allowAlways`: the ticked tool names. */
  readonly names?: readonly string[];
};

/** `null`: the Host could not show the prompt. */
export interface MiniAppToolPermissionReply {
  readonly requestId: string;
  readonly result: MiniAppToolPermissionDecision | null;
}

/** `request()` asks for at most this many tools at once. */
export const MINIAPP_TOOL_REQUEST_MAX_NAMES = 10;

const MINIAPP_TOOL_PERMISSION_DECISIONS = ['allowOnce', 'allowAlways', 'deny'] as const;

/** Both IPC boundaries keep only the contract fields; anything else is no answer. */
export function readMiniAppToolPermissionDecision(
  value: unknown,
): MiniAppToolPermissionDecision | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  const decision = MINIAPP_TOOL_PERMISSION_DECISIONS.find((item) => item === input.decision);
  if (!decision) return null;
  if (input.names === undefined) return { decision };
  if (
    !Array.isArray(input.names) ||
    input.names.length > MINIAPP_TOOL_REQUEST_MAX_NAMES ||
    !input.names.every((name) => typeof name === 'string')
  ) {
    return null;
  }
  return { decision, names: [...(input.names as string[])] };
}

/** Host-renderer-only prompt channel; never exposed to an embedded page. */
export interface MiniAppToolPermissionHostAPI {
  onRequest(
    handler: (
      request: MiniAppToolPermissionRequest,
    ) => Promise<MiniAppToolPermissionDecision | null>,
  ): () => void;
  /** Main withdrew a request (the call was cancelled or timed out). */
  onCancel(handler: (requestId: string) => void): () => void;
}

/** The page's `window.mcode.miniapp.tool.request(names)` result. */
export type MiniAppToolRequestResponse =
  | {
      readonly success: true;
      readonly permissions: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>;
    }
  | {
      readonly success: false;
      readonly code:
        | 'invalid_request'
        | 'not_permitted'
        | 'permission_denied'
        | 'approval_required'
        | 'runtime_unavailable'
        | 'result_unknown';
      /** With `approval_required`: the state without the prompt. */
      readonly permissions?: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>;
    };

/** Bounds one untrusted page Agent request before it crosses into Main. */
export const MINIAPP_AGENT_MAX_TEXT_LENGTH = 100_000;

/**
 * The only PCM the Host transcribes: 16 kHz, mono, signed 16-bit little-endian samples. Named
 * with the Web Audio / WebCodecs words a page already uses, and required verbatim on every call
 * so a page that captured at another rate fails at the call instead of producing garbage text.
 */
export const MINIAPP_SPEECH_AUDIO_FORMAT = Object.freeze({
  sampleRate: 16_000,
  channelCount: 1,
  sampleFormat: 's16',
} as const);

export type MiniAppSpeechAudioFormat = typeof MINIAPP_SPEECH_AUDIO_FORMAT;

/** 500 s of that PCM; the Host's transcription limit. */
export const MINIAPP_SPEECH_MAX_AUDIO_BYTES = 16_000_000;

/** Page-visible `transcribe()` failures; the page reads them as the rejection's `message`. */
export const MINIAPP_SPEECH_FAILURE_CODES = [
  'invalid_request',
  'not_permitted',
  'permission_denied',
  'audio_too_large',
  'busy',
  'runtime_unavailable',
  'transcription_failed',
  'result_unknown',
] as const;

export type MiniAppSpeechFailureCode = (typeof MINIAPP_SPEECH_FAILURE_CODES)[number];

export function isMiniAppSpeechFailureCode(value: unknown): value is MiniAppSpeechFailureCode {
  return (MINIAPP_SPEECH_FAILURE_CODES as readonly unknown[]).includes(value);
}

export type MiniAppSpeechTranscribeResponse =
  | { readonly ok: true; readonly result: { readonly text: string } }
  | { readonly ok: false; readonly code: MiniAppSpeechFailureCode };

export function isMiniAppSpeechAudioFormat(value: unknown): value is MiniAppSpeechAudioFormat {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  const expected = Object.keys(MINIAPP_SPEECH_AUDIO_FORMAT) as (keyof MiniAppSpeechAudioFormat)[];
  return (
    keys.length === expected.length &&
    expected.every((key) => value[key] === MINIAPP_SPEECH_AUDIO_FORMAT[key])
  );
}

/**
 * Leading bytes of the audio containers a page might send by mistake (`MediaRecorder` output or
 * a WAV it encoded itself). Raw PCM is not inspected beyond this; the format is a contract.
 */
const MINIAPP_SPEECH_CONTAINER_MAGIC: readonly (readonly number[])[] = [
  [0x52, 0x49, 0x46, 0x46], // RIFF (WAV)
  [0x1a, 0x45, 0xdf, 0xa3], // EBML (WebM / Matroska)
  [0x4f, 0x67, 0x67, 0x53], // OggS
  [0x66, 0x4c, 0x61, 0x43], // fLaC
  [0x49, 0x44, 0x33], // ID3 (MP3)
];

export type MiniAppSpeechAudioRead =
  | { readonly ok: true; readonly audio: Uint8Array }
  | { readonly ok: false; readonly code: 'invalid_request' | 'audio_too_large' };

/** Shared memory cannot cross IPC; refusing it here gives the page `invalid_request` up front. */
function isSharedArrayBuffer(buffer: ArrayBufferLike): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer;
}

/**
 * Views the page's samples as bytes without copying. Both the preload and Main apply it: an
 * ArrayBuffer or any view over one, at least one whole sample, an even byte count, under the
 * size limit, and not the start of a known container.
 */
export function readMiniAppSpeechAudio(value: unknown): MiniAppSpeechAudioRead {
  let audio: Uint8Array;
  if (value instanceof ArrayBuffer) audio = new Uint8Array(value);
  else if (ArrayBuffer.isView(value) && !isSharedArrayBuffer(value.buffer)) {
    audio = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else return { ok: false, code: 'invalid_request' };
  if (audio.byteLength > MINIAPP_SPEECH_MAX_AUDIO_BYTES)
    return { ok: false, code: 'audio_too_large' };
  if (audio.byteLength === 0 || audio.byteLength % 2 !== 0) {
    return { ok: false, code: 'invalid_request' };
  }
  const container = MINIAPP_SPEECH_CONTAINER_MAGIC.some((magic) =>
    magic.every((byte, index) => audio[index] === byte),
  );
  return container ? { ok: false, code: 'invalid_request' } : { ok: true, audio };
}

export function parseMiniAppSpeechTranscribeResponse(
  value: unknown,
): MiniAppSpeechTranscribeResponse | null {
  if (!isPlainRecord(value)) return null;
  if (value.ok === true) {
    const text = isPlainRecord(value.result) ? value.result.text : undefined;
    return typeof text === 'string' ? { ok: true, result: { text } } : null;
  }
  return value.ok === false && isMiniAppSpeechFailureCode(value.code)
    ? { ok: false, code: value.code }
    : null;
}

/** Main -> page progress of one `transcribe()`; `requestId` is the one the preload generated. */
export interface MiniAppSpeechPartialMessage {
  readonly requestId: string;
  readonly text: string;
}

export function readMiniAppSpeechPartialMessage(
  value: unknown,
): MiniAppSpeechPartialMessage | null {
  if (!isPlainRecord(value)) return null;
  const { requestId, text } = value;
  return typeof requestId === 'string' && requestId && typeof text === 'string'
    ? { requestId, text }
    : null;
}

/**
 * Host features a page may probe with `capabilities.has`, named by their API path. Fixed per Host
 * version. Says nothing about this Mini App's manifest or authorization. Methods that are
 * deprecated aliases (`agent.agents`, `agent.observe`, `agent.session`, `agent.sessions`,
 * `message.append`) and the namespace-level names this surface owns (`tool`, `window`) stay
 * listed until the aliases are removed; new code probes the method path of the replacement.
 */
export const MINIAPP_PAGE_CAPABILITIES = Object.freeze([
  'agent.agents',
  'agent.answer',
  'agent.cancel',
  'agent.create',
  'agent.list',
  'agent.models',
  'agent.observe',
  'agent.open',
  'agent.reply',
  'agent.run',
  'agent.session',
  'agent.sessions',
  'files.subscribe',
  'host.composer.append',
  'host.navigation.getState',
  'host.navigation.open',
  'host.navigation.subscribe',
  'host.ui.getState',
  'host.ui.subscribe',
  'message.append',
  'session.cancel',
  'session.get',
  'session.list',
  'session.observe',
  'session.run',
  'speech.transcribe',
  'tool',
  'tool.request',
  'window',
  'window.focus',
  'window.getState',
  'window.onDidChangeState',
  'window.update',
] as const);

/**
 * What a Node module may probe, named the same way. `connector` and `tool` are this surface's
 * namespace-level names; `hostConnector` and its methods remain deprecated aliases.
 */
export const MINIAPP_NODE_CAPABILITIES = Object.freeze([
  'agent.agents',
  'agent.answer',
  'agent.create',
  'agent.list',
  'agent.models',
  'agent.observe',
  'agent.reply',
  'agent.run',
  'agent.session',
  'agent.sessions',
  'connector',
  'connector.call',
  'connector.list',
  'hostConnector',
  'hostConnector.call',
  'hostConnector.list',
  'session.get',
  'session.list',
  'session.observe',
  'session.run',
  'tool',
  'tool.call',
  'tool.list',
  'tool.request',
] as const);

export type MiniAppPageCapability = (typeof MINIAPP_PAGE_CAPABILITIES)[number];
export type MiniAppNodeCapability = (typeof MINIAPP_NODE_CAPABILITIES)[number];
export type MiniAppHostCapability = MiniAppPageCapability | MiniAppNodeCapability;

export type MiniAppSurface = 'page' | 'node';

/** Whether this Host offers `name` on `surface`; a name the other surface has answers false. */
export function hasMiniAppCapability(surface: MiniAppSurface, name: string): boolean {
  const list: readonly string[] =
    surface === 'page' ? MINIAPP_PAGE_CAPABILITIES : MINIAPP_NODE_CAPABILITIES;
  return list.includes(name);
}

/**
 * Whether any surface of this Host offers `name`. Only the deprecated `window.mcode.miniapp`
 * shell answers this way: the single table it was published with did not know which surface a
 * name belonged to, so a page could ask for a Node name and hear `true`. New code asks
 * `hasMiniAppCapability(surface, name)`.
 */
export function hasMiniAppCapabilityOnAnySurface(name: string): boolean {
  return hasMiniAppCapability('page', name) || hasMiniAppCapability('node', name);
}

/**
 * The page error codes, and the legacy string each keeps in `message`. A rejected page call is a
 * plain `{ code, message }`: a custom field on an `Error` does not survive the context bridge, and
 * a plain object does. `code` is the entry key; a failure this table does not list is upper-cased
 * by the preload, so `code` is never empty.
 */
export const MINIAPP_PAGE_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENTS: 'invalid_request',
  NOT_PERMITTED: 'not_permitted',
  PERMISSION_DENIED: 'permission_denied',
  APPROVAL_REQUIRED: 'approval_required',
  BUSY: 'busy',
  SESSION_NOT_FOUND: 'session_not_found',
  REQUEST_NOT_FOUND: 'request_not_found',
  RUNTIME_UNAVAILABLE: 'runtime_unavailable',
  RESULT_UNKNOWN: 'result_unknown',
  CANCELLED: 'cancelled',
  TEXT_TOO_LARGE: 'text_too_large',
  AUDIO_TOO_LARGE: 'audio_too_large',
  USER_CANCELLED: 'user_cancelled',
  TARGET_UNAVAILABLE: 'target_unavailable',
  NOT_ALLOWED: 'not_allowed',
  HOST_UNAVAILABLE: 'host_unavailable',
  UNSUPPORTED_SOURCE: 'unsupported_source',
  UNSUPPORTED_TARGET: 'unsupported_target',
  TRANSCRIPTION_FAILED: 'transcription_failed',
  INLINE_MODE: 'inline_mode',
} as const);

export type MiniAppPageErrorCode = keyof typeof MINIAPP_PAGE_ERROR_CODES;

/** What a page call rejects with: a plain value, so `code` survives the context bridge. */
export interface MiniAppPageError {
  /** The upper-case name from `MINIAPP_PAGE_ERROR_CODES`; a later failure is upper-cased. */
  readonly code: string;
  /** The legacy lower-case string; `error.message` keeps matching older code. */
  readonly message: string;
  /** A `busy` rejection names the reason the session could not take the call. */
  readonly reason?: string;
  /**
   * Present on every `agent.*` / `session.*` rejection, mirroring Node's
   * `MiniAppAgentError.retryable`: `true` means the same call may succeed if repeated. Absent on
   * every other namespace.
   */
  readonly retryable?: boolean;
}

const PAGE_CODE_BY_MESSAGE: ReadonlyMap<string, string> = new Map(
  Object.entries(MINIAPP_PAGE_ERROR_CODES).map(([code, message]) => [message, code]),
);

/**
 * The one place a page-bound failure is shaped. `message` is the legacy lower-case string, so
 * `try`/`catch` and `error.message` behave as before; `code` is the upper-case name from
 * `MINIAPP_PAGE_ERROR_CODES`, and a failure the Host adds later gets its string upper-cased, so
 * the field is never empty. A plain object survives `contextBridge` intact; an `Error` would lose
 * the extra field. `detail` carries what an `agent.*` / `session.*` failure adds: a `busy`
 * `reason`, and `retryable`.
 */
export function miniAppPageFailure(
  message: string,
  detail: { readonly reason?: string; readonly retryable?: boolean } = {},
): MiniAppPageError {
  const { reason, retryable } = detail;
  return {
    code: PAGE_CODE_BY_MESSAGE.get(message) ?? message.toUpperCase(),
    message,
    ...(reason !== undefined ? { reason } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  };
}

/** Whether a rejected page value has the `{ code, message }` shape `miniAppPageFailure` builds. */
export function isMiniAppPageFailure(value: unknown): value is MiniAppPageError {
  if (!value || typeof value !== 'object') return false;
  const failure = value as Record<string, unknown>;
  return typeof failure.code === 'string' && typeof failure.message === 'string';
}

/**
 * The MCode release that introduced the current Mini App API names (`permissions`,
 * `window.miniapp`, `session.*`, ...). The one value the skill cites as the `engines.mcode` bound
 * and the version its history tables lead with; `scripts/test/local-runtime-agent-assets.test.mjs`
 * fails when a reference document names a different one. Bump it here when the release moves.
 */
export const MINIAPP_API_VERSION = '3.1.20';

/**
 * Every retired Mini App API name, keyed by a stable id that warnings carry and
 * `miniapp-creator/references/api-versions.md` lists. One id per old name, shared by the page and
 * Node forms of it; the id never changes once published. The old name keeps working until a
 * later Host removes it; `since` is the release that retired it, written as a literal so a later
 * bump of `MINIAPP_API_VERSION` does not move a date that already shipped. When a Host removes
 * the name, its entry leaves this table and `api-history.md` records the removal.
 */
export const MINIAPP_DEPRECATIONS = Object.freeze({
  'MINIAPP-DEP-001': { old: 'agent.agents', replacement: 'agent.list', since: '3.1.20' },
  'MINIAPP-DEP-002': { old: 'agent.sessions', replacement: 'session.list', since: '3.1.20' },
  'MINIAPP-DEP-003': { old: 'agent.session', replacement: 'session.get', since: '3.1.20' },
  'MINIAPP-DEP-004': { old: 'agent.observe', replacement: 'session.observe', since: '3.1.20' },
  'MINIAPP-DEP-005': {
    old: 'message.append',
    replacement: 'host.composer.append',
    since: '3.1.20',
  },
  // The only retired name that is already absolute: it names a global, not a method.
  'MINIAPP-DEP-006': {
    old: 'window.mcode.miniapp',
    replacement: 'window.miniapp',
    since: '3.1.20',
    absolute: true,
  },
  'MINIAPP-DEP-007': { old: 'hostConnector', replacement: 'connector', since: '3.1.20' },
} as const);

export type MiniAppDeprecationId = keyof typeof MINIAPP_DEPRECATIONS;

/**
 * The one-line warning a deprecated name prints once on a surface. `prefix` is the surface's entry
 * point (`window.miniapp.` on a page, `context.` in a module); a name that is already absolute
 * ignores it.
 */
export function miniAppDeprecationWarning(id: MiniAppDeprecationId, prefix: string): string {
  const entry = MINIAPP_DEPRECATIONS[id];
  const absolute = 'absolute' in entry;
  const name = (value: string): string => (absolute ? value : `${prefix}${value}`);
  return `[${id}] ${name(entry.old)} is deprecated and will be removed in a later MCode version; use ${name(entry.replacement)} instead.`;
}

export function isMiniAppDeprecationId(value: unknown): value is MiniAppDeprecationId {
  return typeof value === 'string' && Object.hasOwn(MINIAPP_DEPRECATIONS, value);
}

/** `setPermission` answers with the stored list; the change already applies to new calls. */
export type MiniAppPermissionsResponse =
  | { readonly success: true; readonly permissions: MiniAppPermissionList }
  | { readonly success: false; readonly code: MiniAppSurfaceErrorCode };

export const MINIAPP_AGENT_FAILURE_CODES = [
  'invalid_request',
  'not_permitted',
  'permission_denied',
  'busy',
  'session_not_found',
  'runtime_unavailable',
  'cancelled',
  'result_unknown',
  'request_not_found',
  'approval_required',
] as const;

export type MiniAppAgentFailureCode = (typeof MINIAPP_AGENT_FAILURE_CODES)[number];

/**
 * Why a `run` / `answer` failed as `busy`: its session is already running, or the Mini App's
 * queue of waiting calls is full.
 */
export type MiniAppAgentBusyReason = 'session_busy' | 'queue_full';

export function isMiniAppAgentBusyReason(value: unknown): value is MiniAppAgentBusyReason {
  return value === 'session_busy' || value === 'queue_full';
}

/**
 * `reason` is set only with `busy`. `retryable` is the runtime `MiniAppAgentError.retryable` when
 * the failure carried one, else what Main decided for a failure it settled itself.
 */
export interface MiniAppAgentFailure {
  readonly ok: false;
  readonly code: MiniAppAgentFailureCode;
  readonly reason?: MiniAppAgentBusyReason;
  readonly retryable?: boolean;
}

/**
 * Whether a failure may succeed if repeated: the carried flag when there is one, else only a
 * `runtime_unavailable`, which changed nothing. The one default Main and the preload share, so a
 * page `agent.*` / `session.*` rejection always has `retryable`.
 */
export function isMiniAppAgentFailureRetryable(failure: {
  readonly code: string;
  readonly retryable?: unknown;
}): boolean {
  return typeof failure.retryable === 'boolean'
    ? failure.retryable
    : failure.code === 'runtime_unavailable';
}

/** Bounds a page-chosen request id; it is only a per-page correlation key. */
export const MINIAPP_AGENT_MAX_REQUEST_ID_LENGTH = 128;

/** What a Mini App sends and receives for a model; the composer's selection minus provider internals. */
export interface MiniAppAgentModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly thinking?: { readonly effort: string };
}

/** One enabled model of the runtime catalog. */
export interface MiniAppAgentModelOption {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName: string;
  readonly variants?: readonly string[];
  readonly thinking?: { readonly efforts: readonly string[]; readonly default?: string };
}

export interface MiniAppAgentModels {
  readonly models: readonly MiniAppAgentModelOption[];
  /** What a session without a host chat model is created with. */
  readonly default: MiniAppAgentModelSelection;
  /** The host chat's current model; absent for a tab without a host chat. */
  readonly host?: MiniAppAgentModelSelection;
}

export interface MiniAppAgentAgentOption {
  /** The agent's canonical name; what `agent` takes. */
  readonly name: string;
  readonly displayName: string;
  /** The default agent. */
  readonly primary: boolean;
}

export interface MiniAppAgentAgents {
  readonly agents: readonly MiniAppAgentAgentOption[];
}

/** Page payload. Plugin and run identity are resolved by Main from the sending tab. */
export interface MiniAppAgentRunRequest {
  readonly text: string;
  readonly sessionId?: string;
  /** Page-chosen id for `cancel(requestId)`; generated when absent. */
  readonly requestId?: string;
  /** Switches the session to this model before the turn. */
  readonly model?: MiniAppAgentModelSelection;
  /** Only with a new session (no `sessionId`): the agent it is created for. */
  readonly agent?: string;
  /** Only with `sessionId`: queue or steer instead of failing `busy` when it is running. */
  readonly whenBusy?: MiniAppAgentWhenBusy;
}

/**
 * The Desktop composer's follow-up behaviours while a turn runs: `queue` runs the text as the
 * next turn; `steer` hands it to the running turn.
 */
export type MiniAppAgentWhenBusy = 'queue' | 'steer';

export function isMiniAppAgentWhenBusy(value: unknown): value is MiniAppAgentWhenBusy {
  return value === 'queue' || value === 'steer';
}

/** Page payload for `create`: a session without a turn. */
export interface MiniAppAgentCreateRequest {
  readonly agent?: string;
}

export interface MiniAppAgentCreateResult {
  readonly sessionId: string;
}

/** Non-empty, bounded and free of control characters; checked on both sides of the IPC. */
export function isMiniAppAgentRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MINIAPP_AGENT_MAX_REQUEST_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

export type MiniAppAgentPermissionDecision = 'allowOnce' | 'deny';

/** Page payload for a pending permission; `requestId` is the Host permission request id. */
export interface MiniAppAgentReplyRequest {
  readonly sessionId: string;
  readonly requestId: string;
  readonly decision: MiniAppAgentPermissionDecision;
}

/**
 * Page payload answering a questionnaire: `questionId` is the questionnaire request id and
 * `requestId` is the page-chosen id for `cancel(requestId)`, as in `MiniAppAgentRunRequest`.
 */
export interface MiniAppAgentAnswerRequest {
  readonly sessionId: string;
  readonly questionId: string;
  readonly answers: readonly AskQuestionnaireReplyAnswer[];
  readonly requestId?: string;
  /** Switches the session to this model before the continuation turn. */
  readonly model?: MiniAppAgentModelSelection;
}

/** Bounds one untrusted questionnaire answer list before it crosses into Main. */
export const MINIAPP_AGENT_MAX_ANSWERS = 64;
export const MINIAPP_AGENT_MAX_ANSWER_TEXT_LENGTH = 4_096;

export function isMiniAppAgentPermissionDecision(
  value: unknown,
): value is MiniAppAgentPermissionDecision {
  return value === 'allowOnce' || value === 'deny';
}

function isBoundedAnswerText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MINIAPP_AGENT_MAX_ANSWER_TEXT_LENGTH;
}

const ANSWER_KEYS: ReadonlySet<string> = new Set([
  'stepId',
  'selectedOptionIds',
  'selectedOther',
  'otherText',
  'skipped',
]);

function readMiniAppAgentAnswer(value: unknown): AskQuestionnaireReplyAnswer | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (!Object.keys(input).every((key) => ANSWER_KEYS.has(key))) return null;
  const { stepId, selectedOptionIds, selectedOther, otherText, skipped } = input;
  if (!isNonEmptyString(stepId) || !isBoundedAnswerText(stepId)) return null;
  if (
    !Array.isArray(selectedOptionIds) ||
    selectedOptionIds.length > MINIAPP_AGENT_MAX_ANSWERS ||
    !selectedOptionIds.every(isBoundedAnswerText)
  ) {
    return null;
  }
  if (typeof selectedOther !== 'boolean') return null;
  if (otherText !== undefined && !isBoundedAnswerText(otherText)) return null;
  if (skipped !== undefined && typeof skipped !== 'boolean') return null;
  return {
    stepId,
    selectedOptionIds: [...selectedOptionIds],
    selectedOther,
    ...(otherText !== undefined ? { otherText } : {}),
    ...(skipped !== undefined ? { skipped } : {}),
  };
}

/** Closed-key, bounded copy of questionnaire answers; null when any entry is malformed. */
export function readMiniAppAgentAnswers(value: unknown): AskQuestionnaireReplyAnswer[] | null {
  if (!Array.isArray(value) || value.length > MINIAPP_AGENT_MAX_ANSWERS) return null;
  const answers: AskQuestionnaireReplyAnswer[] = [];
  for (const entry of value) {
    const answer = readMiniAppAgentAnswer(entry);
    if (!answer) return null;
    answers.push(answer);
  }
  return answers;
}

/** Page `reply` payload, checked in the preload and again in Main; null when malformed. */
export function readMiniAppAgentReplyRequest(value: unknown): MiniAppAgentReplyRequest | null {
  if (!value || typeof value !== 'object') return null;
  const { sessionId, requestId, decision } = value as Record<string, unknown>;
  return isNonEmptyString(sessionId) &&
    isNonEmptyString(requestId) &&
    isMiniAppAgentPermissionDecision(decision)
    ? { sessionId, requestId, decision }
    : null;
}

/**
 * Wire-only `observe` flag of a turn-following request (`run`, `answer`): the preload sets it
 * when the page passed `onEvent`, and only then does Main subscribe the run to events (which
 * the runtime also counts as "someone can answer this run's asks"). Absent means `false`;
 * null when present but not a boolean.
 */
export function readMiniAppAgentObserveFlag(value: unknown): boolean | null {
  if (value === undefined) return false;
  return typeof value === 'boolean' ? value : null;
}

/**
 * Page `answer` payload with its (page-chosen or preload-generated) `requestId` and the
 * wire-only `observe` flag, checked in the preload and again in Main; null when malformed.
 */
export function readMiniAppAgentAnswerRequest(value: unknown): MiniAppAgentAnswerPayload | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  const answers = readMiniAppAgentAnswers(input.answers);
  const observe = readMiniAppAgentObserveFlag(input.observe);
  const model = readOptionalModel(input.model);
  const { sessionId, questionId, requestId } = input;
  return isNonEmptyString(sessionId) &&
    isNonEmptyString(questionId) &&
    answers !== null &&
    observe !== null &&
    model !== null &&
    isMiniAppAgentRequestId(requestId)
    ? { sessionId, questionId, answers, requestId, observe, ...(model ? { model } : {}) }
    : null;
}

type MiniAppAgentAnswerPayload = Required<Omit<MiniAppAgentAnswerRequest, 'model'>> & {
  readonly model?: MiniAppAgentModelSelection;
  readonly observe: boolean;
};

type MiniAppAgentRunPayload = Required<Pick<MiniAppAgentRunRequest, 'text' | 'requestId'>> &
  Pick<MiniAppAgentRunRequest, 'sessionId' | 'model' | 'agent' | 'whenBusy'> & {
    readonly observe: boolean;
  };

/** Page `run` payload with its (page-chosen or preload-generated) `requestId`; null when malformed. */
export function readMiniAppAgentRunRequest(value: unknown): MiniAppAgentRunPayload | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  const { text, sessionId, requestId, agent, whenBusy } = input;
  const observe = readMiniAppAgentObserveFlag(input.observe);
  const model = readOptionalModel(input.model);
  if (typeof text !== 'string' || text.length > MINIAPP_AGENT_MAX_TEXT_LENGTH) return null;
  if (!isMiniAppAgentRequestId(requestId) || observe === null || model === null) return null;
  if (!isOptionalNonEmptyString(sessionId) || !isOptionalNonEmptyString(agent)) return null;
  if (whenBusy !== undefined && (!isMiniAppAgentWhenBusy(whenBusy) || sessionId === undefined)) {
    return null;
  }
  return {
    requestId,
    text,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(model ? { model } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(whenBusy !== undefined ? { whenBusy } : {}),
    observe,
  };
}

/** `undefined` when absent, `null` when present but malformed. */
function readOptionalModel(value: unknown): MiniAppAgentModelSelection | null | undefined {
  return value === undefined ? undefined : readMiniAppAgentModelSelection(value);
}

/**
 * Copies a model selection from untrusted input, dropping extra keys. Mirrors the runtime's
 * reader: `providerId` / `modelId` are non-empty strings, an empty `variant` is kept (thinking explicitly off).
 */
export function readMiniAppAgentModelSelection(value: unknown): MiniAppAgentModelSelection | null {
  if (!isPlainRecord(value)) return null;
  const { providerId, modelId, variant } = value;
  if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId)) return null;
  if (variant !== undefined && typeof variant !== 'string') return null;
  const thinking = readSelectionThinking(value.thinking);
  if (thinking === null) return null;
  return {
    providerId,
    modelId,
    ...(variant === undefined ? {} : { variant }),
    ...(thinking ? { thinking } : {}),
  };
}

/** `undefined` when absent, `null` when present but malformed. */
function readSelectionThinking(value: unknown): MiniAppAgentModelSelection['thinking'] | null {
  if (value === undefined) return undefined;
  return isPlainRecord(value) && typeof value.effort === 'string' ? { effort: value.effort } : null;
}

function readStringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? [...(value as string[])]
    : null;
}

/** `undefined` when absent, `null` when present but malformed. */
function readOptionThinking(value: unknown): MiniAppAgentModelOption['thinking'] | null {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) return null;
  const efforts = readStringList(value.efforts);
  const defaultEffort = value.default;
  if (!efforts || (defaultEffort !== undefined && typeof defaultEffort !== 'string')) return null;
  return { efforts, ...(defaultEffort !== undefined ? { default: defaultEffort } : {}) };
}

function readModelOption(value: unknown): MiniAppAgentModelOption | null {
  if (!isPlainRecord(value)) return null;
  const { providerId, modelId, displayName } = value;
  if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId)) return null;
  if (typeof displayName !== 'string') return null;
  const variants = value.variants === undefined ? undefined : readStringList(value.variants);
  const thinking = readOptionThinking(value.thinking);
  if (variants === null || thinking === null) return null;
  return {
    providerId,
    modelId,
    displayName,
    ...(variants ? { variants } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

/** Allowlist copy of the model catalog; null when any part is malformed. */
export function readMiniAppAgentModels(value: unknown): MiniAppAgentModels | null {
  if (!isPlainRecord(value) || !Array.isArray(value.models)) return null;
  const models: MiniAppAgentModelOption[] = [];
  for (const entry of value.models) {
    const option = readModelOption(entry);
    if (!option) return null;
    models.push(option);
  }
  const fallback = readMiniAppAgentModelSelection(value.default);
  const host = readOptionalModel(value.host);
  if (!fallback || host === null) return null;
  return { models, default: fallback, ...(host ? { host } : {}) };
}

function readAgentOption(value: unknown): MiniAppAgentAgentOption | null {
  if (!isPlainRecord(value)) return null;
  const { name, displayName, primary } = value;
  return isNonEmptyString(name) && typeof displayName === 'string' && typeof primary === 'boolean'
    ? { name, displayName, primary }
    : null;
}

/** Allowlist copy of the agent list; null when any entry is malformed. */
export function readMiniAppAgentAgents(value: unknown): MiniAppAgentAgents | null {
  if (!isPlainRecord(value) || !Array.isArray(value.agents)) return null;
  const agents: MiniAppAgentAgentOption[] = [];
  for (const entry of value.agents) {
    const option = readAgentOption(entry);
    if (!option) return null;
    agents.push(option);
  }
  return { agents };
}

/** Page `create` payload (`{ agent? }`), checked in the preload and again in Main. */
export function readMiniAppAgentCreateRequest(value: unknown): MiniAppAgentCreateRequest | null {
  if (!isPlainRecord(value) || !isOptionalNonEmptyString(value.agent)) return null;
  return value.agent !== undefined ? { agent: value.agent } : {};
}

export function readMiniAppAgentCreateResponse(value: unknown): MiniAppAgentCreateResult | null {
  return isPlainRecord(value) && isNonEmptyString(value.sessionId)
    ? { sessionId: value.sessionId }
    : null;
}

/** Page payload for showing one of the plugin's own sessions in the host chat's side panel. */
export interface MiniAppAgentOpenRequest {
  readonly sessionId: string;
}

/** Page `open` payload, checked in the preload and again in Main; null when malformed. */
export function readMiniAppAgentOpenRequest(value: unknown): MiniAppAgentOpenRequest | null {
  if (!value || typeof value !== 'object') return null;
  const { sessionId } = value as Record<string, unknown>;
  return isNonEmptyString(sessionId) ? { sessionId } : null;
}

/**
 * Page `session` payload: `{ sessionId }`, or `{}` for the session of the chat the tab is in.
 * Checked in the preload and again in Main; null when malformed.
 */
export function readMiniAppAgentSessionRequest(
  value: unknown,
): { readonly sessionId?: string } | null {
  if (!value || typeof value !== 'object') return null;
  return (value as Record<string, unknown>).sessionId === undefined
    ? {}
    : readMiniAppAgentOpenRequest(value);
}

/** What the Host UI is asked to show: a Mini App session as a tab in `hostSessionId`'s side panel. */
export interface MiniAppAgentOpenSessionRequest {
  readonly hostSessionId: string;
  readonly sessionId: string;
}

/** Copies a Main `open` request for the Host renderer; null when malformed. */
export function readMiniAppAgentOpenSessionRequest(
  value: unknown,
): MiniAppAgentOpenSessionRequest | null {
  if (!value || typeof value !== 'object') return null;
  const { hostSessionId, sessionId } = value as Record<string, unknown>;
  return isNonEmptyString(hostSessionId) && isNonEmptyString(sessionId)
    ? { hostSessionId, sessionId }
    : null;
}

/**
 * Main-to-Host-renderer request, sent after the runtime confirmed ownership. The Host
 * preload answers every message with a `MiniAppAgentOpenSessionReply` carrying the same
 * `requestId`, so Main learns whether the tab was actually shown (mirrors the composer
 * request/reply channel).
 */
export interface MiniAppAgentOpenSessionMessage extends MiniAppAgentOpenSessionRequest {
  readonly requestId: string;
}

/**
 * Host renderer's answer to an open request. `target_unavailable`: no Host UI handler is
 * installed yet (startup, reload); `result_unknown`: the handler threw.
 */
export type MiniAppAgentOpenSessionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'target_unavailable' | 'result_unknown' };

export interface MiniAppAgentOpenSessionReply {
  readonly requestId: string;
  readonly result: MiniAppAgentOpenSessionResult;
}

export function readMiniAppAgentOpenSessionReply(
  value: unknown,
): MiniAppAgentOpenSessionReply | null {
  if (!value || typeof value !== 'object') return null;
  const { requestId, result } = value as Record<string, unknown>;
  if (!isNonEmptyString(requestId) || !result || typeof result !== 'object') return null;
  const { ok, code } = result as Record<string, unknown>;
  if (ok === true) return { requestId, result: { ok: true } };
  if (ok === false && (code === 'target_unavailable' || code === 'result_unknown')) {
    return { requestId, result: { ok: false, code } };
  }
  return null;
}

/** Host-renderer-only side-panel channel; never exposed to an embedded page. */
export interface MiniAppAgentSessionsHostAPI {
  /**
   * The handler returns whether the tab is now shown; its result (or a throw) is reported
   * back to Main, which reports it to the page's `agent.open` and, on success, to the
   * runtime as "a panel can answer this session's asks".
   */
  onOpenRequest(
    handler: (request: MiniAppAgentOpenSessionRequest) => boolean | Promise<boolean>,
  ): () => void;
  /** The user closed the tab; the runtime stops waiting on the panel for this session's asks. */
  notifyClosed(request: MiniAppAgentOpenSessionRequest): void;
}

export interface MiniAppAgentRunResult {
  readonly sessionId: string;
  /**
   * Absent when no turn ran (an accepted `answer` without a continuation, or an early cancel).
   * With `steered`, the running turn the text joined.
   */
  readonly turnId?: string;
  /** The model the turn was dispatched with; absent when no turn ran or the text was steered. */
  readonly model?: MiniAppAgentModelSelection;
  /**
   * How this call's text ended: in its own turn (`finished` / `error` / `aborted`), or joined
   * into a turn that was already running (`steered`, whose own caller gets the reply).
   */
  readonly status: 'finished' | 'error' | 'aborted' | 'steered';
  readonly text?: string;
  readonly error?: { readonly code: string; readonly message: string };
  /** Set when the turn ended waiting on a questionnaire; continue with `answer`. */
  readonly pendingQuestion?: {
    readonly requestId: string;
    readonly mode: AskQuestionnaireMode;
    readonly request: AskQuestionnaireRequest;
  };
}

/**
 * Progress of one run, projected by the Host from its own session stream. Every event but
 * `run.queued` names its session so `reply` / `answer` work before the run that created the
 * session returns. Consumers must ignore unknown `type` values so the vocabulary can grow
 * additively.
 */
export type MiniAppAgentRunEvent =
  /**
   * The call waits at 1-based `position`: for a run slot (sent before admission, so `sessionId`
   * is present only when the call continues an existing session), or, with
   * `whenBusy: 'queue'`, in the session queue behind the running turn.
   */
  | { readonly type: 'run.queued'; readonly sessionId?: string; readonly position: number }
  /** `whenBusy: 'steer'`: handed to the running turn, waiting to be read. */
  | { readonly type: 'message.pending'; readonly sessionId: string; readonly turnId: string }
  /** `whenBusy: 'steer'`: the running turn took the text in; the call ends as `steered`. */
  | { readonly type: 'message.steered'; readonly sessionId: string; readonly turnId: string }
  | {
      readonly type: 'turn.started';
      readonly sessionId: string;
      readonly turnId: string;
      readonly model: MiniAppAgentModelSelection;
    }
  | {
      readonly type: 'text.delta';
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: 'message.committed';
      readonly sessionId: string;
      readonly turnId: string;
      readonly text: string;
    }
  | {
      readonly type: 'tool.started';
      readonly sessionId: string;
      readonly turnId: string;
      readonly name: string;
    }
  | {
      readonly type: 'tool.finished';
      readonly sessionId: string;
      readonly turnId: string;
      readonly name: string;
      readonly ok: boolean;
    }
  | {
      readonly type: 'permission.requested';
      readonly sessionId: string;
      /** Absent when the runtime did not attribute the ask to a turn. */
      readonly turnId?: string;
      readonly requestId: string;
      readonly toolName: string;
      readonly toolInput?: string;
      readonly reason: string;
    }
  | {
      readonly type: 'question.requested';
      readonly sessionId: string;
      readonly turnId?: string;
      readonly requestId: string;
      readonly mode: AskQuestionnaireMode;
      readonly request: AskQuestionnaireRequest;
    }
  | {
      readonly type: 'turn.finished';
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: MiniAppAgentRunResult['status'];
      readonly text?: string;
      readonly error?: { readonly code: string; readonly message: string };
    };

/**
 * `session.run`: continue one of the user's visible sessions with a new turn. The turn runs with
 * the session's own Agent, model and workspace, so neither `model` nor `agent` is accepted.
 */
export interface MiniAppSessionRunInput {
  readonly text: string;
  /**
   * The visible root session to continue. A page may omit it to target the chat it is mounted in;
   * a Node module must pass it.
   */
  readonly sessionId?: string;
  /** Queue or steer instead of failing `busy` while the session is running. */
  readonly whenBusy?: MiniAppAgentWhenBusy;
}

/** Page payload; `requestId` is what `session.cancel(requestId)` takes. */
export type MiniAppSessionRunRequest = MiniAppSessionRunInput & { readonly requestId?: string };

/**
 * Progress of one `session.run`. The run vocabulary without the asks: approvals and questionnaires
 * of a visible session stay with the Host UI that shows it. `turn.started.model` is absent when the
 * Host could not read the session's model.
 */
export type MiniAppSessionRunEvent =
  | MiniAppAgentRunEventOf<'run.queued' | 'message.pending' | 'message.steered'>
  | (Omit<MiniAppAgentRunEventOf<'turn.started'>, 'model'> & {
      readonly model?: MiniAppAgentModelSelection;
    })
  | MiniAppAgentRunEventOf<
      'text.delta' | 'message.committed' | 'tool.started' | 'tool.finished' | 'turn.finished'
    >;

export type MiniAppSessionRunResult = Omit<MiniAppAgentRunResult, 'pendingQuestion'>;

export type MiniAppSessionRunResponse =
  | { readonly ok: true; readonly result: MiniAppSessionRunResult }
  | MiniAppAgentFailure;

type MiniAppSessionRunPayload = Required<Pick<MiniAppSessionRunRequest, 'text' | 'requestId'>> &
  Pick<MiniAppSessionRunRequest, 'sessionId' | 'whenBusy'> & {
    readonly observe: boolean;
  };

/**
 * Page `session.run` payload with its (page-chosen or preload-generated) `requestId`; null when
 * malformed or when it names a `model` / `agent`. `whenBusy` is allowed without `sessionId`, which
 * targets the host chat.
 */
export function readMiniAppSessionRunRequest(value: unknown): MiniAppSessionRunPayload | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (input.model !== undefined || input.agent !== undefined) return null;
  const { text, sessionId, requestId, whenBusy } = input;
  const observe = readMiniAppAgentObserveFlag(input.observe);
  if (typeof text !== 'string' || text.length > MINIAPP_AGENT_MAX_TEXT_LENGTH) return null;
  if (!isMiniAppAgentRequestId(requestId) || observe === null) return null;
  if (!isOptionalNonEmptyString(sessionId)) return null;
  if (whenBusy !== undefined && !isMiniAppAgentWhenBusy(whenBusy)) return null;
  return {
    requestId,
    text,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(whenBusy !== undefined ? { whenBusy } : {}),
    observe,
  };
}

/** How a user session stands now; `running` while a turn is in flight. */
export type MiniAppAgentSessionStatus = 'idle' | 'running' | 'error' | 'aborted';

/** `observe({ all: true })` only: the session's title, when it has one. */
interface MiniAppAgentObservedTitle {
  readonly title?: string;
}

type MiniAppAgentRunEventOf<T extends MiniAppAgentRunEvent['type']> = Extract<
  MiniAppAgentRunEvent,
  { readonly type: T }
>;

/**
 * What an observer receives: the run vocabulary without `run.queued` and without the asks, which
 * reach only the run that owns them. `turn.started` carries `model` only when the Host could read
 * the session's model.
 */
export type MiniAppAgentObservedEvent =
  | (Omit<MiniAppAgentRunEventOf<'turn.started'>, 'model'> & {
      readonly model?: MiniAppAgentModelSelection;
    } & MiniAppAgentObservedTitle)
  | MiniAppAgentRunEventOf<'text.delta' | 'tool.started' | 'tool.finished'>
  | (MiniAppAgentRunEventOf<'message.committed'> & MiniAppAgentObservedTitle)
  | (MiniAppAgentRunEventOf<'turn.finished'> & MiniAppAgentObservedTitle);

/** One of the user's conversations as `agent.sessions()` reports it. */
export interface MiniAppAgentSessionSummary {
  readonly sessionId: string;
  readonly title?: string;
  /** The Agent the session runs. */
  readonly agent: string;
  readonly status: MiniAppAgentSessionStatus;
  /** The session's project directory as recorded; not checked to still exist. */
  readonly workspaceDir: string;
  /** The default workspace, i.e. the session has no project. */
  readonly isDefaultWorkspace: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/**
 * `agent.session(sessionId)`: the summary, the session's model when its record has one, the
 * error of a session in `error`, and the final text of the latest Agent reply.
 */
export interface MiniAppAgentSessionDetail extends MiniAppAgentSessionSummary {
  readonly model?: MiniAppAgentModelSelection;
  readonly error?: { readonly message: string };
  readonly lastAssistantText?: string;
}

export interface MiniAppAgentSessions {
  readonly sessions: readonly MiniAppAgentSessionSummary[];
}

/** What `observe` follows: one session's turns in full, or the lifecycle of every user session. */
export type MiniAppAgentObserveTarget = { readonly sessionId: string } | { readonly all: true };

/** Page `observe` payload: the target and the `requestId` that `cancel` takes. */
export type MiniAppAgentObserveRequest = MiniAppAgentObserveTarget & {
  readonly requestId: string;
};

export type MiniAppAgentSessionsResponse =
  | ({ readonly ok: true } & MiniAppAgentSessions)
  | MiniAppAgentFailure;

/** `session` is absent only for a page's `session()` outside a chat tab. */
export type MiniAppAgentSessionResponse =
  | { readonly ok: true; readonly session?: MiniAppAgentSessionDetail }
  | MiniAppAgentFailure;

/** Settles when the subscription ended (`ok`) or could not start / failed. */
export type MiniAppAgentObserveResponse = MiniAppAgentReplyResponse;

/** Bounds one list result crossing a process boundary. */
export const MINIAPP_AGENT_MAX_SESSIONS = 100;

function isMiniAppAgentSessionStatus(value: unknown): value is MiniAppAgentSessionStatus {
  return value === 'idle' || value === 'running' || value === 'error' || value === 'aborted';
}

/** Allowlist copy of a session summary; null when a field is malformed. */
export function readMiniAppAgentSessionSummary(value: unknown): MiniAppAgentSessionSummary | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { sessionId, title, agent, status, workspaceDir, isDefaultWorkspace } = record;
  const { createdAtMs, updatedAtMs } = record;
  if (
    !isNonEmptyString(sessionId) ||
    (title !== undefined && typeof title !== 'string') ||
    !isNonEmptyString(agent) ||
    !isMiniAppAgentSessionStatus(status) ||
    typeof workspaceDir !== 'string' ||
    typeof isDefaultWorkspace !== 'boolean' ||
    !isFiniteNumber(createdAtMs) ||
    !isFiniteNumber(updatedAtMs)
  ) {
    return null;
  }
  return {
    sessionId,
    ...(title !== undefined ? { title } : {}),
    agent,
    status,
    workspaceDir,
    isDefaultWorkspace,
    createdAtMs,
    updatedAtMs,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Allowlist copy of a bounded summary list; null when the list or any entry is malformed. */
export function readMiniAppAgentSessionList(
  value: unknown,
): readonly MiniAppAgentSessionSummary[] | null {
  if (!Array.isArray(value) || value.length > MINIAPP_AGENT_MAX_SESSIONS) return null;
  const sessions: MiniAppAgentSessionSummary[] = [];
  for (const entry of value) {
    const summary = readMiniAppAgentSessionSummary(entry);
    if (!summary) return null;
    sessions.push(summary);
  }
  return sessions;
}

/** Allowlist copy of a session detail; null when a field is malformed. */
export function readMiniAppAgentSessionDetail(value: unknown): MiniAppAgentSessionDetail | null {
  const summary = readMiniAppAgentSessionSummary(value);
  if (!summary) return null;
  const record = value as Record<string, unknown>;
  const { lastAssistantText } = record;
  if (lastAssistantText !== undefined && typeof lastAssistantText !== 'string') return null;
  const model = readOptionalModel(record.model);
  const error = readSessionError(record.error);
  if (model === null || error === null) return null;
  return {
    ...summary,
    ...(model ? { model } : {}),
    ...(error ? { error } : {}),
    ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
  };
}

/** `undefined` when absent, `null` when present but malformed. */
function readSessionError(value: unknown): MiniAppAgentSessionDetail['error'] | null {
  if (value === undefined) return undefined;
  return isPlainRecord(value) && isNonEmptyString(value.message)
    ? { message: value.message }
    : null;
}

/** Exactly one of `sessionId` / `all: true`; null otherwise. */
export function readMiniAppAgentObserveTarget(value: unknown): MiniAppAgentObserveTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { sessionId, all } = value as Record<string, unknown>;
  if (sessionId !== undefined) {
    return isNonEmptyString(sessionId) && all === undefined ? { sessionId } : null;
  }
  return all === true ? { all: true } : null;
}

/**
 * Page `observe` payload with its (page-chosen or preload-generated) `requestId`, checked in
 * the preload and again in Main; null when malformed.
 */
export function readMiniAppAgentObserveRequest(value: unknown): MiniAppAgentObserveRequest | null {
  const target = readMiniAppAgentObserveTarget(value);
  const { requestId } = (value ?? {}) as Record<string, unknown>;
  return target && isMiniAppAgentRequestId(requestId) ? { ...target, requestId } : null;
}

export type MiniAppAgentRunResponse =
  | { readonly ok: true; readonly result: MiniAppAgentRunResult }
  | MiniAppAgentFailure;

export type MiniAppAgentReplyResponse = { readonly ok: true } | MiniAppAgentFailure;

export type MiniAppAgentOpenResponse = MiniAppAgentReplyResponse;

const MINIAPP_AGENT_RUNTIME_ERROR_CODES: Readonly<Record<string, MiniAppAgentFailureCode>> = {
  NOT_PERMITTED: 'not_permitted',
  PERMISSION_DENIED: 'permission_denied',
  BUSY: 'busy',
  SESSION_NOT_FOUND: 'session_not_found',
  INVALID_ARGUMENTS: 'invalid_request',
  AGENT_UNAVAILABLE: 'runtime_unavailable',
  REQUEST_CANCELLED: 'cancelled',
  AGENT_OUTCOME_UNKNOWN: 'result_unknown',
  REQUEST_NOT_FOUND: 'request_not_found',
  APPROVAL_REQUIRED: 'approval_required',
};

/** Maps a runtime `MiniAppAgentErrorCode`; unknown codes return undefined. */
export function toMiniAppAgentFailureCode(
  runtimeCode: unknown,
): MiniAppAgentFailureCode | undefined {
  return typeof runtimeCode === 'string' &&
    Object.prototype.hasOwnProperty.call(MINIAPP_AGENT_RUNTIME_ERROR_CODES, runtimeCode)
    ? MINIAPP_AGENT_RUNTIME_ERROR_CODES[runtimeCode]
    : undefined;
}

export function isMiniAppAgentFailureCode(value: unknown): value is MiniAppAgentFailureCode {
  return MINIAPP_AGENT_FAILURE_CODES.some((code) => code === value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalNonEmptyString(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value);
}

/** Allowlist copy of a run result; returns null when a required field is malformed. */
export function readMiniAppAgentRunResult(value: unknown): MiniAppAgentRunResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const { sessionId, turnId } = input;
  if (!isNonEmptyString(sessionId) || !isOptionalNonEmptyString(turnId)) return null;
  const outcome = readRunOutcome(input);
  if (!outcome) return null;
  // A malformed model is dropped rather than failing a turn that already ran.
  const model = readOptionalModel(input.model);
  const pending = input.pendingQuestion;
  const pendingQuestion =
    pending && typeof pending === 'object'
      ? readPendingQuestion(pending as Record<string, unknown>)
      : null;
  if (pending !== undefined && !pendingQuestion) return null;
  return {
    sessionId,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(model ? { model } : {}),
    ...outcome,
    ...(pendingQuestion ? { pendingQuestion } : {}),
  };
}

type MiniAppAgentPendingQuestion = NonNullable<MiniAppAgentRunResult['pendingQuestion']>;

/** Reads `requestId` / `mode` / `request` of a run result's or event's questionnaire. */
function readPendingQuestion(input: Record<string, unknown>): MiniAppAgentPendingQuestion | null {
  const { requestId, mode, request } = input;
  return isNonEmptyString(requestId) &&
    isMiniAppAgentQuestionMode(mode) &&
    isQuestionnaireRequest(request)
    ? { requestId, mode, request }
    : null;
}

export function isMiniAppAgentQuestionMode(value: unknown): value is AskQuestionnaireMode {
  return value === 'questionnaire' || value === 'feature-enable' || value === 'plan';
}

/** Envelope check only; the steps are passed through as the Host chat renders them. */
function isQuestionnaireRequest(value: unknown): value is AskQuestionnaireRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return (
    request.schemaVersion === 2 && isNonEmptyString(request.id) && Array.isArray(request.steps)
  );
}

function readRunOutcome(
  input: Record<string, unknown>,
): Pick<MiniAppAgentRunResult, 'status' | 'text' | 'error'> | null {
  if (
    input.status !== 'finished' &&
    input.status !== 'error' &&
    input.status !== 'aborted' &&
    input.status !== 'steered'
  ) {
    return null;
  }
  if (input.text !== undefined && typeof input.text !== 'string') return null;
  let error: MiniAppAgentRunResult['error'];
  if (input.error !== undefined) {
    if (!input.error || typeof input.error !== 'object') return null;
    const { code, message } = input.error as Record<string, unknown>;
    if (typeof code !== 'string' || typeof message !== 'string') return null;
    error = { code, message };
  }
  return {
    status: input.status,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(error ? { error } : {}),
  };
}

/** Allowlist copy of one run event; unknown `type`s and malformed events return null. */
export function readMiniAppAgentRunEvent(value: unknown): MiniAppAgentRunEvent | null {
  return readAgentStreamEvent(value, 'run') as MiniAppAgentRunEvent | null;
}

/**
 * Allowlist copy of one `session.run` event: no asks, no observer `title`, and
 * `turn.started.model` may be absent.
 */
export function readMiniAppSessionRunEvent(value: unknown): MiniAppSessionRunEvent | null {
  return readAgentStreamEvent(value, 'session-run') as MiniAppSessionRunEvent | null;
}

/**
 * Allowlist copy of one observer event: no `run.queued` or asks, `turn.started.model` may be
 * absent, and the lifecycle events may carry `title`.
 */
export function readMiniAppAgentObservedEvent(value: unknown): MiniAppAgentObservedEvent | null {
  return readAgentStreamEvent(value, 'observed') as MiniAppAgentObservedEvent | null;
}

/** `run`: an `agent.run` stream; `observed`: an observer's; `session-run`: a `session.run` stream. */
type AgentStreamKind = 'run' | 'observed' | 'session-run';

function readAgentStreamEvent(
  value: unknown,
  kind: AgentStreamKind,
): MiniAppAgentRunEvent | MiniAppAgentObservedEvent | MiniAppSessionRunEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const observed = kind === 'observed';
  if (input.type === 'run.queued') return observed ? null : readRunQueuedEvent(input);
  const { sessionId } = input;
  if (!isNonEmptyString(sessionId)) return null;
  if (input.type === 'question.requested') {
    return kind === 'run' ? readQuestionRequestedEvent(sessionId, input) : null;
  }
  if (input.type === 'permission.requested') {
    return kind === 'run' ? readPermissionRequestedEvent(sessionId, input) : null;
  }
  const { turnId, title } = input;
  if (!isNonEmptyString(turnId)) return null;
  if (observed && title !== undefined && typeof title !== 'string') return null;
  if (kind === 'session-run' && title !== undefined) return null;
  // Only an observer's lifecycle events carry the session title.
  const titled = observed && typeof title === 'string' ? { title } : {};
  switch (input.type) {
    case 'turn.started': {
      const model = readMiniAppAgentModelSelection(input.model);
      if (model) return { type: 'turn.started', sessionId, turnId, model, ...titled };
      // Only an `agent.run` stream always knows the model; the others omit one the Host could not read.
      return kind !== 'run' && input.model === undefined
        ? { type: 'turn.started', sessionId, turnId, ...titled }
        : null;
    }
    case 'text.delta':
      return typeof input.text === 'string'
        ? { type: 'text.delta', sessionId, turnId, text: input.text }
        : null;
    case 'message.committed':
      return typeof input.text === 'string'
        ? { type: 'message.committed', sessionId, turnId, text: input.text, ...titled }
        : null;
    case 'tool.started':
      return typeof input.name === 'string'
        ? { type: 'tool.started', sessionId, turnId, name: input.name }
        : null;
    case 'tool.finished':
      return typeof input.name === 'string' && typeof input.ok === 'boolean'
        ? { type: 'tool.finished', sessionId, turnId, name: input.name, ok: input.ok }
        : null;
    case 'turn.finished': {
      const outcome = readRunOutcome(input);
      return outcome ? { type: 'turn.finished', sessionId, turnId, ...outcome, ...titled } : null;
    }
    case 'message.pending':
    case 'message.steered':
      return { type: input.type, sessionId, turnId };
    default:
      return null;
  }
}

function readRunQueuedEvent(input: Record<string, unknown>): MiniAppAgentRunEvent | null {
  const { sessionId, position } = input;
  if (!isOptionalNonEmptyString(sessionId)) return null;
  if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 1) return null;
  return { type: 'run.queued', ...(sessionId !== undefined ? { sessionId } : {}), position };
}

function readPermissionRequestedEvent(
  sessionId: string,
  input: Record<string, unknown>,
): MiniAppAgentRunEvent | null {
  const { turnId, requestId, toolName, toolInput, reason } = input;
  if (
    !isOptionalNonEmptyString(turnId) ||
    !isNonEmptyString(requestId) ||
    typeof toolName !== 'string' ||
    typeof reason !== 'string' ||
    (toolInput !== undefined && typeof toolInput !== 'string')
  ) {
    return null;
  }
  return {
    type: 'permission.requested',
    sessionId,
    ...(turnId !== undefined ? { turnId } : {}),
    requestId,
    toolName,
    ...(toolInput !== undefined ? { toolInput } : {}),
    reason,
  };
}

function readQuestionRequestedEvent(
  sessionId: string,
  input: Record<string, unknown>,
): MiniAppAgentRunEvent | null {
  const { turnId } = input;
  if (!isOptionalNonEmptyString(turnId)) return null;
  const question = readPendingQuestion(input);
  if (!question) return null;
  return {
    type: 'question.requested',
    sessionId,
    ...(turnId !== undefined ? { turnId } : {}),
    ...question,
  };
}

/**
 * Both IPC boundaries parse the same envelope. Anything unrecognised is `result_unknown`: the
 * turn may already have run, so callers must not retry it automatically.
 */
export function parseMiniAppAgentRunResult(value: unknown): MiniAppAgentRunResponse {
  if (value && typeof value === 'object') {
    const response = value as Record<string, unknown>;
    if (response.ok === true) {
      const result = readMiniAppAgentRunResult(response.result);
      if (result) return { ok: true, result };
    } else if (response.ok === false) {
      return readMiniAppAgentFailure(response);
    }
  }
  return { ok: false, code: 'result_unknown' };
}

/**
 * Same envelope rules as `parseMiniAppAgentRunResult`. A `pendingQuestion` is not part of the
 * `session.run` contract, so a result carrying one is `result_unknown`.
 */
export function parseMiniAppSessionRunResult(value: unknown): MiniAppSessionRunResponse {
  const response = parseMiniAppAgentRunResult(value);
  if (!response.ok) return response;
  if (response.result.pendingQuestion !== undefined) return { ok: false, code: 'result_unknown' };
  return response;
}

/** Same envelope rules as `parseMiniAppAgentRunResult`; a reply has no result payload. */
export function parseMiniAppAgentReplyResult(value: unknown): MiniAppAgentReplyResponse {
  if (value && typeof value === 'object') {
    const response = value as Record<string, unknown>;
    if (response.ok === true) return { ok: true };
    if (response.ok === false) return readMiniAppAgentFailure(response);
  }
  return { ok: false, code: 'result_unknown' };
}

/**
 * An unknown code is `result_unknown`; a malformed or non-`busy` `reason` and a non-boolean
 * `retryable` are dropped.
 */
function readMiniAppAgentFailure(response: Record<string, unknown>): MiniAppAgentFailure {
  const { code, reason, retryable } = response;
  if (!isMiniAppAgentFailureCode(code)) return { ok: false, code: 'result_unknown' };
  return {
    ok: false,
    code,
    ...(code === 'busy' && isMiniAppAgentBusyReason(reason) ? { reason } : {}),
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
  };
}

export type MiniAppAgentModelsResponse =
  | { readonly ok: true; readonly result: MiniAppAgentModels }
  | MiniAppAgentFailure;
export type MiniAppAgentAgentsResponse =
  | { readonly ok: true; readonly result: MiniAppAgentAgents }
  | MiniAppAgentFailure;
export type MiniAppAgentCreateResponse =
  | { readonly ok: true; readonly result: MiniAppAgentCreateResult }
  | MiniAppAgentFailure;

function parseMiniAppAgentResultEnvelope<T>(
  value: unknown,
  read: (result: unknown) => T | null,
): { readonly ok: true; readonly result: T } | MiniAppAgentFailure {
  if (value && typeof value === 'object') {
    const response = value as Record<string, unknown>;
    if (response.ok === true) {
      const result = read(response.result);
      if (result) return { ok: true, result };
    } else if (response.ok === false) {
      return readMiniAppAgentFailure(response);
    }
  }
  return { ok: false, code: 'result_unknown' };
}

/** Envelope of the `models` / `agents` / `create` invokes; malformed is `result_unknown`. */
export function parseMiniAppAgentModelsResult(value: unknown): MiniAppAgentModelsResponse {
  return parseMiniAppAgentResultEnvelope(value, readMiniAppAgentModels);
}

export function parseMiniAppAgentAgentsResult(value: unknown): MiniAppAgentAgentsResponse {
  return parseMiniAppAgentResultEnvelope(value, readMiniAppAgentAgents);
}

export function parseMiniAppAgentCreateResult(value: unknown): MiniAppAgentCreateResponse {
  return parseMiniAppAgentResultEnvelope(value, readMiniAppAgentCreateResponse);
}

/** Same envelope as a reply acknowledgement. */
export function parseMiniAppAgentOpenResult(value: unknown): MiniAppAgentOpenResponse {
  return parseMiniAppAgentReplyResult(value);
}

/** `ok` once the subscription ended; like a read, a malformed reply is `runtime_unavailable`. */
export function parseMiniAppAgentObserveResult(value: unknown): MiniAppAgentObserveResponse {
  if (!value || typeof value !== 'object') return { ok: false, code: 'runtime_unavailable' };
  const response = value as Record<string, unknown>;
  return response.ok === true ? { ok: true } : readReadFailure(response);
}

/** A read changes nothing: a malformed result is retryable `runtime_unavailable`, never unknown. */
function readReadFailure(response: Record<string, unknown>): MiniAppAgentFailure {
  if (response.ok !== false || !isMiniAppAgentFailureCode(response.code)) {
    return { ok: false, code: 'runtime_unavailable' };
  }
  const { code, retryable } = response;
  return { ok: false, code, ...(typeof retryable === 'boolean' ? { retryable } : {}) };
}

/** Any malformed entry rejects the whole list. */
export function parseMiniAppAgentSessionsResult(value: unknown): MiniAppAgentSessionsResponse {
  if (!value || typeof value !== 'object') return { ok: false, code: 'runtime_unavailable' };
  const response = value as Record<string, unknown>;
  if (response.ok !== true) return readReadFailure(response);
  const sessions = readMiniAppAgentSessionList(response.sessions);
  return sessions ? { ok: true, sessions } : { ok: false, code: 'runtime_unavailable' };
}

/** An absent `session` is a page's `session()` outside a chat tab. */
export function parseMiniAppAgentSessionResult(value: unknown): MiniAppAgentSessionResponse {
  if (!value || typeof value !== 'object') return { ok: false, code: 'runtime_unavailable' };
  const response = value as Record<string, unknown>;
  if (response.ok !== true) return readReadFailure(response);
  if (response.session === undefined) return { ok: true };
  const session = readMiniAppAgentSessionDetail(response.session);
  return session ? { ok: true, session } : { ok: false, code: 'runtime_unavailable' };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export {
  MINIAPP_SURFACE_ID_ARGUMENT_PREFIX,
  MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS,
  MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS,
  MINIAPP_SURFACE_WINDOW_DIMENSION_MAX,
  MINIAPP_SURFACE_WINDOW_DIMENSION_MIN,
  MINIAPP_SURFACE_WINDOW_FIELDS,
  MINIAPP_WINDOW_ERROR_CODES,
  parseMiniAppWindowPatch,
  parseMiniAppWindowResult,
  parseMiniAppWindowState,
  validateMiniAppSurfaceWindow,
  type MiniAppSurfaceWindow,
  type MiniAppWindowErrorCode,
  type MiniAppWindowOptions,
  type MiniAppWindowPatch,
  type MiniAppWindowPatchParseResult,
  type MiniAppWindowResult,
  type MiniAppWindowState,
} from './miniapp-window.js';

export {
  MINIAPP_AGENT_CAPABILITIES,
  MINIAPP_AGENT_GRANTS,
  MINIAPP_CAPABILITY_BY_LEGACY_AGENT_ACCESS,
  MINIAPP_DEVICE_ACCESS_ITEMS,
  MINIAPP_LEGACY_AGENT_ACCESS,
  MINIAPP_PERMISSION_DOMAINS,
  MINIAPP_SESSION_GRANTS,
  MINIAPP_STORED_PERMISSION_KEY,
  MINIAPP_SWITCH_BY_CAPABILITY,
  currentMiniAppPermissionId,
  describeMiniAppPermission,
  isMiniAppAgentCapability,
  isMiniAppAgentGrant,
  isMiniAppLegacyAgentAccess,
  isMiniAppDeviceAccessItem,
  isMiniAppPermissionItem,
  judgeMiniAppPermission,
  miniAppCapabilityForGrant,
  miniAppPermissionId,
  miniAppPermissionVerdict,
  parseMiniAppPermissionId,
  parseMiniAppPermissionList,
  parseMiniAppPermissionSubmitRequest,
  settableMiniAppPermissionStates,
  isMiniAppSessionGrant,
  storedMiniAppPermissionKey,
  type MiniAppAgentCapability,
  type MiniAppAgentGrant,
  type MiniAppDeviceAccessItem,
  type MiniAppLegacyAgentAccess,
  type MiniAppPermissionDescriptor,
  type MiniAppPermissionDomain,
  type MiniAppPermissionId,
  type MiniAppPermissionChoice,
  type MiniAppPermissionList,
  type MiniAppPermissionListItem,
  type MiniAppPermissionRefusal,
  type MiniAppPermissionSetRequest,
  type MiniAppPermissionSource,
  type MiniAppPermissionSubmitRequest,
  type MiniAppPopoutChecklistAPI,
  type MiniAppPopoutChecklistState,
  type MiniAppPermissionState,
  type MiniAppPermissionVerdict,
  type MiniAppSessionGrant,
} from './miniapp-permissions.js';

export {
  parseMiniAppAutostartState,
  type MiniAppAutostartOpenInput,
  type MiniAppAutostartOpenResponse,
  type MiniAppAutostartResponse,
  type MiniAppAutostartSetRequest,
  type MiniAppAutostartState,
} from './miniapp-autostart.js';

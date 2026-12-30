/**
 * Desktop apps: a Mini App installed with its own launcher (an .app bundle on macOS, Start menu
 * and desktop shortcuts on Windows), plus optional resident features the user turns on: a menu
 * bar / tray icon, a global shortcut, and starting in the background with MCode. The page never asks for any
 * of these; only the user changes them from the Host, so no manifest declaration is involved.
 */

export type MiniAppDesktopPlatform = 'darwin' | 'win32' | 'unsupported';

export interface MiniAppDesktopInstall {
  readonly pluginId: string;
  readonly displayName: string;
  /** File name the launcher uses, without extension; unique among installed apps. */
  readonly launcherName: string;
  /** The .app bundle on macOS; the Start menu shortcut on Windows. */
  readonly launcherPath: string;
  readonly installedAt: number;
  readonly tray: boolean;
  /** Electron accelerator, e.g. "Command+Shift+K"; null when none. */
  readonly shortcut: string | null;
  readonly shortcutActive: boolean;
}

export interface MiniAppDesktopAppearance {
  readonly expectedAccountId: string;
  readonly displayName: string;
  readonly iconUrl?: string;
  readonly iconPng?: string;
}

export interface MiniAppDesktopSettingsPatch {
  readonly appearance?: MiniAppDesktopAppearance;
  readonly tray?: boolean;
  readonly shortcut?: string | null;
}

export type MiniAppDesktopErrorCode =
  | 'invalid_request'
  | 'unsupported_platform'
  | 'not_installed'
  | 'install_failed'
  | 'shortcut_unavailable'
  | 'uninstall_failed';

export type MiniAppDesktopResult =
  | { readonly success: true; readonly install: MiniAppDesktopInstall }
  | { readonly success: false; readonly code: MiniAppDesktopErrorCode };

export type MiniAppDesktopRemoveResult =
  | { readonly success: true }
  | { readonly success: false; readonly code: MiniAppDesktopErrorCode };

export interface MiniAppDesktopListResponse {
  readonly platform: MiniAppDesktopPlatform;
  readonly installs: readonly MiniAppDesktopInstall[];
}

/** Renderer → Main. The Host renderer composes the 1024×1024 launcher icon. */
export interface MiniAppDesktopInstallInput {
  readonly pluginId: string;
  readonly displayName: string;
  /** 1024×1024 app icon. */
  readonly iconPng: string;
}

export interface MiniAppDesktopRendererAPI {
  list(): Promise<MiniAppDesktopListResponse>;
  clearShortcuts(): Promise<MiniAppDesktopRemoveResult>;
  onChanged(callback: () => void): () => void;
  install(input: MiniAppDesktopInstallInput): Promise<MiniAppDesktopResult>;
  update(input: {
    pluginId: string;
    patch: MiniAppDesktopSettingsPatch;
  }): Promise<MiniAppDesktopResult>;
  uninstall(input: { pluginId: string }): Promise<MiniAppDesktopRemoveResult>;
  /** Shows the launcher in Finder / Explorer. */
  reveal(input: { pluginId: string }): Promise<boolean>;
}

export const MINIAPP_DESKTOP_OPEN_ACTION = 'miniapp/open';
export const MINIAPP_DESKTOP_PLUGIN_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
export const MINIAPP_DESKTOP_PLUGIN_ID_MAX_LENGTH = 80;
export const MINIAPP_DESKTOP_NAME_MAX_LENGTH = 120;
export const MINIAPP_DESKTOP_ICON_DATA_URL_MAX = 6_000_000;
export const MINIAPP_DESKTOP_SHORTCUT_MAX_LENGTH = 64;
const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u;

export function isMiniAppDesktopPluginId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MINIAPP_DESKTOP_PLUGIN_ID_MAX_LENGTH &&
    MINIAPP_DESKTOP_PLUGIN_ID.test(value)
  );
}

function isRecordWithKeys(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function isPngDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MINIAPP_DESKTOP_ICON_DATA_URL_MAX &&
    PNG_DATA_URL.test(value)
  );
}

export function readMiniAppDesktopInstallInput(value: unknown): MiniAppDesktopInstallInput | null {
  if (!isRecordWithKeys(value, ['pluginId', 'displayName', 'iconPng'])) return null;
  const { pluginId, displayName, iconPng } = value;
  if (!isMiniAppDesktopPluginId(pluginId)) return null;
  if (
    typeof displayName !== 'string' ||
    displayName.trim().length === 0 ||
    displayName.length > MINIAPP_DESKTOP_NAME_MAX_LENGTH
  )
    return null;
  if (!isPngDataUrl(iconPng)) return null;
  return {
    pluginId,
    displayName: displayName.trim(),
    iconPng,
  };
}

/** A user-entered accelerator: printable, no whitespace, at least one modifier and a key. */
export function isMiniAppDesktopShortcut(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MINIAPP_DESKTOP_SHORTCUT_MAX_LENGTH ||
    /[\s\u0000-\u001f\u007f]/u.test(value)
  )
    return false;
  const parts = value.split('+');
  return parts.length >= 2 && parts.every((part) => part.length > 0 || value.endsWith('++'));
}

export function readMiniAppDesktopSettingsPatch(
  value: unknown,
): MiniAppDesktopSettingsPatch | null {
  if (!isRecordWithKeys(value, ['tray', 'shortcut', 'appearance'])) return null;
  if (value.appearance !== undefined) {
    if (value.tray !== undefined || value.shortcut !== undefined) return null;
    const appearance = value.appearance;
    if (!isRecordWithKeys(appearance, ['expectedAccountId', 'displayName', 'iconUrl', 'iconPng']))
      return null;
    const { expectedAccountId, displayName, iconUrl, iconPng } = appearance;
    if (
      typeof expectedAccountId !== 'string' ||
      !expectedAccountId ||
      typeof displayName !== 'string' ||
      !displayName.trim() ||
      displayName.length > MINIAPP_DESKTOP_NAME_MAX_LENGTH ||
      (iconPng !== undefined && !isPngDataUrl(iconPng)) ||
      (iconUrl !== undefined &&
        (typeof iconUrl !== 'string' ||
          iconUrl.length > 96_000 ||
          (!PNG_DATA_URL.test(iconUrl) && !iconUrl.startsWith('/mavis/api/file/preview?'))))
    )
      return null;
    return { appearance: { expectedAccountId, displayName, iconUrl, iconPng } };
  }
  const patch: { tray?: boolean; shortcut?: string | null } = {};
  if (value.tray !== undefined) {
    if (typeof value.tray !== 'boolean') return null;
    patch.tray = value.tray;
  }
  if (value.shortcut !== undefined) {
    if (value.shortcut !== null && !isMiniAppDesktopShortcut(value.shortcut)) return null;
    patch.shortcut = value.shortcut;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

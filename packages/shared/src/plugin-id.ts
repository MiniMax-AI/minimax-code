/**
 * Plugin identity across marketplaces.
 *
 * A PluginId addresses one listed or installed Plugin as `<name>@<marketplace>`.
 * `official` and `local` are the built-in marketplaces; every other value names a
 * separately addressed marketplace (bundled Mac apps or user-added). Install, enable, uninstall, and update address Plugins by
 * PluginId, while names exposed to the model (Skill prefixes, MCP and App names)
 * keep using the Plugin's manifest name. At most one Plugin per manifest name is
 * effective at a time.
 */
export const OFFICIAL_PLUGIN_MARKETPLACE = 'official';
export const LOCAL_PLUGIN_MARKETPLACE = 'local';
export const MAC_APPS_MARKETPLACE = '_mac-apps';

export interface PluginId {
  readonly name: string;
  readonly marketplace: string;
}

export interface PluginSelector {
  readonly name: string;
  /** Absent for a bare Plugin name. */
  readonly marketplace?: string;
}

const MARKETPLACE_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;

export function formatPluginId(id: PluginId): string {
  return `${id.name}@${id.marketplace}`;
}

/**
 * Splits `<name>@<marketplace>` at the last `@`. A value without a non-empty name
 * and marketplace on both sides of that `@` is a bare name.
 */
export function parsePluginSelector(value: string): PluginSelector {
  const trimmed = value.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return { name: trimmed };
  return { name: trimmed.slice(0, at), marketplace: trimmed.slice(at + 1) };
}

/** Equality key: Plugin names compare like installed names do (trimmed, NFKC, case-insensitive). */
export function pluginIdKey(id: PluginId): string {
  return `${id.name.trim().normalize('NFKC').toLocaleLowerCase('en-US')}@${id.marketplace}`;
}

export function samePluginId(left: PluginId, right: PluginId): boolean {
  return pluginIdKey(left) === pluginIdKey(right);
}

export function isBuiltInPluginMarketplace(marketplace: string): boolean {
  return marketplace === OFFICIAL_PLUGIN_MARKETPLACE || marketplace === LOCAL_PLUGIN_MARKETPLACE;
}

export function isUserManagedPluginMarketplace(marketplace: string): boolean {
  return (
    Boolean(marketplace) &&
    marketplace !== MAC_APPS_MARKETPLACE &&
    !isBuiltInPluginMarketplace(marketplace)
  );
}

/**
 * Marketplace name syntax: lowercase ASCII letters, digits, `.`, `_`, and `-`,
 * starting and ending with a letter or digit, at most 64 characters. Reserved and
 * brand-protected names are a separate policy owned by the Desktop runtime.
 */
export function isValidPluginMarketplaceName(value: string): boolean {
  return MARKETPLACE_NAME.test(value);
}

/** The bundled catalog uses an id that no user marketplace could register. */
export function isPluginMarketplaceId(value: string): boolean {
  return value === MAC_APPS_MARKETPLACE || isValidPluginMarketplaceName(value);
}

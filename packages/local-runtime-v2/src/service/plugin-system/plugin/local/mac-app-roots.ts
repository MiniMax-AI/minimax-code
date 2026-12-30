import { MAC_APPS_MARKETPLACE } from '@mavis/shared/plugin-id';
import { normalizedPluginName } from '../../plugin-system-helpers.js';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unpackedFileUrl } from '../../../../infra/util/asar-unpacked-path.js';
import type { PluginLinkRegistry } from './plugin-links.js';
import type { SqlitePluginRepository } from '../runtime/repository.js';

export const appNames = [
  'mac-messages',
  'mac-mail',
  'mac-notes',
  'mac-reminders',
  'mac-calendar',
  'mac-maps',
  'mac-contacts',
];

export function canonicalMacAppName(name: string): string | undefined {
  const normalized = normalizedPluginName(name);
  return appNames.find((candidate) => candidate === normalized);
}

export function supportsMacApps(): boolean {
  return process.platform === 'darwin' && Boolean(process.versions.electron);
}

export function macAppRoot(name: string): string {
  return fileURLToPath(unpackedFileUrl(`../../../../../assets/mac-apps/${name}`, import.meta.url));
}

/** Rebind shipped applications before the first scan when the user moves the desktop client. */
export async function restoreMacAppLinks(
  links: PluginLinkRegistry,
  repository: SqlitePluginRepository,
) {
  if (!supportsMacApps()) return;
  const records = await links.read();
  let changed = false;
  const current = [...records];
  for (const [index, record] of records.entries()) {
    if (record.id.marketplace !== MAC_APPS_MARKETPLACE) continue;
    const name = canonicalMacAppName(record.id.name);
    if (!name) continue;
    const rootPath = macAppRoot(name);
    if (record.rootPath === rootPath) continue;
    // Standalone CLI bundles may not ship the desktop assets.
    try {
      await access(join(rootPath, '.minimax-plugin', 'plugin.json'));
    } catch {
      continue;
    }
    repository.setLocalPluginEnabled(rootPath, repository.isLocalPluginEnabled(record.rootPath));
    changed = true;
    current[index] = { ...record, rootPath };
  }
  if (changed) await links.write(current);
}

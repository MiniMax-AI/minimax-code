import path from 'node:path';

import { pluginIdKey, type PluginId } from '@mavis/shared';

import type { InstalledLocalPlugin } from '../local/local-plugin-install.js';
import { readJsonFile, writeJsonFile } from './registry.js';

/** What an owned marketplace install needs for update checks; keyed by install directory. */
export interface InstallRecord {
  readonly id: PluginId;
  readonly rootPath: string;
  readonly version?: string;
  /** contentDigest when installed. Unused here; older readers require it. */
  readonly installedDigest: string;
  /** Latest commit of a Git-sourced entry, updated when the marketplace refreshes. */
  readonly remoteHead?: string;
}

/**
 * `${dataDir}/v2/plugin-marketplaces/installs.json`. A record only counts
 * while the same Plugin is still installed in the same directory, so
 * uninstalling from the management page needs no extra bookkeeping.
 */
export class InstallRecords {
  private readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, 'installs.json');
  }

  /** Records of the given installed Plugins, by `pluginIdKey`. */
  async read(installed: readonly InstalledLocalPlugin[]): Promise<Map<string, InstallRecord>> {
    const live = new Map(installed.map((plugin) => [pluginIdKey(plugin.id), plugin]));
    const document = await readJsonFile(this.file);
    const items = isRecord(document) && Array.isArray(document.installs) ? document.installs : [];
    const records = new Map<string, InstallRecord>();
    for (const item of items) {
      const record = parseInstallRecord(item);
      const key = record ? pluginIdKey(record.id) : '';
      const plugin = live.get(key);
      if (record && plugin && samePath(plugin.rootPath, record.rootPath)) records.set(key, record);
    }
    return records;
  }

  /** Stores `record` and drops records of Plugins that are no longer installed. */
  async put(record: InstallRecord, installed: readonly InstalledLocalPlugin[]): Promise<void> {
    const records = await this.read(installed);
    records.set(pluginIdKey(record.id), record);
    await this.write(records.values());
  }

  async write(records: Iterable<InstallRecord>): Promise<void> {
    await writeJsonFile(this.file, { version: 1, installs: [...records] });
  }
}

function parseInstallRecord(value: unknown): InstallRecord | undefined {
  if (!isRecord(value) || !isRecord(value.id)) return undefined;
  const { name, marketplace } = value.id;
  if (typeof name !== 'string' || typeof marketplace !== 'string') return undefined;
  if (typeof value.rootPath !== 'string' || typeof value.installedDigest !== 'string')
    return undefined;
  return {
    id: { name, marketplace },
    rootPath: value.rootPath,
    installedDigest: value.installedDigest,
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
    ...(typeof value.remoteHead === 'string' ? { remoteHead: value.remoteHead } : {}),
  };
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

import {
  type PluginAppearanceContribution,
  type PluginAppearanceEntry,
} from '@mavis/shared/plugin-appearance';
import { OFFICIAL_PLUGIN_MARKETPLACE, pluginIdKey, type PluginId } from '@mavis/shared';

import type { OfficialPluginLocalState, PluginAppearanceSource } from '../../contracts.js';
import { isEffectiveLocalPlugin, type PluginSnapshot } from '../runtime/snapshot-builder.js';
import type { LocalPluginScanStatus } from '../runtime/snapshot-inputs.js';
import { computePluginAppearanceDigest } from './content-digest.js';

export interface PluginAppearanceSystem {
  readonly currentSnapshot: PluginSnapshot;
  listOfficialPluginStates(options: {
    requireComplete: true;
  }): Promise<readonly OfficialPluginLocalState[]>;
  refreshLocalPluginsForMarketplace(options: {
    reuseCached: true;
  }): Promise<PluginSnapshot & LocalPluginScanStatus>;
}

interface AppearanceCandidate {
  readonly pluginKey: string;
  readonly pluginName: string;
  readonly displayName?: string;
  readonly source: string;
  readonly enabled: boolean;
  readonly rootPath: string;
  /** Changes whenever any package file changes; keys the appearance digest memo. */
  readonly packageIdentity: string;
  readonly contribution: PluginAppearanceContribution;
}

/**
 * Projects the published snapshot (local plugins) and the official installations (which keep
 * disabled official plugins the snapshot leaves out) into `PluginAppearanceList`.
 * `contentDigest` hashes the declaration, the font files and every file of each page directory;
 * it is memoized per package content, so an unchanged package is not hashed again.
 */
export function createPluginAppearanceSource(
  system: PluginAppearanceSystem,
  options: {
    readonly account?: () => string | undefined;
    readonly digest?: (
      rootPath: string,
      contribution: PluginAppearanceContribution,
    ) => Promise<string>;
  } = {},
): PluginAppearanceSource {
  const digest = options.digest ?? computePluginAppearanceDigest;
  let memo = new Map<string, Promise<string>>();
  return {
    async listPluginAppearance() {
      const accountId = options.account?.();
      const snapshot = system.currentSnapshot;
      const [officialStates, installedLocal] = await Promise.all([
        system.listOfficialPluginStates({ requireComplete: true }),
        system.refreshLocalPluginsForMarketplace({ reuseCached: true }),
      ]);
      const candidates = uniqueByPluginKey([
        ...officialCandidates(officialStates, snapshot),
        ...localCandidates(snapshot),
      ]);
      const nextMemo = new Map<string, Promise<string>>();
      const entries = await Promise.all(
        candidates.map(async (candidate): Promise<PluginAppearanceEntry | undefined> => {
          const key = `${candidate.rootPath}\0${candidate.packageIdentity}`;
          const pending = memo.get(key) ?? digest(candidate.rootPath, candidate.contribution);
          nextMemo.set(key, pending);
          let contentDigest: string;
          try {
            contentDigest = await pending;
          } catch {
            // A package that changed or vanished while hashed is left out of this list; the next
            // snapshot publication lists it again.
            nextMemo.delete(key);
            return undefined;
          }
          return {
            pluginKey: candidate.pluginKey,
            pluginName: candidate.pluginName,
            ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
            source: candidate.source,
            enabled: candidate.enabled,
            rootPath: candidate.rootPath,
            contentDigest,
            contribution: candidate.contribution,
          };
        }),
      );
      memo = nextMemo;
      // Missing sources may have a different manifest name than their registry id.
      // Without a complete inventory, omit cleanup evidence rather than guessing those names.
      const canReconcileMiniApps =
        installedLocal.localScanComplete === true &&
        !installedLocal.localPlugins.some((entry) => entry.unavailableReason === 'SOURCE_MISSING');
      return {
        revision: snapshotRevisionNumber(snapshot.revision),
        ...(accountId && options.account?.() === accountId ? { accountId } : {}),
        entries: entries.filter((entry): entry is PluginAppearanceEntry => entry !== undefined),
        installedPluginKeys: installedPluginKeys(officialStates, installedLocal),
        ...(canReconcileMiniApps
          ? { installedMiniAppIds: installedMiniAppIds(officialStates, installedLocal) }
          : {}),
        publishedPluginKeys: installedPluginKeys(officialStates, snapshot),
      };
    },
  };
}

/**
 * Appearance identity: `<name>@<marketplace>`, the same key a PluginId has, so two installs that
 * only share a manifest name (one per marketplace) never share selections, settings, the pet
 * notice or a cache directory.
 */
function pluginAppearanceKey(id: PluginId): string {
  return pluginIdKey(id);
}

/** Every installed plugin, whether or not its appearance can be read right now. */
function installedPluginKeys(
  states: readonly OfficialPluginLocalState[],
  snapshot: PluginSnapshot,
): string[] {
  return [
    ...new Set([
      ...states
        .filter(({ installation }) => installation.installed)
        .map(({ installation }) =>
          pluginAppearanceKey({
            name: installation.name,
            marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
          }),
        ),
      ...snapshot.localPlugins.map((projection) => pluginAppearanceKey(projection.id)),
    ]),
  ];
}

function installedMiniAppIds(
  states: readonly OfficialPluginLocalState[],
  snapshot: PluginSnapshot,
): string[] {
  const ids = new Set<string>();
  for (const { installation, plugin } of states) {
    if (!installation.installed) continue;
    // A temporarily unreadable official package is not proof of uninstallation.
    if (!plugin) ids.add(installation.name);
    else if (plugin.miniapp) ids.add(plugin.name);
  }
  for (const entry of snapshot.localPlugins) {
    const plugin = entry.authoredPlugin ?? entry.plugin;
    if (plugin.miniapp) ids.add(plugin.name);
  }
  return [...ids];
}

function officialCandidates(
  states: readonly OfficialPluginLocalState[],
  snapshot: PluginSnapshot,
): AppearanceCandidate[] {
  const effective = new Set(
    snapshot.enabledPlugins
      .filter((plugin) => plugin.source === 'OFFICIAL')
      .map((plugin) => plugin.name),
  );
  return states.flatMap(({ installation, plugin }) => {
    if (!plugin?.appearance) return [];
    return [
      {
        pluginKey: pluginAppearanceKey({
          name: plugin.name,
          marketplace: OFFICIAL_PLUGIN_MARKETPLACE,
        }),
        pluginName: plugin.name,
        ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
        source: plugin.source,
        enabled: installation.enabled && effective.has(plugin.name),
        rootPath: plugin.rootPath,
        // Official packages live in content-addressed cache directories.
        packageIdentity: 'official',
        contribution: plugin.appearance,
      },
    ];
  });
}

function localCandidates(snapshot: PluginSnapshot): AppearanceCandidate[] {
  return snapshot.localPlugins.flatMap((projection) => {
    const appearance = projection.plugin.appearance;
    if (!appearance) return [];
    return [
      {
        pluginKey: pluginAppearanceKey(projection.id),
        pluginName: projection.name,
        ...(projection.displayName ? { displayName: projection.displayName } : {}),
        source: projection.source,
        enabled: isEffectiveLocalPlugin(projection),
        rootPath: projection.rootPath,
        packageIdentity: projection.contentDigest,
        contribution: appearance,
      },
    ];
  });
}

/** Same-name installs share a key; the enabled one, else the first, represents it. */
function uniqueByPluginKey(candidates: readonly AppearanceCandidate[]): AppearanceCandidate[] {
  const byKey = new Map<string, AppearanceCandidate>();
  for (const candidate of candidates) {
    const existing = byKey.get(candidate.pluginKey);
    if (!existing || (!existing.enabled && candidate.enabled)) {
      byKey.set(candidate.pluginKey, candidate);
    }
  }
  return [...byKey.values()];
}

function snapshotRevisionNumber(revision: string): number {
  const match = /(\d+)$/u.exec(revision);
  return match ? Number(match[1]) : 0;
}

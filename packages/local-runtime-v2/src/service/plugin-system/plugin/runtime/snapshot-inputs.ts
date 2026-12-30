import { MAC_APPS_MARKETPLACE } from '@mavis/shared/plugin-id';
import { supportsMacApps } from '../local/mac-app-roots.js';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { pluginMcpNameKey } from '@mavis/mcp';
import { pluginIdKey } from '@mavis/shared';

import type { PluginSnapshotBuildInputs, PluginSnapshotBuildOptions } from '../../contracts.js';
import type { PluginMcpInventorySeed } from '../../mcp/runtime.js';
import type { PluginPackageStorage } from './package-storage.js';
import type {
  OfficialPluginInstallationRecord,
  PluginRepositoryScope,
  SqlitePluginRepository,
} from './repository.js';
import type { PluginCapabilityReservations, PluginSnapshot } from './snapshot-builder.js';
import { PluginSnapshotBuilder } from './snapshot-builder.js';

interface ReadSnapshotInputsOptions {
  readonly packageStorage: PluginPackageStorage;
  readonly repository: SqlitePluginRepository;
  readonly listReservations: () => Promise<PluginCapabilityReservations>;
  readonly desiredSnapshot: PluginSnapshot;
  readonly scope: PluginRepositoryScope | undefined;
  readonly pruneMissingLocalPlugins: boolean;
  readonly buildOptions: PluginSnapshotBuildOptions;
}

export function readOfficialPluginInstallations(
  repository: SqlitePluginRepository,
  scope: PluginRepositoryScope | undefined,
): readonly OfficialPluginInstallationRecord[] {
  if (!scope) return [];
  return repository.loadOfficialState(scope)?.installations ?? [];
}

export function readDisabledOfficialNames(
  repository: SqlitePluginRepository,
  scope: PluginRepositoryScope | undefined,
): ReadonlySet<string> {
  return new Set(
    readOfficialPluginInstallations(repository, scope)
      .filter((item) => !item.enabled)
      .map((item) => item.name),
  );
}

export interface LocalPluginScanStatus {
  /** Only a complete scan can establish that an absent Mini App was uninstalled. */
  readonly localScanComplete?: boolean;
}

async function readLocalPackages(input: ReadSnapshotInputsOptions) {
  const scanned = await input.packageStorage.scanLocalPackagesWithStatus();
  const localPackages = scanned.packages.filter(
    (entry) => !input.buildOptions.excludedLocalRoots?.has(entry.plugin.rootPath),
  );
  const scannedRoots = new Set(localPackages.map((entry) => entry.plugin.rootPath));
  // An unlinked folder still exists, so only a registered linked root keeps its last good copy.
  const linkedRoots = input.desiredSnapshot.localPlugins.some(
    (previous) => previous.ownership === 'linked',
  )
    ? new Set(await input.packageStorage.listLinkedRoots())
    : new Set<string>();
  for (const previous of input.desiredSnapshot.localPlugins) {
    if (
      scannedRoots.has(previous.rootPath) ||
      input.buildOptions.excludedLocalRoots?.has(previous.rootPath) ||
      (previous.ownership === 'linked' && !linkedRoots.has(previous.rootPath)) ||
      !(await isExistingLocalPluginDirectory(previous.rootPath))
    ) {
      continue;
    }
    localPackages.push(lastGoodLocalPackage(previous));
    scannedRoots.add(previous.rootPath);
  }
  if (input.pruneMissingLocalPlugins && scanned.complete) {
    input.repository.pruneMissingLocalPlugins(scannedRoots);
    await pruneRemovedLocalMiniAppPermissions(input, localPackages);
  }
  return { localPackages, localScanComplete: scanned.complete };
}

/** Reads package state while retaining a last-good local package during partial writes. */
export async function readPluginSnapshotInputs(
  input: ReadSnapshotInputsOptions,
): Promise<PluginSnapshotBuildInputs & LocalPluginScanStatus> {
  const { localPackages, localScanComplete } = await readLocalPackages(input);
  const [officialPackages, reservations] = await Promise.all([
    input.buildOptions.officialState
      ? input.packageStorage.restoreOfficialPackagesFromState(input.buildOptions.officialState)
      : input.packageStorage.restoreOfficialPackages(input.scope),
    input.listReservations(),
  ]);
  return {
    localScanComplete,
    officialPackages,
    localPackages: localPackages.filter(
      (entry) => entry.id?.marketplace !== MAC_APPS_MARKETPLACE || supportsMacApps(),
    ),
    reservations,
  };
}

export function buildPluginSnapshotFromInputs(input: {
  readonly builder: PluginSnapshotBuilder;
  readonly snapshotInputs: PluginSnapshotBuildInputs;
  readonly buildOptions: PluginSnapshotBuildOptions;
  readonly isLocalEnabled: (root: string) => boolean;
}): PluginSnapshot {
  return input.builder.build({
    revision: 'plugin-snapshot-candidate',
    officialPackages: input.snapshotInputs.officialPackages,
    localPackages: input.snapshotInputs.localPackages.filter(
      (entry) => !input.buildOptions.excludedLocalRoots?.has(entry.plugin.rootPath),
    ),
    isLocalEnabled: (root) =>
      input.buildOptions.localEnabledOverrides?.get(root) ?? input.isLocalEnabled(root),
    reservations: input.snapshotInputs.reservations,
  });
}

export function buildPluginMarketplaceSnapshot(input: {
  readonly builder: PluginSnapshotBuilder;
  readonly revision: string;
  readonly snapshotInputs: PluginSnapshotBuildInputs & LocalPluginScanStatus;
  readonly isLocalEnabled: (root: string) => boolean;
}): PluginSnapshot & LocalPluginScanStatus {
  return {
    ...input.builder.build({
      revision: input.revision,
      officialPackages: input.snapshotInputs.officialPackages,
      localPackages: input.snapshotInputs.localPackages,
      isLocalEnabled: input.isLocalEnabled,
      reservations: input.snapshotInputs.reservations,
    }),
    localScanComplete: input.snapshotInputs.localScanComplete === true,
  };
}

export function buildCustomOnlySnapshot(input: {
  readonly builder: PluginSnapshotBuilder;
  readonly revision: string;
  readonly source: PluginSnapshot;
  readonly isLocalEnabled: (root: string) => boolean;
  readonly reservations: PluginCapabilityReservations;
}): { readonly snapshot: PluginSnapshot; readonly inputs: PluginSnapshotBuildInputs } {
  const inputs: PluginSnapshotBuildInputs = {
    officialPackages: [],
    localPackages: input.source.localPlugins.map(lastGoodLocalPackage),
    reservations: input.reservations,
  };
  const snapshot = input.builder.build({
    revision: input.revision,
    officialPackages: inputs.officialPackages,
    localPackages: inputs.localPackages,
    isLocalEnabled: input.isLocalEnabled,
    reservations: inputs.reservations,
  });
  return { snapshot, inputs };
}

export function localSnapshotInventory(
  snapshot: PluginSnapshot,
  inventory: readonly PluginMcpInventorySeed[] | undefined,
): readonly PluginMcpInventorySeed[] | undefined {
  if (!inventory) return undefined;
  const serverNames = new Set(
    snapshot.mcpServers.map((entry) =>
      pluginMcpNameKey(entry.source, entry.pluginName, entry.server.name),
    ),
  );
  return inventory.filter((entry) => serverNames.has(entry.serverName));
}

/**
 * Manifest names whose effective Plugin stops being effective when `next`
 * replaces `current`: it was removed or disabled, or another PluginId took the
 * name over. Shadowed copies are never effective, so changing them is silent.
 * An effective Plugin keeps its PluginId across updates, including official
 * updates that move it to a new content-addressed cache root.
 */
export function deactivatedPluginNames(
  current: PluginSnapshot,
  next: PluginSnapshot,
): readonly string[] {
  const nextOwners = new Map(
    next.enabledPlugins.map((plugin) => [nameKey(plugin.name), pluginIdKey(plugin.id)]),
  );
  return current.enabledPlugins
    .filter((plugin) => nextOwners.get(nameKey(plugin.name)) !== pluginIdKey(plugin.id))
    .map((plugin) => plugin.name);
}

function nameKey(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/** Rebuilds from the authored package so each build re-applies the engines gate. */
function lastGoodLocalPackage(
  projection: PluginSnapshot['localPlugins'][number],
): PluginSnapshotBuildInputs['localPackages'][number] &
  Pick<typeof projection, 'id' | 'ownership'> {
  return {
    plugin: projection.authoredPlugin ?? projection.plugin,
    contentDigest: projection.contentDigest,
    id: projection.id,
    ownership: projection.ownership,
    ...(projection.unavailableReason === 'SOURCE_MISSING'
      ? { unavailableReason: projection.unavailableReason }
      : {}),
  };
}

/**
 * Clears local grants only once the plugin directory is gone. A package that exists but no
 * longer reads (a manifest the Agent broke, a field this Host does not know) keeps them, so
 * fixing it does not silently re-enable what the user switched off.
 */
async function pruneRemovedLocalMiniAppPermissions(
  input: ReadSnapshotInputsOptions,
  localPackages: readonly { readonly plugin: { readonly name: string } }[],
): Promise<void> {
  const scannedNames = new Set(localPackages.map(({ plugin }) => plugin.name));
  for (const pluginId of input.repository.listLocalMiniAppGrantOwners()) {
    if (scannedNames.has(pluginId)) continue;
    const root = input.packageStorage.localPluginRoot(pluginId);
    if (path.basename(root) === pluginId && (await isExistingLocalPluginDirectory(root))) continue;
    input.repository.deleteMiniAppGrants(pluginId, 'local');
  }
}

async function isExistingLocalPluginDirectory(rootPath: string): Promise<boolean> {
  try {
    const stat = await lstat(rootPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

import type { PluginId } from '@mavis/shared';

import type { ReadPluginPackage } from '../package/types.js';

/**
 * The PluginSystem's install surface for packages that do not come from the
 * official Registry. Git import and marketplace installs both produce a
 * {@link PreparedPluginPackage} or a link registration; this surface accepts
 * them through the same snapshot publication as every other local mutation.
 * Callers never touch package storage or publication directly.
 */
export interface LocalPluginInstaller {
  /**
   * Accepts a staged package as an owned LOCAL Plugin. With `replacing`, the
   * installed Plugin of the same id is swapped in one publication and keeps
   * its enabled state; a failure restores the previous copy.
   */
  acceptOwned(
    prepared: PreparedPluginPackage,
    options: { readonly id: PluginId; readonly replacing?: boolean },
  ): Promise<InstalledLocalPlugin>;
  /**
   * Registers a linked LOCAL Plugin whose files stay at `rootPath`. The
   * PluginSystem reads them in place and never writes to that directory.
   */
  link(input: {
    readonly id: PluginId;
    readonly rootPath: string;
    readonly manifest?: DeclaredPluginManifest;
  }): Promise<InstalledLocalPlugin>;
  /**
   * Owned Plugins are deleted; linked Plugins only lose their registration.
   * Returns false when the id is not installed.
   */
  uninstall(id: PluginId): Promise<boolean>;
  listInstalled(): Promise<readonly InstalledLocalPlugin[]>;
}

/** A package staged under `${dataDir}/v2/plugin-import`, accepted by rename. */
export interface PreparedPluginPackage {
  readonly stagingRoot: string;
  readonly plugin: ReadPluginPackage;
  discard(): Promise<void>;
}

/**
 * Compatible-format (Claude Code `plugin.json`) manifest fields supplied by a
 * marketplace entry for a Plugin directory that has no manifest of its own.
 * The entry is the manifest (Claude Code marketplace semantics).
 */
export type DeclaredPluginManifest = Readonly<Record<string, unknown>>;

export type InstalledPluginOwnership = 'owned' | 'linked';

export interface InstalledLocalPlugin {
  readonly id: PluginId;
  readonly ownership: InstalledPluginOwnership;
  readonly rootPath: string;
  /** Runtime name; another enabled Plugin with the same manifest name may hold it. */
  readonly manifestName: string;
  readonly version?: string;
  /** Empty when a linked root cannot be read. */
  readonly contentDigest: string;
  readonly enabled: boolean;
  /** `SOURCE_MISSING` when a linked root no longer exists or cannot be read. */
  readonly unavailableReason?: 'SOURCE_MISSING';
}

import { constants, type Stats } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import { PLUGIN_APPEARANCE_DECLARATION_PATH } from '@mavis/shared/plugin-appearance';
import { validatePluginAppearanceDeclaration } from '@mavis/shared/plugin-appearance-validation';

import { PluginSystemError } from '../../errors.js';
import type {
  DeclaredPluginManifest,
  PreparedPluginPackage,
} from '../local/local-plugin-install.js';
import { readCompatiblePluginPackage } from '../package/compatibility-reader.js';
import { PLUGIN_PACKAGE_V1_LIMITS } from '../package/package-contract.js';
import {
  hasSupportedCapability,
  pluginPackageSizeLimits,
  readImportedPluginPackage,
} from '../package/package-readers.js';
import type { ReadPluginPackage } from '../package/types.js';
import { checkout } from '../source/git-checkout.js';
import { authoredPluginVersion, normalizeRepositoryPath } from '../source/git-remote.js';
import { COMPATIBLE_PLUGIN_DIRECTORY, type CatalogEntry, type EntrySource } from './catalog.js';
import { MarketplaceErrorCode, marketplaceError, normalizeMarketplaceError } from './errors.js';

/** Manifests the package readers recognize besides a root Agent Plugins `plugin.json`. */
const VENDOR_MANIFESTS = [
  '.minimax-plugin/plugin.json',
  `${COMPATIBLE_PLUGIN_DIRECTORY}/plugin.json`,
  '.codex-plugin/plugin.json',
] as const;
const MANIFEST_SPARSE_PATHS = [
  '.minimax-plugin',
  COMPATIBLE_PLUGIN_DIRECTORY,
  '.codex-plugin',
  'plugin.json',
];
const SYNTHESIZED_MANIFEST = [COMPATIBLE_PLUGIN_DIRECTORY, 'plugin.json'] as const;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface ManifestProbe {
  /** True for a vendor directory manifest (MiniMax, Claude Code, Codex); false for a root `plugin.json`. */
  readonly vendor: boolean;
  /** Undefined when the file is not a readable JSON object. */
  readonly value?: Readonly<Record<string, unknown>>;
}

export interface EntryLocation {
  /** Canonical directory, always inside the marketplace root. */
  readonly directory: string;
  /** Repository-relative path (`''` is the marketplace root). */
  readonly relativePath: string;
}

/** How a relative entry would install from its marketplace root. */
export interface RelativeEntryState {
  readonly location?: EntryLocation;
  readonly manifest?: ManifestProbe;
  /**
   * Root entry listing its Skills: only the listed paths form the package, so
   * entries that split one repository do not each load all of its Skills.
   */
  readonly assembled: boolean;
  readonly unavailableReason?: 'SOURCE_MISSING' | 'MANIFEST_CONFLICT';
}

type RelativeSource = Extract<EntrySource, { kind: 'relative' }>;
type GitSource = Extract<EntrySource, { kind: 'git' }>;

export async function inspectRelativeEntry(
  root: string,
  entry: CatalogEntry,
  source: RelativeSource,
): Promise<RelativeEntryState> {
  const location = await locateEntry(root, source);
  if (!location) return { assembled: false, unavailableReason: 'SOURCE_MISSING' };
  const manifest = await probeManifest(location.directory);
  // strict:false makes the entry the whole definition; a manifest that also
  // declares components is ambiguous (Claude Code rejects it the same way).
  if (manifest && !entry.strict && hasComponents(entry)) {
    return { location, manifest, assembled: false, unavailableReason: 'MANIFEST_CONFLICT' };
  }
  const assembled = location.relativePath === '' && !manifest?.vendor && declaresSkills(entry);
  return { location, ...(manifest ? { manifest } : {}), assembled };
}

export async function probeManifest(directory: string): Promise<ManifestProbe | undefined> {
  for (const file of VENDOR_MANIFESTS) {
    const probe = await readManifestFile(directory, file, true);
    if (probe) return probe;
  }
  return readManifestFile(directory, 'plugin.json', false);
}

export function manifestVersion(probe: ManifestProbe | undefined): string | undefined {
  const version = probe?.value?.version;
  return typeof version === 'string' && version.trim() ? version.trim() : undefined;
}

/** `dependencies` of a manifest as written: strings, or objects with a `name`. */
export function manifestDependencies(probe: ManifestProbe | undefined): string[] {
  const value = probe?.value?.dependencies;
  if (!Array.isArray(value)) return [];
  return value
    .map((item: unknown) => (isRecord(item) ? item.name : item))
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());
}

/** Paths an entry's component fields point at, relative to the entry directory. */
export function declaredComponentPaths(entry: CatalogEntry): string[] {
  const paths = Object.values(entry.manifestFields).flatMap((value) =>
    (Array.isArray(value) ? value : [value]).filter(
      (item): item is string => typeof item === 'string',
    ),
  );
  return [
    ...new Set(
      paths
        .map((item) => normalizeRepositoryPath(item))
        .filter((item): item is string => item !== undefined),
    ),
  ];
}

/**
 * The entry as a compatible-format manifest (the entry is the manifest), named
 * after the entry. A directory that is a single Skill loads as `skills: ["./"]`.
 */
function synthesizeManifest(entry: CatalogEntry, singleSkill: boolean): DeclaredPluginManifest {
  const version = authoredPluginVersion(entry.version);
  return {
    name: entry.name,
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    ...(version ? { version } : {}),
    ...(entry.author ? { author: { name: entry.author } } : {}),
    ...(entry.homepage ? { homepage: entry.homepage } : {}),
    ...(entry.dependencies.length > 0 ? { dependencies: [...entry.dependencies] } : {}),
    ...entry.manifestFields,
    ...(singleSkill && entry.manifestFields.skills === undefined ? { skills: ['./'] } : {}),
  };
}

/**
 * Turns catalog entries into packages: owned copies staged under
 * `${dataDir}/v2/plugin-import`, read-only previews, or link inputs.
 */
export class EntryMaterializer {
  private readonly importRoot: string;
  private readonly inFlightPreviews = new Map<string, Promise<ReadPluginPackage | undefined>>();

  constructor(private readonly dataDir: string) {
    this.importRoot = path.join(dataDir, 'v2', 'plugin-import');
  }

  /** Copies a relative entry out of its marketplace root (never in place). */
  async fromCatalogRoot(
    entry: CatalogEntry,
    state: RelativeEntryState,
  ): Promise<PreparedPluginPackage> {
    const location = requireInstallable(state);
    const staging = await this.createStaging();
    try {
      await copyEntry(location.directory, entry, state.assembled, staging.root);
      return await this.prepare(staging.root, entry, state.manifest, staging.discard);
    } catch (error) {
      await staging.discard();
      throw normalizeMarketplaceError(error);
    }
  }

  /** Checks out a Git-sourced entry; `version` falls back to the commit. */
  async fromGit(
    entry: CatalogEntry,
    source: GitSource,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly prepared: PreparedPluginPackage; readonly commitSha: string }> {
    const checkedOut = await this.checkoutGitSource(entry, source, options.signal);
    try {
      const canonicalRoot = await realpath(checkedOut.root);
      const canonicalSelected = await realpath(checkedOut.path);
      if (!isInside(canonicalRoot, canonicalSelected)) {
        throw unavailable('SOURCE_MISSING');
      }
      const manifest = await probeManifest(canonicalSelected);
      if (manifest && !entry.strict && hasComponents(entry)) throw unavailable('MANIFEST_CONFLICT');
      const assembled = !source.subPath && !manifest?.vendor && declaresSkills(entry);
      // Always materialize through copyEntry so symlinks, special files, and .git
      // metadata are stripped before any manifest synthesis or preview read.
      const stagingRoot = path.join(path.dirname(checkedOut.root), 'plugin');
      await copyEntry(canonicalSelected, entry, assembled, stagingRoot);
      const prepared = await this.prepare(stagingRoot, entry, manifest, checkedOut.discard);
      return { prepared, commitSha: checkedOut.commitSha };
    } catch (error) {
      await checkedOut.discard();
      throw normalizeMarketplaceError(error);
    }
  }

  private async checkoutGitSource(
    entry: CatalogEntry,
    source: GitSource,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof checkout>>> {
    try {
      return await checkout(source.remote, {
        stagingParent: this.importRoot,
        ...(source.sha ? { sha: source.sha } : { ref: source.ref }),
        subPath: source.subPath,
        sparsePaths: gitSparsePaths(entry, source),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw normalizeMarketplaceError(error);
    }
  }

  /** The package as it would install; undefined when it cannot be read. */
  async preview(
    entry: CatalogEntry,
    state: RelativeEntryState,
  ): Promise<ReadPluginPackage | undefined> {
    if (!state.location || state.unavailableReason) return undefined;
    try {
      if (state.assembled) return await this.previewAssembled(entry, state.location);
      return await readInPlace(state.location.directory, entry, state.manifest, this.dataDir);
    } catch {
      return undefined;
    }
  }

  /**
   * Reads a cached preview of an external Git-sourced entry, or shallow-clones
   * it on demand when `allowNetwork` is true (detail view before install).
   */
  async previewFromGit(
    entry: CatalogEntry,
    source: GitSource,
    cacheDirectory: string,
    options: {
      readonly allowNetwork: boolean;
      readonly publishCache?: (publish: () => Promise<void>) => Promise<boolean>;
    },
  ): Promise<ReadPluginPackage | undefined> {
    const cachedRoot = path.join(cacheDirectory, 'plugin');
    const cached = await this.readCachedPreview(cachedRoot);
    if (cached || !options.allowNetwork) return cached;
    const existing = this.inFlightPreviews.get(cacheDirectory);
    if (existing) return existing;
    const run = this.populateGitPreview(entry, source, cacheDirectory, options.publishCache);
    this.inFlightPreviews.set(cacheDirectory, run);
    try {
      return await run;
    } finally {
      if (this.inFlightPreviews.get(cacheDirectory) === run) {
        this.inFlightPreviews.delete(cacheDirectory);
      }
    }
  }

  private async populateGitPreview(
    entry: CatalogEntry,
    source: GitSource,
    cacheDirectory: string,
    publishCache?: (publish: () => Promise<void>) => Promise<boolean>,
  ): Promise<ReadPluginPackage | undefined> {
    const cachedRoot = path.join(cacheDirectory, 'plugin');
    try {
      const { prepared } = await this.fromGit(entry, source);
      try {
        const writeToCache = async () => {
          await mkdir(cacheDirectory, { recursive: true });
          const pendingRoot = `${cachedRoot}.${String(process.pid)}-${String(Date.now())}`;
          await rename(prepared.stagingRoot, pendingRoot);
          await rm(cachedRoot, { recursive: true, force: true, maxRetries: 3 });
          await rename(pendingRoot, cachedRoot);
        };
        const published = publishCache
          ? await publishCache(writeToCache)
          : (await writeToCache(), true);
        if (!published) return undefined;
      } finally {
        await prepared.discard();
      }
      return await this.readCachedPreview(cachedRoot);
    } catch {
      return undefined;
    }
  }

  private async readCachedPreview(directory: string): Promise<ReadPluginPackage | undefined> {
    if (!(await statOrUndefined(directory))?.isDirectory()) return undefined;
    try {
      const plugin = await readImportedPluginPackage(directory, {
        dataDir: this.dataDir,
        createPluginData: false,
      });
      return hasSupportedCapability(plugin) ? plugin : undefined;
    } catch {
      return undefined;
    }
  }

  /** Link registration for a folder entry; the folder is never written. */
  async linkInput(
    entry: CatalogEntry,
    state: RelativeEntryState,
  ): Promise<{ readonly rootPath: string; readonly manifest?: DeclaredPluginManifest }> {
    const location = requireInstallable(state);
    if (state.manifest?.vendor) return { rootPath: location.directory };
    const manifest = synthesizeManifest(entry, await isSingleSkill(location.directory));
    return { rootPath: location.directory, manifest };
  }

  private async previewAssembled(
    entry: CatalogEntry,
    location: EntryLocation,
  ): Promise<ReadPluginPackage> {
    const staging = await this.createStaging();
    try {
      await copyEntry(location.directory, entry, true, staging.root);
      await writeSynthesizedManifest(staging.root, entry);
      return await readImportedPluginPackage(staging.root, {
        dataDir: this.dataDir,
        createPluginData: false,
      });
    } finally {
      await staging.discard();
    }
  }

  private async prepare(
    stagingRoot: string,
    entry: CatalogEntry,
    manifest: ManifestProbe | undefined,
    discard: () => Promise<void>,
  ): Promise<PreparedPluginPackage> {
    if (!manifest?.vendor) await writeSynthesizedManifest(stagingRoot, entry);
    const plugin = await readImportedPluginPackage(stagingRoot, {
      dataDir: this.dataDir,
      createPluginData: false,
    });
    if (!hasSupportedCapability(plugin)) {
      throw new PluginSystemError(
        'PLUGIN_NO_SUPPORTED_CAPABILITY',
        'Plugin contains no valid App, Skill, MCP, Hook, Agent, or Mini App capability',
      );
    }
    return { stagingRoot, plugin, discard };
  }

  private async createStaging(): Promise<{ readonly root: string; discard(): Promise<void> }> {
    await mkdir(this.importRoot, { recursive: true });
    const temporary = await mkdtemp(path.join(this.importRoot, 'marketplace-'));
    let active = true;
    return {
      root: path.join(temporary, 'plugin'),
      discard: async () => {
        if (!active) return;
        active = false;
        await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
      },
    };
  }
}

async function readInPlace(
  directory: string,
  entry: CatalogEntry,
  manifest: ManifestProbe | undefined,
  dataDir: string,
): Promise<ReadPluginPackage> {
  if (manifest) {
    try {
      return await readImportedPluginPackage(directory, { dataDir, createPluginData: false });
    } catch (error) {
      // A root plugin.json the Agent Plugins reader rejects still installs with the entry manifest.
      if (manifest.vendor) throw error;
    }
  }
  return readCompatiblePluginPackage(directory, {
    declaredManifest: synthesizeManifest(entry, await isSingleSkill(directory)),
  });
}

async function ensureSafeManifestParent(canonicalRoot: string, parent: string): Promise<void> {
  const existingParent = await statOrUndefined(parent);
  if (existingParent && (existingParent.isSymbolicLink() || !existingParent.isDirectory())) {
    throw new PluginSystemError(
      'INVALID_PLUGIN_PACKAGE',
      'Synthesized manifest directory must be a regular directory inside the package',
    );
  }
  await mkdir(parent, { recursive: true });
  const parentStats = await lstat(parent);
  if (parentStats.isSymbolicLink() || !isInside(canonicalRoot, await realpath(parent))) {
    throw new PluginSystemError(
      'INVALID_PLUGIN_PACKAGE',
      'Synthesized manifest directory escapes the package root',
    );
  }
}

async function ensureSafeManifestFile(canonicalRoot: string, file: string): Promise<void> {
  const existingFile = await statOrUndefined(file);
  if (!existingFile) return;
  if (
    existingFile.isSymbolicLink() ||
    !existingFile.isFile() ||
    !isInside(canonicalRoot, await realpath(file))
  ) {
    throw new PluginSystemError(
      'INVALID_PLUGIN_PACKAGE',
      'Synthesized manifest target must be a regular file inside the package',
    );
  }
}

/** @internal Exported for direct symlink-containment regression tests. */
export async function writeSynthesizedManifest(root: string, entry: CatalogEntry): Promise<void> {
  const canonicalRoot = await realpath(root);
  const file = path.join(canonicalRoot, ...SYNTHESIZED_MANIFEST);
  await ensureSafeManifestParent(canonicalRoot, path.dirname(file));
  await ensureSafeManifestFile(canonicalRoot, file);
  const manifest = synthesizeManifest(entry, await isSingleSkill(canonicalRoot));
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(file, flags, 0o644);
  try {
    await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
}

async function locateEntry(
  root: string,
  source: RelativeSource,
): Promise<EntryLocation | undefined> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    return undefined;
  }
  for (const candidate of [source.path, source.fallbackPath]) {
    if (candidate === undefined) continue;
    const directory = await containedDirectory(canonicalRoot, candidate);
    if (directory) return { directory, relativePath: candidate };
  }
  return undefined;
}

// realpath first: a symlinked directory must not reach outside the marketplace.
async function containedDirectory(root: string, relativePath: string): Promise<string | undefined> {
  try {
    const resolved = await realpath(path.join(root, ...relativePath.split('/').filter(Boolean)));
    return isInside(root, resolved) && (await stat(resolved)).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function readManifestFile(
  directory: string,
  relativePath: string,
  vendor: boolean,
  maxBytes = MAX_MANIFEST_BYTES,
): Promise<ManifestProbe | undefined> {
  const file = path.join(directory, ...relativePath.split('/'));
  try {
    const stats = await lstat(file);
    if (!stats.isFile()) return undefined;
    // A symlinked manifest directory must not expose a file outside the Plugin.
    if (!isInside(await realpath(directory), await realpath(file))) return undefined;
    if (stats.size > maxBytes) return { vendor };
    const value: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/u, ''));
    return isRecord(value) ? { vendor, value } : { vendor };
  } catch (error) {
    return isMissing(error) ? undefined : { vendor };
  }
}

async function hasValidAppearanceDeclaration(directory: string): Promise<boolean> {
  const manifest = await readManifestFile(
    directory,
    '.minimax-plugin/plugin.json',
    true,
    PLUGIN_PACKAGE_V1_LIMITS.maxFileBytes,
  );
  if (manifest?.value?.appearance !== PLUGIN_APPEARANCE_DECLARATION_PATH) return false;
  const declaration = await readManifestFile(
    directory,
    PLUGIN_APPEARANCE_DECLARATION_PATH,
    true,
    PLUGIN_PACKAGE_V1_LIMITS.maxFileBytes,
  );
  if (!declaration?.value) return false;
  return (
    validatePluginAppearanceDeclaration(declaration.value, { files: {}, directories: {} })
      .contribution !== undefined
  );
}

async function copyEntry(
  source: string,
  entry: CatalogEntry,
  assembled: boolean,
  target: string,
): Promise<void> {
  const appearanceDeclarationValid = (await hasValidAppearanceDeclaration(source)) || undefined;
  const sizeLimits = pluginPackageSizeLimits({ appearanceDeclarationValid });
  const budget: CopyBudget = {
    files: 0,
    bytes: 0,
    maxFileBytes: sizeLimits?.maxFileBytes ?? PLUGIN_PACKAGE_V1_LIMITS.maxFileBytes,
    maxTotalBytes: sizeLimits?.maxTotalBytes ?? PLUGIN_PACKAGE_V1_LIMITS.maxTotalBytes,
  };
  const paths = declaredComponentPaths(entry);
  if (!assembled || paths.includes('')) {
    await copyTree(source, target, budget);
    return;
  }
  await mkdir(target, { recursive: true });
  for (const relativePath of paths) {
    await copyDeclaredPath(source, relativePath, target, budget);
  }
}

async function copyDeclaredPath(
  root: string,
  relativePath: string,
  target: string,
  budget: CopyBudget,
): Promise<void> {
  const segments = relativePath.split('/');
  const from = path.join(root, ...segments);
  try {
    if (!isInside(root, await realpath(from))) return;
  } catch {
    // A missing declared path is reported by the package reader.
    return;
  }
  const to = path.join(target, ...segments);
  const stats = await lstat(from);
  if (stats.isDirectory()) await copyTree(from, to, budget);
  else if (stats.isFile()) {
    await mkdir(path.dirname(to), { recursive: true });
    await copyBoundedFile(from, to, stats.size, budget);
  }
}

interface CopyBudget {
  files: number;
  bytes: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

// Regular files and directories only: symlinks and special files are skipped,
// as in GitHub archive imports, and Git metadata never enters a package.
async function copyTree(source: string, target: string, budget: CopyBudget): Promise<void> {
  await mkdir(target, { recursive: true });
  for (const child of await readdir(source, { withFileTypes: true })) {
    if (child.name === '.git') continue;
    const from = path.join(source, child.name);
    const to = path.join(target, child.name);
    if (child.isDirectory()) await copyTree(from, to, budget);
    else if (child.isFile()) await copyBoundedFile(from, to, (await lstat(from)).size, budget);
  }
}

async function copyBoundedFile(
  from: string,
  to: string,
  size: number,
  budget: CopyBudget,
): Promise<void> {
  budget.files += 1;
  budget.bytes += size;
  if (size > budget.maxFileBytes) {
    throw new PluginSystemError('FILE_TOO_LARGE', 'Plugin file exceeds the file limit');
  }
  if (budget.files > PLUGIN_PACKAGE_V1_LIMITS.maxFiles) {
    throw new PluginSystemError('TOO_MANY_FILES', 'Plugin contains too many files');
  }
  if (budget.bytes > budget.maxTotalBytes) {
    throw new PluginSystemError('TOTAL_SIZE_LIMIT', 'Plugin exceeds package size limit');
  }
  await copyFile(from, to, constants.COPYFILE_EXCL);
}

function gitSparsePaths(entry: CatalogEntry, source: GitSource): string[] | undefined {
  if (source.subPath) return [source.subPath];
  const paths = declaredComponentPaths(entry);
  if (!declaresSkills(entry) || paths.includes('')) return undefined;
  return [...MANIFEST_SPARSE_PATHS, ...paths];
}

async function isSingleSkill(directory: string): Promise<boolean> {
  const [skillFile, skillsDirectory] = await Promise.all([
    statOrUndefined(path.join(directory, 'SKILL.md')),
    statOrUndefined(path.join(directory, 'skills')),
  ]);
  return Boolean(skillFile?.isFile()) && !skillsDirectory?.isDirectory();
}

async function statOrUndefined(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch {
    return undefined;
  }
}

function requireInstallable(state: RelativeEntryState): EntryLocation {
  if (state.unavailableReason) throw unavailable(state.unavailableReason);
  if (!state.location) throw unavailable('SOURCE_MISSING');
  return state.location;
}

function unavailable(reason: 'SOURCE_MISSING' | 'MANIFEST_CONFLICT'): PluginSystemError {
  return marketplaceError(
    MarketplaceErrorCode.ENTRY_UNAVAILABLE,
    'Entry cannot be installed',
    reason,
  );
}

function hasComponents(entry: CatalogEntry): boolean {
  return Object.keys(entry.manifestFields).length > 0;
}

function declaresSkills(entry: CatalogEntry): boolean {
  return entry.manifestFields.skills !== undefined;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

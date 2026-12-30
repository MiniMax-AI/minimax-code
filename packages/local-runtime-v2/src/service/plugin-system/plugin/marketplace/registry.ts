import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isBuiltInPluginMarketplace, isValidPluginMarketplaceName } from '@mavis/shared';

import { checkout, resolveRoute } from '../source/git-checkout.js';
import {
  GitRemote,
  isFullCommitSha,
  isSafeGitRef,
  normalizeRepositoryPath,
  sanitizeGitSourceInput,
  splitRouteTail,
} from '../source/git-remote.js';
import { CATALOG_DIRECTORIES, readCatalog, type Catalog } from './catalog.js';
import type { AddMarketplaceInput, MarketplaceSource } from './contracts.js';
import {
  errorCodeOf,
  MarketplaceErrorCode,
  marketplaceError,
  normalizeMarketplaceError,
} from './errors.js';
import { checkMarketplaceName } from './marketplace-name.js';

/** One user-added marketplace as persisted in `registry.json`. */
export interface StoredMarketplace {
  readonly name: string;
  readonly source: MarketplaceSource;
  /** Always false for folder marketplaces. */
  readonly autoUpdate: boolean;
  /** Snapshot directory id of a Git marketplace. */
  readonly snapshot?: string;
  readonly addedAtMs?: number;
  readonly lastSyncedAtMs?: number;
  readonly lastErrorCode?: string;
}

export type ResolvedMarketplaceSource =
  | {
      readonly kind: 'git';
      readonly remote: GitRemote;
      readonly ref?: string;
      readonly sparsePaths?: readonly string[];
      readonly autoUpdate?: boolean;
    }
  | { readonly kind: 'directory'; readonly path: string };

const SNAPSHOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Parses what a user typed: GitHub `owner/repo[@ref]`, an HTTPS / ssh /
 * scp-like / bare-host Git URL or browser page, or an absolute (or `~` / `file://`)
 * folder path. A browser route whose ref may contain `/` needs
 * `resolveMarketplaceSource`.
 *
 * @internal
 */
export function parseMarketplaceSource(input: AddMarketplaceInput): ResolvedMarketplaceSource {
  const value = sanitizeGitSourceInput(input.source);
  if (/^file:\/\//iu.test(value)) {
    return { kind: 'directory', path: parseFileUrlPath(value) };
  }
  const parsed = GitRemote.parse(value);
  if (parsed) {
    const routeRef = parsed.route ? splitRouteTail(parsed.route)?.ref : undefined;
    return gitMarketplaceSource(parsed.remote, input.ref?.trim() || parsed.ref || routeRef, input);
  }
  const folder = expandHome(value);
  if (!folder || !path.isAbsolute(folder)) {
    if (looksLikeRelativeFolderPath(value)) {
      throw marketplaceError(
        MarketplaceErrorCode.SOURCE_INVALID,
        'Local folder path must be absolute',
        'RELATIVE_PATH',
      );
    }
    throw sourceInvalid('Source must be a Git repository or an absolute folder path');
  }
  return { kind: 'directory', path: path.resolve(folder) };
}

function parseFileUrlPath(value: string): string {
  try {
    const resolved = fileURLToPath(value);
    if (path.isAbsolute(resolved)) return path.resolve(resolved);
  } catch {
    // Reported below with SOURCE_INVALID.
  }
  throw sourceInvalid('Source must be a Git repository or an absolute folder path');
}

function looksLikeRelativeFolderPath(value: string): boolean {
  return value === '.' || value === '..' || /^\.\.?[\\/]/u.test(value);
}

/**
 * `parseMarketplaceSource`, plus the ref of a browser tree / blob page
 * (`…/-/tree/release/v2`), read from the remote when the ref may contain `/`.
 * An explicit ref wins; a path in the page is ignored because the catalog sits
 * at the repository root.
 */
export async function resolveMarketplaceSource(
  input: AddMarketplaceInput,
): Promise<ResolvedMarketplaceSource> {
  const parsed = GitRemote.parse(input.source);
  if (!parsed?.route || input.ref?.trim()) return parseMarketplaceSource(input);
  try {
    const { ref } = await resolveRoute(parsed.remote, parsed.route);
    return gitMarketplaceSource(parsed.remote, ref, input);
  } catch (error) {
    throw normalizeMarketplaceError(error, parsed.remote.url);
  }
}

function gitMarketplaceSource(
  remote: GitRemote,
  ref: string | undefined,
  input: AddMarketplaceInput,
): ResolvedMarketplaceSource {
  if (ref !== undefined && !isSafeGitRef(ref) && !isFullCommitSha(ref)) {
    throw sourceInvalid('Git ref is not a valid branch, tag, or commit');
  }
  const sparsePaths = normalizeSparsePaths(input.sparsePaths ?? []);
  return {
    kind: 'git',
    remote,
    ...(ref ? { ref } : {}),
    ...(sparsePaths.length > 0 ? { sparsePaths } : {}),
    ...(input.autoUpdate !== undefined ? { autoUpdate: input.autoUpdate } : {}),
  };
}

/** Remote of a stored Git marketplace; undefined for folders or an unreadable record. */
function storedRemote(record: StoredMarketplace): GitRemote | undefined {
  return record.source.kind === 'git' ? GitRemote.parse(record.source.url)?.remote : undefined;
}

/**
 * `${dataDir}/v2/plugin-marketplaces/`: `registry.json` and one immutable
 * snapshot per Git marketplace under `snapshots/<id>`. A refresh writes a new
 * snapshot and swaps the registry pointer, so a failed refresh leaves the
 * previous catalog in place. Callers serialize mutations.
 */
export interface AddRegistrySourceOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly markInternalDefaultsSeeded?: boolean;
  readonly skipIfPresent?: (records: readonly StoredMarketplace[]) => StoredMarketplace | undefined;
}

export interface RefreshRegistryOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface StagedSnapshot {
  readonly id: string;
  readonly catalog: Catalog;
  publish(): Promise<void>;
  discard(): Promise<void>;
}

type ResyncOutcome =
  | { readonly ok: true; readonly now: number; readonly staged?: StagedSnapshot }
  | { readonly ok: false; readonly errorCode: string };

const REGISTRY_LOCK_STALE_MS = 30_000;
const REGISTRY_LOCK_TIMEOUT_MS = 10_000;
const REGISTRY_LOCK_RETRY_MS = 25;
const ACTIVE_STAGING_LEASE = /^active-(\d+)-[0-9a-f-]+$/u;
const STAGING_LEASE_STALE_MS = 10 * 60_000;

export class MarketplaceRegistry {
  readonly stateDir: string;
  readonly previewsDir: string;
  private readonly registryFile: string;
  private readonly seededMarkerFile: string;
  private readonly lockDir: string;
  private readonly snapshotsDir: string;
  private readonly stagingDir: string;

  constructor(private readonly options: { readonly dataDir: string; readonly now: () => number }) {
    this.stateDir = path.join(options.dataDir, 'v2', 'plugin-marketplaces');
    this.previewsDir = path.join(this.stateDir, 'previews');
    this.registryFile = path.join(this.stateDir, 'registry.json');
    this.seededMarkerFile = path.join(this.stateDir, 'internal-defaults-seeded.json');
    this.lockDir = path.join(this.stateDir, 'registry.lock');
    this.snapshotsDir = path.join(this.stateDir, 'snapshots');
    this.stagingDir = path.join(this.stateDir, 'staging');
  }

  /** Added marketplaces in addition order (oldest to newest); malformed records are skipped. */
  async list(): Promise<StoredMarketplace[]> {
    const document = await readJsonFile(this.registryFile);
    return parseStoredRecords(document);
  }

  /** Whether one-time internal default marketplaces have already been seeded for this profile. */
  async isInternalDefaultsSeeded(): Promise<boolean> {
    if (await hasSeededMarker(this.seededMarkerFile)) return true;
    const document = await readJsonFile(this.registryFile);
    return isRecord(document) && document.internalDefaultsSeeded === true;
  }

  /** Persists that one-time internal default seeding has completed without clobbering unreadable files. */
  async markInternalDefaultsSeeded(): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState();
      if (state.status === 'corrupt') return;
      if (!state.documentSeeded) {
        await this.writeDocument(state.records, true);
        return;
      }
      await writeSeededMarker(this.seededMarkerFile);
    });
  }

  private async readState(): Promise<{
    readonly status: 'ok' | 'missing' | 'corrupt';
    readonly records: StoredMarketplace[];
    readonly seeded: boolean;
    readonly documentSeeded: boolean;
  }> {
    const [doc, markerSeeded] = await Promise.all([
      readRegistryDocument(this.registryFile),
      hasSeededMarker(this.seededMarkerFile),
    ]);
    return {
      status: doc.status,
      records: doc.records,
      seeded: doc.seeded || markerSeeded,
      documentSeeded: doc.seeded,
    };
  }

  async find(name: string): Promise<StoredMarketplace | undefined> {
    return (await this.list()).find((record) => record.name === name);
  }

  /** Catalog root: the snapshot of a Git marketplace or the folder itself. */
  rootOf(record: StoredMarketplace): string | undefined {
    if (record.source.kind === 'directory') return record.source.path;
    return record.snapshot ? path.join(this.snapshotsDir, record.snapshot) : undefined;
  }

  /**
   * Adds a source. Git clones run outside the file lock; the commit phase re-reads
   * `registry.json` under the cross-process lock so concurrent runtimes sharing
   * `dataDir` never overwrite each other's updates.
   */
  async add(
    source: ResolvedMarketplaceSource,
    options: AddRegistrySourceOptions = {},
  ): Promise<{ readonly record: StoredMarketplace; readonly alreadyAdded: boolean }> {
    const initialState = await this.readState();
    assertRegistryReadable(initialState.status);
    const initial = initialState.records;
    const resolved = source.kind === 'directory' ? await canonicalFolder(source) : source;
    const matchedInitial =
      initial.find((record) => sameSource(record, resolved)) ?? options.skipIfPresent?.(initial);
    if (matchedInitial) {
      if (options.markInternalDefaultsSeeded) await this.markInternalDefaultsSeeded();
      return { record: matchedInitial, alreadyAdded: true };
    }
    if (resolved.kind === 'directory') {
      return this.addFolder(resolved.path, options);
    }
    return this.addGit(resolved, initial, options);
  }

  /**
   * Re-reads one catalog. Failures are recorded as `lastErrorCode` and keep
   * the previous snapshot; only an unknown name throws.
   */
  async refresh(name: string, options: RefreshRegistryOptions = {}): Promise<StoredMarketplace> {
    const initial = await this.list();
    const record = initial.find((item) => item.name === name);
    if (!record) throw notFound();
    const resynced = await this.resync(record, options);
    try {
      const outcome = await this.withLock(async () => {
        const current = await this.readState();
        assertRegistryReadable(current.status);
        const latest = current.records.find((item) => item.name === name);
        if (!latest) return { kind: 'missing' as const };
        if (!sameRefreshTarget(record, latest)) {
          return { kind: 'stale' as const, record: latest };
        }
        return {
          kind: 'committed' as const,
          ...(await this.commitRefresh(current, latest, resynced)),
        };
      });
      if (outcome.kind === 'missing') throw notFound();
      if (outcome.kind === 'stale') return outcome.record;
      if (outcome.previousSnapshot && outcome.previousSnapshot !== outcome.record.snapshot) {
        await this.removeSnapshot(outcome.previousSnapshot);
      }
      if (!outcome.record.lastErrorCode) {
        await this.removePreviews(name);
      }
      return outcome.record;
    } finally {
      if (resynced.ok) await resynced.staged?.discard();
    }
  }

  async setAutoUpdate(name: string, autoUpdate: boolean): Promise<StoredMarketplace> {
    return this.withLock(async () => {
      const current = await this.readState();
      assertRegistryReadable(current.status);
      const record = current.records.find((item) => item.name === name);
      if (!record) throw notFound();
      // Folder marketplaces load in place; there is nothing to sync.
      const next = { ...record, autoUpdate: record.source.kind === 'git' && autoUpdate };
      await this.writeDocument(
        current.records.map((item) => (item.name === name ? next : item)),
        current.seeded,
      );
      return next;
    });
  }

  async forget(name: string): Promise<void> {
    let snapshotToRemove: string | undefined;
    await this.withLock(async () => {
      const current = await this.readState();
      assertRegistryReadable(current.status);
      const record = current.records.find((item) => item.name === name);
      if (!record) return;
      snapshotToRemove = record.snapshot;
      await this.writeDocument(
        current.records.filter((item) => item.name !== name),
        current.seeded,
      );
    });
    if (snapshotToRemove) await this.removeSnapshot(snapshotToRemove);
    await this.removePreviews(name);
  }

  /** Deletes snapshots, previews, and abandoned clones no record points to. */
  async collectGarbage(): Promise<void> {
    await this.withLock(async () => {
      const current = await this.readState();
      if (current.status === 'corrupt') return;
      const referencedSnapshots = new Set(current.records.map((record) => record.snapshot));
      const referencedNames = new Set(current.records.map((record) => record.name));
      for (const name of await listDirectory(this.snapshotsDir)) {
        if (!referencedSnapshots.has(name)) await this.removeSnapshot(name);
      }
      for (const name of await listDirectory(this.previewsDir)) {
        if (!referencedNames.has(name)) await this.removePreviews(name);
      }
    });
    await this.pruneStaging();
  }

  private async pruneStaging(): Promise<void> {
    const entries = await listDirectory(this.stagingDir);
    const now = Date.now();
    let kept = 0;
    for (const entry of entries) {
      const target = path.join(this.stagingDir, entry);
      if (await isLiveStagingLease(entry, target, now)) {
        kept += 1;
        continue;
      }
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
    if (kept === 0) await removeEmptyDirectory(this.stagingDir);
  }

  private async addFolder(
    folder: string,
    options: AddRegistrySourceOptions,
  ): Promise<{ readonly record: StoredMarketplace; readonly alreadyAdded: boolean }> {
    const { catalog } = await readCatalog(folder);
    return this.withLock(async () => {
      const current = await this.readState();
      assertRegistryReadable(current.status);
      const existing =
        current.records.find(
          (item) => item.source.kind === 'directory' && item.source.path === folder,
        ) ?? options.skipIfPresent?.(current.records);
      if (existing) {
        if (options.markInternalDefaultsSeeded && !current.documentSeeded) {
          await this.writeDocument(current.records, true);
        }
        return { record: existing, alreadyAdded: true };
      }
      assertNameAvailable(catalog, undefined, current.records);
      const now = this.options.now();
      const record: StoredMarketplace = {
        name: catalog.name,
        source: { kind: 'directory', path: folder },
        autoUpdate: false,
        addedAtMs: now,
        lastSyncedAtMs: now,
      };
      await this.writeDocument(
        [...current.records, record],
        options.markInternalDefaultsSeeded ? true : current.seeded,
      );
      return { record, alreadyAdded: false };
    });
  }

  private async addGit(
    source: Extract<ResolvedMarketplaceSource, { kind: 'git' }>,
    initialRecords: readonly StoredMarketplace[],
    options: AddRegistrySourceOptions,
  ): Promise<{ readonly record: StoredMarketplace; readonly alreadyAdded: boolean }> {
    const staged = await this.stageSnapshot(
      source,
      (catalog) => assertNameAvailable(catalog, source.remote, initialRecords),
      options,
    );
    try {
      return await this.withLock(async () => {
        const current = await this.readState();
        assertRegistryReadable(current.status);
        const existing = findExistingForAdd(current.records, source, options);
        if (existing || (options.markInternalDefaultsSeeded && current.seeded)) {
          if (options.markInternalDefaultsSeeded && !current.documentSeeded) {
            await this.writeDocument(current.records, true);
          }
          return {
            record: existing ?? buildGitMarketplaceRecord(source, staged, this.options.now()),
            alreadyAdded: true,
          };
        }
        assertNameAvailable(staged.catalog, source.remote, current.records);
        const record = buildGitMarketplaceRecord(source, staged, this.options.now());
        await staged.publish();
        await this.writeWithSnapshotRollback(
          [...current.records, record],
          options.markInternalDefaultsSeeded ? true : current.seeded,
          staged.id,
        );
        return { record, alreadyAdded: false };
      });
    } finally {
      await staged.discard();
    }
  }

  private async commitRefresh(
    current: { readonly records: readonly StoredMarketplace[]; readonly seeded: boolean },
    latest: StoredMarketplace,
    resynced: ResyncOutcome,
  ): Promise<{ readonly record: StoredMarketplace; readonly previousSnapshot?: string }> {
    if (!resynced.ok) {
      return { record: await this.writeRefreshFailure(current, latest, resynced.errorCode) };
    }
    if (resynced.staged) {
      try {
        await resynced.staged.publish();
      } catch (error) {
        return { record: await this.writeRefreshFailure(current, latest, errorCodeOf(error)) };
      }
    }
    const merged = synced(latest, resynced.now, resynced.staged?.id);
    await this.writeWithSnapshotRollback(
      current.records.map((item) => (item.name === latest.name ? merged : item)),
      current.seeded,
      resynced.staged?.id,
    );
    return { record: merged, previousSnapshot: latest.snapshot };
  }

  private async writeRefreshFailure(
    current: { readonly records: readonly StoredMarketplace[]; readonly seeded: boolean },
    latest: StoredMarketplace,
    errorCode: string,
  ): Promise<StoredMarketplace> {
    const failed = { ...latest, lastErrorCode: errorCode };
    await this.writeDocument(
      current.records.map((item) => (item.name === latest.name ? failed : item)),
      current.seeded,
    );
    return failed;
  }

  private async writeWithSnapshotRollback(
    records: readonly StoredMarketplace[],
    seeded: boolean,
    publishedSnapshotId: string | undefined,
  ): Promise<void> {
    try {
      await this.writeDocument(records, seeded);
    } catch (error) {
      if (publishedSnapshotId) await this.removeSnapshot(publishedSnapshotId);
      throw error;
    }
  }

  private async resync(
    record: StoredMarketplace,
    options: RefreshRegistryOptions,
  ): Promise<ResyncOutcome> {
    try {
      if (record.source.kind === 'directory') {
        await readCatalog(record.source.path);
        return { ok: true, now: this.options.now() };
      }
      const remote = storedRemote(record);
      if (!remote) throw sourceInvalid('Stored Git source cannot be parsed');
      const { ref, sparsePaths } = record.source;
      // The registered name stays: renaming a catalog upstream must not move
      // installed Plugins to another identity.
      const staged = await this.stageSnapshot(
        { kind: 'git', remote, ref, sparsePaths },
        () => {},
        options,
      );
      return { ok: true, now: this.options.now(), staged };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return { ok: false, errorCode: errorCodeOf(error) };
    }
  }

  // Clone into an instance-leased staging directory and validate the catalog outside
  // the registry lock; rename into `snapshots/` only while holding `withLock`.
  private async stageSnapshot(
    source: Extract<ResolvedMarketplaceSource, { kind: 'git' }>,
    validate: (catalog: Catalog) => void,
    options: Pick<AddRegistrySourceOptions, 'signal' | 'timeoutMs'> = {},
  ): Promise<StagedSnapshot> {
    const leaseDir = path.join(this.stagingDir, `active-${String(process.pid)}-${randomUUID()}`);
    let checkedOut: Awaited<ReturnType<typeof checkout>>;
    try {
      checkedOut = await checkout(source.remote, {
        stagingParent: leaseDir,
        ref: source.ref,
        depth: 1,
        sparsePaths: source.sparsePaths
          ? [...CATALOG_DIRECTORIES, ...source.sparsePaths]
          : undefined,
        keepMetadata: true,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      });
    } catch (error) {
      await rm(leaseDir, { recursive: true, force: true });
      if (options.signal?.aborted) throw error;
      throw normalizeMarketplaceError(error, source.remote.url);
    }
    try {
      const { catalog } = await readCatalog(checkedOut.root);
      validate(catalog);
      const id = randomUUID();
      return {
        id,
        catalog,
        publish: async () => {
          await mkdir(this.snapshotsDir, { recursive: true });
          await rename(checkedOut.root, path.join(this.snapshotsDir, id));
        },
        discard: async () => {
          await checkedOut.discard();
          await rm(leaseDir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      await checkedOut.discard();
      await rm(leaseDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async removeSnapshot(id: string): Promise<void> {
    if (!SNAPSHOT_ID.test(id)) return;
    await rm(path.join(this.snapshotsDir, id), { recursive: true, force: true, maxRetries: 3 });
  }

  private async removePreviews(marketplaceName: string): Promise<void> {
    if (!isValidPluginMarketplaceName(marketplaceName)) return;
    await rm(path.join(this.previewsDir, marketplaceName), {
      recursive: true,
      force: true,
      maxRetries: 3,
    });
  }

  private async writeDocument(
    records: readonly StoredMarketplace[],
    seeded: boolean,
  ): Promise<void> {
    if (seeded) await writeSeededMarker(this.seededMarkerFile);
    await writeJsonFile(this.registryFile, {
      version: 1,
      ...(seeded ? { internalDefaultsSeeded: true } : {}),
      marketplaces: records,
    });
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.stateDir, { recursive: true });
    const token = `${String(process.pid)}:${randomUUID()}`;
    await acquireRegistryLock(this.lockDir, token);
    try {
      return await operation();
    } finally {
      await releaseOwnedLock(this.lockDir, token);
    }
  }
}

async function hasSeededMarker(file: string): Promise<boolean> {
  const doc = await readJsonFile(file);
  return isRecord(doc) && doc.seeded === true;
}

async function writeSeededMarker(file: string): Promise<void> {
  await writeJsonFile(file, { version: 1, seeded: true });
}

async function acquireRegistryLock(lockDir: string, token: string): Promise<void> {
  const deadline = Date.now() + REGISTRY_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      await mkdir(lockDir);
      await writeFile(path.join(lockDir, 'owner'), token, { mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await clearStaleLock(lockDir);
      if (Date.now() >= deadline) {
        throw marketplaceError(
          MarketplaceErrorCode.SYNC_FAILED,
          'Timed out waiting for marketplace registry lock',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, REGISTRY_LOCK_RETRY_MS));
    }
  }
}

async function releaseOwnedLock(lockDir: string, token: string): Promise<void> {
  try {
    const owner = await readFile(path.join(lockDir, 'owner'), 'utf8');
    if (owner === token) await rm(lockDir, { recursive: true, force: true });
  } catch {
    // Evicted or missing lock belongs to no one or a newer holder.
  }
}

function assertRegistryReadable(status: 'ok' | 'missing' | 'corrupt'): void {
  if (status === 'corrupt') {
    throw marketplaceError(
      MarketplaceErrorCode.SYNC_FAILED,
      'Marketplace registry could not be read safely',
    );
  }
}

function sameRefreshTarget(expected: StoredMarketplace, latest: StoredMarketplace): boolean {
  return (
    expected.addedAtMs === latest.addedAtMs &&
    expected.snapshot === latest.snapshot &&
    sameStoredSource(expected.source, latest.source)
  );
}

function sameStoredSource(left: MarketplaceSource, right: MarketplaceSource): boolean {
  if (left.kind === 'directory') {
    return right.kind === 'directory' && left.path === right.path;
  }
  return (
    right.kind === 'git' &&
    left.url === right.url &&
    (left.ref ?? '') === (right.ref ?? '') &&
    sameStrings(left.sparsePaths ?? [], right.sparsePaths ?? [])
  );
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

async function isLiveStagingLease(entry: string, target: string, now: number): Promise<boolean> {
  const match = ACTIVE_STAGING_LEASE.exec(entry);
  const pid = match?.[1] ? Number(match[1]) : NaN;
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  try {
    const info = await stat(target);
    return now - info.mtimeMs <= STAGING_LEASE_STALE_MS;
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function removeEmptyDirectory(directory: string): Promise<void> {
  try {
    await rmdir(directory);
  } catch {
    // Missing or concurrently repopulated staging root stays as-is.
  }
}

function findExistingForAdd(
  records: readonly StoredMarketplace[],
  source: Extract<ResolvedMarketplaceSource, { kind: 'git' }>,
  options: AddRegistrySourceOptions,
): StoredMarketplace | undefined {
  return records.find((item) => sameSource(item, source)) ?? options.skipIfPresent?.(records);
}

function buildGitMarketplaceRecord(
  source: Extract<ResolvedMarketplaceSource, { kind: 'git' }>,
  snapshot: { readonly id: string; readonly catalog: Catalog },
  now: number,
): StoredMarketplace {
  return {
    name: snapshot.catalog.name,
    source: {
      kind: 'git',
      url: source.remote.url,
      ...(source.ref ? { ref: source.ref } : {}),
      ...(source.sparsePaths ? { sparsePaths: source.sparsePaths } : {}),
    },
    autoUpdate: source.autoUpdate ?? true,
    snapshot: snapshot.id,
    addedAtMs: now,
    lastSyncedAtMs: now,
  };
}

async function clearStaleLock(lockDir: string): Promise<void> {
  try {
    const info = await stat(lockDir);
    if (Date.now() - info.mtimeMs > REGISTRY_LOCK_STALE_MS) {
      await rm(lockDir, { recursive: true, force: true });
    }
  } catch {
    // Another holder released or replaced the lock concurrently.
  }
}

async function readRegistryDocument(file: string): Promise<{
  readonly status: 'ok' | 'missing' | 'corrupt';
  readonly records: StoredMarketplace[];
  readonly seeded: boolean;
}> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing', records: [], seeded: false };
    }
    return { status: 'corrupt', records: [], seeded: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return { status: 'corrupt', records: [], seeded: false };
    return {
      status: 'ok',
      records: parseStoredRecords(parsed),
      seeded: parsed.internalDefaultsSeeded === true,
    };
  } catch {
    return { status: 'corrupt', records: [], seeded: false };
  }
}

function parseStoredRecords(document: unknown): StoredMarketplace[] {
  const items =
    isRecord(document) && Array.isArray(document.marketplaces) ? document.marketplaces : [];
  const records: StoredMarketplace[] = [];
  for (const item of items) {
    const record = parseStoredMarketplace(item);
    if (record && !records.some((existing) => existing.name === record.name)) records.push(record);
  }
  return records;
}

/** Atomic replace: readers see the previous or the next file, never a partial one. */
export async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${String(process.pid)}-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Missing or unparsable state reads as undefined; callers fall back to empty state. */
export async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function assertNameAvailable(
  catalog: Catalog,
  gitSource: GitRemote | undefined,
  records: readonly StoredMarketplace[],
): void {
  const violation = checkMarketplaceName(catalog.name, gitSource);
  if (violation === 'RESERVED') {
    throw marketplaceError(MarketplaceErrorCode.NAME_RESERVED, 'Marketplace name is reserved');
  }
  if (violation === 'INVALID') {
    throw marketplaceError(MarketplaceErrorCode.NAME_INVALID, 'Marketplace name is invalid');
  }
  if (records.some((record) => record.name === catalog.name)) {
    throw marketplaceError(MarketplaceErrorCode.NAME_TAKEN, 'Marketplace name is already added');
  }
}

function sameSource(record: StoredMarketplace, source: ResolvedMarketplaceSource): boolean {
  if (source.kind === 'directory') {
    return record.source.kind === 'directory' && record.source.path === source.path;
  }
  const remote = storedRemote(record);
  return (
    record.source.kind === 'git' &&
    remote?.identity() === source.remote.identity() &&
    (record.source.ref ?? '') === (source.ref ?? '')
  );
}

async function canonicalFolder(
  source: Extract<ResolvedMarketplaceSource, { kind: 'directory' }>,
): Promise<Extract<ResolvedMarketplaceSource, { kind: 'directory' }>> {
  try {
    const folder = await realpath(source.path);
    if ((await stat(folder)).isDirectory()) return { kind: 'directory', path: folder };
  } catch {
    // Reported below with one stable code.
  }
  throw sourceInvalid('Marketplace folder does not exist');
}

function synced(
  record: StoredMarketplace,
  now: number,
  snapshot: string | undefined,
): StoredMarketplace {
  const nextSnapshot = snapshot ?? record.snapshot;
  return {
    name: record.name,
    source: record.source,
    autoUpdate: record.autoUpdate,
    ...(nextSnapshot ? { snapshot: nextSnapshot } : {}),
    ...(record.addedAtMs !== undefined ? { addedAtMs: record.addedAtMs } : {}),
    lastSyncedAtMs: now,
  };
}

function parseStoredMarketplace(value: unknown): StoredMarketplace | undefined {
  if (!isRecord(value) || typeof value.name !== 'string') return undefined;
  if (!isValidPluginMarketplaceName(value.name) || isBuiltInPluginMarketplace(value.name)) {
    return undefined;
  }
  const source = parseStoredSource(value.source);
  if (!source) return undefined;
  return {
    name: value.name,
    source,
    autoUpdate: source.kind === 'git' && value.autoUpdate === true,
    ...storedSyncState(value),
  };
}

function storedSyncState(
  value: Readonly<Record<string, unknown>>,
): Pick<StoredMarketplace, 'snapshot' | 'addedAtMs' | 'lastSyncedAtMs' | 'lastErrorCode'> {
  return {
    ...(typeof value.snapshot === 'string' && SNAPSHOT_ID.test(value.snapshot)
      ? { snapshot: value.snapshot }
      : {}),
    ...(typeof value.addedAtMs === 'number' ? { addedAtMs: value.addedAtMs } : {}),
    ...(typeof value.lastSyncedAtMs === 'number' ? { lastSyncedAtMs: value.lastSyncedAtMs } : {}),
    ...(typeof value.lastErrorCode === 'string' ? { lastErrorCode: value.lastErrorCode } : {}),
  };
}

function parseStoredSource(value: unknown): MarketplaceSource | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'directory') {
    return typeof value.path === 'string' && path.isAbsolute(value.path)
      ? { kind: 'directory', path: value.path }
      : undefined;
  }
  if (value.kind !== 'git' || typeof value.url !== 'string') return undefined;
  const sparsePaths = Array.isArray(value.sparsePaths)
    ? value.sparsePaths.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    kind: 'git',
    url: value.url,
    ...(typeof value.ref === 'string' ? { ref: value.ref } : {}),
    ...(sparsePaths.length > 0 ? { sparsePaths } : {}),
  };
}

function normalizeSparsePaths(values: readonly string[]): string[] {
  const paths = values.map((value) => normalizeRepositoryPath(value));
  if (paths.some((value) => value === undefined)) {
    throw sourceInvalid('Sparse paths must stay inside the repository');
  }
  return [...new Set(paths.filter((value): value is string => Boolean(value)))];
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  return /^~[\\/]/u.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
}

async function listDirectory(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sourceInvalid(message: string) {
  return marketplaceError(MarketplaceErrorCode.SOURCE_INVALID, message);
}

function notFound() {
  return marketplaceError(MarketplaceErrorCode.NOT_FOUND, 'Marketplace is not added');
}

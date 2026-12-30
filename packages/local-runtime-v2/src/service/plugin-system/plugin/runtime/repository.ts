import path from 'node:path';

import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  currentMiniAppPermissionId,
  parseMiniAppPermissionId,
  storedMiniAppPermissionKey,
  type MiniAppPermissionId,
  type MiniAppPermissionSource,
} from '@mavis/shared/miniapp-surface';
import {
  PluginInstallationPolicy,
  type PluginInstallationPolicy as PluginInstallationPolicyType,
} from '@mavis/protocol/local';

import type { AppDb } from '../../../../infra/db/client.js';
import {
  pluginDisabledLocalRoots,
  pluginMiniAppGrants,
  pluginMiniAppPermissions,
  pluginOfficialStates,
} from '../../../../infra/db/schema/plugin.js';

const CONTENT_DIGEST = /^sha256-tree-v1:[0-9a-f]{64}$/u;
const ARCHIVE_DIGEST = /^[0-9a-f]{64}$/u;
const CACHE_KEY = /^sha256-tree-v1-[0-9a-f]{64}$/u;

export type MiniAppGrantDecision = 'allow' | 'deny';

export interface MiniAppGrantOwner {
  /** `realUserID` of the signed-in account; '' while signed out. */
  readonly accountId: string;
  readonly pluginId: string;
  readonly source: MiniAppPermissionSource;
}

interface StoredMiniAppGrant {
  readonly decision: MiniAppGrantDecision;
  readonly updatedAtMs: number;
}

interface MiniAppGrantsOfPlugin {
  /** Account id -> `permission\0resource` -> grant. */
  readonly accounts: Map<string, Map<string, StoredMiniAppGrant>>;
  /** Public ids of the legacy switches turned off; each is a deny for every account. */
  readonly legacyDenied: Set<string>;
}

/** Every key a legacy switch may be stored under: the public id or the key older Hosts wrote. */
function legacyPermissionKeys(permission: MiniAppPermissionId): string[] {
  return [...new Set([storedMiniAppPermissionKey(permission), permission])];
}

type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface PluginRepositoryScope {
  readonly principalId: string;
  readonly deployment: string;
}

export interface CachedPluginPackage {
  readonly name: string;
  readonly version: string;
  readonly archiveSha256: string;
  readonly contentDigest: string;
  readonly cacheKey: string;
}

interface OfficialPluginPackageIdentity {
  readonly name: string;
  readonly version: string;
  readonly archiveSha256: string;
  readonly contentDigest: string;
}

export interface OfficialPluginInstallationRecord {
  readonly name: string;
  readonly installed: boolean;
  readonly enabled: boolean;
  /** Missing in legacy schema-v1 JSON and normalized to USER_MANAGED. */
  readonly installationPolicy?: PluginInstallationPolicyType;
  /**
   * Current catalog package. Older persisted schema-v1 rows may omit it; the
   * next full or target reconciliation fills it without a DB migration.
   */
  readonly package?: OfficialPluginPackageIdentity;
  readonly cachedPackages: readonly CachedPluginPackage[];
}

export function effectiveInstallationPolicy(
  installation: Pick<OfficialPluginInstallationRecord, 'installationPolicy'>,
): PluginInstallationPolicyType {
  return installation.installationPolicy === PluginInstallationPolicy.DEFAULT_INSTALLED_UNREMOVABLE
    ? PluginInstallationPolicy.DEFAULT_INSTALLED_UNREMOVABLE
    : PluginInstallationPolicy.USER_MANAGED;
}

interface PluginSnapshotMetadata {
  readonly revision: string;
  readonly publishedAtMs: number;
  readonly packageContentDigests: readonly string[];
}

export interface OfficialPluginRepositoryState {
  readonly schemaVersion: 1;
  readonly installations: readonly OfficialPluginInstallationRecord[];
  readonly lastSuccessfulFullState?: JsonValue;
  readonly currentSnapshot?: PluginSnapshotMetadata;
}

class PluginRepositoryError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'PluginRepositoryError';
  }
}

export class SqlitePluginRepository {
  /**
   * Mini App grants per `source\0pluginId`, filled on first read. The judge reads them at every
   * call; this repository is the table's only writer, so writes keep it exact.
   */
  private readonly miniAppGrants = new Map<string, MiniAppGrantsOfPlugin>();

  constructor(
    private readonly db: AppDb,
    private readonly nowMs: () => number = Date.now,
  ) {}

  loadOfficialState(scope: PluginRepositoryScope): OfficialPluginRepositoryState | undefined {
    assertScope(scope);
    const row = this.db
      .select({ stateJson: pluginOfficialStates.stateJson })
      .from(pluginOfficialStates)
      .where(
        and(
          eq(pluginOfficialStates.principalId, scope.principalId),
          eq(pluginOfficialStates.deployment, scope.deployment),
        ),
      )
      .get();
    if (!row) return undefined;
    if (typeof row.stateJson !== 'string') {
      fail('STATE_CORRUPT', 'official Plugin state row has no JSON payload');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.stateJson);
    } catch {
      fail('STATE_CORRUPT', 'official Plugin state JSON cannot be parsed');
    }
    assertOfficialState(parsed);
    return parsed;
  }

  saveOfficialState(scope: PluginRepositoryScope, state: OfficialPluginRepositoryState): void {
    assertScope(scope);
    assertOfficialState(state);
    const stateJson = JSON.stringify(state);
    const updatedAtMs = this.nowMs();
    this.db
      .insert(pluginOfficialStates)
      .values({
        principalId: scope.principalId,
        deployment: scope.deployment,
        stateJson,
        updatedAtMs,
      })
      .onConflictDoUpdate({
        target: [pluginOfficialStates.principalId, pluginOfficialStates.deployment],
        set: { stateJson, updatedAtMs },
      })
      .run();
  }

  deleteOfficialState(scope: PluginRepositoryScope): void {
    assertScope(scope);
    this.db
      .delete(pluginOfficialStates)
      .where(
        and(
          eq(pluginOfficialStates.principalId, scope.principalId),
          eq(pluginOfficialStates.deployment, scope.deployment),
        ),
      )
      .run();
  }

  listReferencedOfficialCacheKeys(): ReadonlySet<string> {
    const keys = new Set<string>();
    const rows = this.db
      .select({ stateJson: pluginOfficialStates.stateJson })
      .from(pluginOfficialStates)
      .all();
    for (const row of rows) {
      if (typeof row.stateJson !== 'string') {
        fail('STATE_CORRUPT', 'official Plugin state row has no JSON payload');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.stateJson);
      } catch {
        fail('STATE_CORRUPT', 'official Plugin state JSON cannot be parsed');
      }
      assertOfficialState(parsed);
      for (const installation of parsed.installations) {
        for (const cached of installation.cachedPackages) keys.add(cached.cacheKey);
      }
    }
    return keys;
  }

  isLocalPluginEnabled(canonicalRoot: string): boolean {
    const identity = assertCanonicalRoot(canonicalRoot);
    const row = this.db
      .select({ canonicalRoot: pluginDisabledLocalRoots.canonicalRoot })
      .from(pluginDisabledLocalRoots)
      .where(eq(pluginDisabledLocalRoots.canonicalRoot, identity))
      .get();
    return row === undefined;
  }

  setLocalPluginEnabled(canonicalRoot: string, enabled: boolean): void {
    const identity = assertCanonicalRoot(canonicalRoot);
    if (enabled) {
      this.db
        .delete(pluginDisabledLocalRoots)
        .where(eq(pluginDisabledLocalRoots.canonicalRoot, identity))
        .run();
      return;
    }
    const updatedAtMs = this.nowMs();
    this.db
      .insert(pluginDisabledLocalRoots)
      .values({ canonicalRoot: identity, updatedAtMs })
      .onConflictDoUpdate({
        target: pluginDisabledLocalRoots.canonicalRoot,
        set: { updatedAtMs },
      })
      .run();
  }

  listDisabledLocalPluginRoots(): string[] {
    return this.db
      .select({ canonicalRoot: pluginDisabledLocalRoots.canonicalRoot })
      .from(pluginDisabledLocalRoots)
      .orderBy(asc(pluginDisabledLocalRoots.canonicalRoot))
      .all()
      .map((row) => {
        if (typeof row.canonicalRoot !== 'string') {
          fail('STATE_CORRUPT', 'local disabled Plugin row has an invalid identity');
        }
        return row.canonicalRoot;
      });
  }

  pruneMissingLocalPlugins(existingCanonicalRoots: ReadonlySet<string>): void {
    const existing = new Set([...existingCanonicalRoots].map((root) => assertCanonicalRoot(root)));
    for (const disabledRoot of this.listDisabledLocalPluginRoots()) {
      if (!existing.has(disabledRoot)) {
        this.db
          .delete(pluginDisabledLocalRoots)
          .where(eq(pluginDisabledLocalRoots.canonicalRoot, disabledRoot))
          .run();
      }
    }
  }

  /**
   * The account's own record wins. Without one, a legacy switch turned off reads as a deny for
   * every account; legacy switches carry no resource.
   */
  readMiniAppGrant(
    owner: MiniAppGrantOwner,
    permission: MiniAppPermissionId,
    resource?: string,
  ): MiniAppGrantDecision | undefined {
    const grants = this.miniAppGrantsOf(assertPermissionPluginId(owner.pluginId), owner.source);
    const own = grants.accounts
      .get(owner.accountId)
      ?.get(miniAppGrantKey(permission, resource ?? ''));
    if (own) return own.decision;
    return resource === undefined && grants.legacyDenied.has(permission) ? 'deny' : undefined;
  }

  /**
   * Stores a batch in one transaction, or nothing when any change is invalid. A change without a
   * resource also deletes the permission's legacy switch, so the other accounts fall back to the
   * default.
   */
  writeMiniAppGrants(
    owner: MiniAppGrantOwner,
    changes: readonly {
      readonly permission: MiniAppPermissionId;
      readonly resource?: string;
      /** null forgets the account's record. */
      readonly decision: MiniAppGrantDecision | null;
    }[],
  ): void {
    const pluginId = assertPermissionPluginId(owner.pluginId);
    const { accountId, source } = owner;
    const validated = changes.map(({ permission, resource = '', decision }) => {
      const parsed = parseMiniAppPermissionId(permission);
      if (!parsed) fail('MINIAPP_PERMISSION_IDENTITY_INVALID', 'Mini App permission is invalid');
      return { permission: parsed.id, resource, decision };
    });
    const grants = this.miniAppGrantsOf(pluginId, source);
    const updatedAtMs = this.nowMs();
    const rowOf = (account: string, permission: string, resource: string) =>
      and(
        eq(pluginMiniAppGrants.accountId, account),
        eq(pluginMiniAppGrants.pluginId, pluginId),
        eq(pluginMiniAppGrants.pluginSource, source),
        eq(pluginMiniAppGrants.permission, permission),
        eq(pluginMiniAppGrants.resource, resource),
      );
    this.db.transaction((tx) => {
      for (const { permission, resource, decision } of validated) {
        if (!resource) {
          tx.delete(pluginMiniAppPermissions)
            .where(
              and(
                eq(pluginMiniAppPermissions.pluginId, pluginId),
                eq(pluginMiniAppPermissions.pluginSource, source),
                inArray(pluginMiniAppPermissions.permission, legacyPermissionKeys(permission)),
              ),
            )
            .run();
        }
        if (decision === null) {
          tx.delete(pluginMiniAppGrants)
            .where(rowOf(accountId, permission, resource))
            .run();
          continue;
        }
        tx.insert(pluginMiniAppGrants)
          .values({
            accountId,
            pluginId,
            pluginSource: source,
            permission,
            resource,
            decision,
            updatedAtMs,
          })
          .onConflictDoUpdate({
            target: [
              pluginMiniAppGrants.accountId,
              pluginMiniAppGrants.pluginId,
              pluginMiniAppGrants.pluginSource,
              pluginMiniAppGrants.permission,
              pluginMiniAppGrants.resource,
            ],
            set: { decision, updatedAtMs },
          })
          .run();
      }
    });
    for (const { permission, resource, decision } of validated) {
      const key = miniAppGrantKey(permission, resource);
      if (!resource) grants.legacyDenied.delete(permission);
      if (decision === null) {
        grants.accounts.get(accountId)?.delete(key);
        continue;
      }
      let own = grants.accounts.get(accountId);
      if (!own) grants.accounts.set(accountId, (own = new Map()));
      own.set(key, { decision, updatedAtMs });
    }
  }

  /** The tools this account always allows for the Mini App, oldest first. */
  listMiniAppToolGrants(owner: MiniAppGrantOwner): readonly string[] {
    const own = this.miniAppGrantsOf(
      assertPermissionPluginId(owner.pluginId),
      owner.source,
    ).accounts.get(owner.accountId);
    const prefix = miniAppGrantKey('tool:call', '');
    return [...(own ?? [])]
      .filter(
        ([key, grant]) => key.startsWith(prefix) && key !== prefix && grant.decision === 'allow',
      )
      .sort(([, a], [, b]) => a.updatedAtMs - b.updatedAtMs)
      .map(([key]) => key.slice(prefix.length));
  }

  /**
   * Forgets the grants of every account and the legacy switches; called on uninstall and when a
   * local package is gone.
   */
  deleteMiniAppGrants(pluginName: string, source: MiniAppPermissionSource): void {
    const pluginId = assertPermissionPluginId(pluginName);
    this.db.transaction((tx) => {
      tx.delete(pluginMiniAppGrants)
        .where(
          and(
            eq(pluginMiniAppGrants.pluginId, pluginId),
            eq(pluginMiniAppGrants.pluginSource, source),
          ),
        )
        .run();
      tx.delete(pluginMiniAppPermissions)
        .where(
          and(
            eq(pluginMiniAppPermissions.pluginId, pluginId),
            eq(pluginMiniAppPermissions.pluginSource, source),
          ),
        )
        .run();
    });
    this.miniAppGrants.delete(miniAppPermissionKey(pluginId, source));
  }

  /** Local plugin ids with stored grants or legacy switches; official ones are kept. */
  listLocalMiniAppGrantOwners(): readonly string[] {
    const owners = (table: typeof pluginMiniAppGrants | typeof pluginMiniAppPermissions) =>
      this.db
        .selectDistinct({ pluginId: table.pluginId })
        .from(table)
        .where(eq(table.pluginSource, 'local'))
        .all()
        .map(({ pluginId }) => pluginId);
    return [
      ...new Set([...owners(pluginMiniAppGrants), ...owners(pluginMiniAppPermissions)]),
    ].sort();
  }

  private miniAppGrantsOf(
    pluginId: string,
    source: MiniAppPermissionSource,
  ): MiniAppGrantsOfPlugin {
    const key = miniAppPermissionKey(pluginId, source);
    let grants = this.miniAppGrants.get(key);
    if (!grants) {
      grants = { accounts: new Map(), legacyDenied: new Set() };
      const rows = this.db
        .select({
          accountId: pluginMiniAppGrants.accountId,
          permission: pluginMiniAppGrants.permission,
          resource: pluginMiniAppGrants.resource,
          decision: pluginMiniAppGrants.decision,
          updatedAtMs: pluginMiniAppGrants.updatedAtMs,
        })
        .from(pluginMiniAppGrants)
        .where(
          and(
            eq(pluginMiniAppGrants.pluginId, pluginId),
            eq(pluginMiniAppGrants.pluginSource, source),
          ),
        )
        .orderBy(asc(pluginMiniAppGrants.updatedAtMs))
        .all();
      for (const { accountId, permission, resource, decision, updatedAtMs } of rows) {
        let own = grants.accounts.get(accountId);
        if (!own) grants.accounts.set(accountId, (own = new Map()));
        own.set(miniAppGrantKey(permission, resource), { decision, updatedAtMs });
      }
      const legacy = this.db
        .select({ permission: pluginMiniAppPermissions.permission })
        .from(pluginMiniAppPermissions)
        .where(
          and(
            eq(pluginMiniAppPermissions.pluginId, pluginId),
            eq(pluginMiniAppPermissions.pluginSource, source),
            eq(pluginMiniAppPermissions.enabled, 0),
          ),
        )
        .all();
      for (const { permission } of legacy) {
        grants.legacyDenied.add(currentMiniAppPermissionId(permission));
      }
      this.miniAppGrants.set(key, grants);
    }
    return grants;
  }
}

function assertScope(scope: PluginRepositoryScope): void {
  if (!scope.principalId.trim() || !scope.deployment.trim()) {
    fail('SCOPE_INVALID', 'principal and deployment are required');
  }
}

function assertOfficialState(value: unknown): asserts value is OfficialPluginRepositoryState {
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.installations)) {
    fail('STATE_CORRUPT', 'official Plugin state has an unsupported schema');
  }
  const installationNames = new Set<string>();
  for (const installation of value.installations) {
    assertInstallation(installation, installationNames);
  }
  if (value.lastSuccessfulFullState !== undefined && !isJsonValue(value.lastSuccessfulFullState)) {
    fail('STATE_CORRUPT', 'last successful full-state is not JSON');
  }
  if (value.currentSnapshot !== undefined) assertSnapshot(value.currentSnapshot);
}

function assertInstallation(value: unknown, installationNames: Set<string>): void {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.name) ||
    typeof value.installed !== 'boolean' ||
    typeof value.enabled !== 'boolean' ||
    !Array.isArray(value.cachedPackages)
  ) {
    fail('STATE_CORRUPT', 'official Plugin installation record is invalid');
  }
  if (installationNames.has(value.name)) {
    fail('STATE_CORRUPT', 'official Plugin installation names are duplicated');
  }
  if (value.enabled && !value.installed) {
    fail('STATE_CORRUPT', 'an uninstalled official Plugin cannot be enabled');
  }
  assertInstallationPolicy(value.installationPolicy);
  assertCurrentPackage(value.package, value.name);
  installationNames.add(value.name);
  assertCachedPackages(value.name, value.cachedPackages);
}

function assertInstallationPolicy(value: unknown): void {
  if (
    value === undefined ||
    value === 0 ||
    value === PluginInstallationPolicy.USER_MANAGED ||
    value === PluginInstallationPolicy.DEFAULT_INSTALLED_UNREMOVABLE
  ) {
    return;
  }
  fail('STATE_CORRUPT', 'official Plugin installation policy is invalid');
}

function assertCurrentPackage(value: unknown, installationName: string): void {
  if (value === undefined) return;
  assertPackageIdentity(value);
  if (value.name !== installationName) {
    fail('STATE_CORRUPT', 'current Plugin package belongs to another installation');
  }
}

function assertPackageIdentity(value: unknown): asserts value is OfficialPluginPackageIdentity {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.version) ||
    typeof value.archiveSha256 !== 'string' ||
    !ARCHIVE_DIGEST.test(value.archiveSha256) ||
    typeof value.contentDigest !== 'string' ||
    !CONTENT_DIGEST.test(value.contentDigest)
  ) {
    fail('STATE_CORRUPT', 'current Plugin package identity is invalid');
  }
}

function assertCachedPackages(installationName: string, values: readonly unknown[]): void {
  const cachedIdentities = new Set<string>();
  for (const cached of values) {
    assertCachedPackage(cached);
    if (cached.name !== installationName) {
      fail('STATE_CORRUPT', 'cached Plugin package belongs to another installation');
    }
    const identity = `${cached.version}\0${cached.archiveSha256}\0${cached.contentDigest}`;
    if (cachedIdentities.has(identity)) {
      fail('STATE_CORRUPT', 'cached Plugin package identities are duplicated');
    }
    cachedIdentities.add(identity);
  }
}

function assertCachedPackage(value: unknown): asserts value is CachedPluginPackage {
  if (!isRecord(value) || !hasValidCachedPackageFields(value)) {
    fail('STATE_CORRUPT', 'cached Plugin package identity is invalid');
  }
}

function hasValidCachedPackageFields(value: Record<string, unknown>): boolean {
  if (!isNonEmptyString(value.name) || !isNonEmptyString(value.version)) return false;
  if (typeof value.archiveSha256 !== 'string' || !ARCHIVE_DIGEST.test(value.archiveSha256)) {
    return false;
  }
  if (typeof value.contentDigest !== 'string' || !CONTENT_DIGEST.test(value.contentDigest)) {
    return false;
  }
  return (
    typeof value.cacheKey === 'string' &&
    CACHE_KEY.test(value.cacheKey) &&
    value.cacheKey === value.contentDigest.replace(':', '-')
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

function assertSnapshot(value: unknown): asserts value is PluginSnapshotMetadata {
  if (
    !isRecord(value) ||
    typeof value.revision !== 'string' ||
    !value.revision.trim() ||
    !Number.isInteger(value.publishedAtMs) ||
    (value.publishedAtMs as number) < 0 ||
    !Array.isArray(value.packageContentDigests) ||
    value.packageContentDigests.some(
      (digest) => typeof digest !== 'string' || !CONTENT_DIGEST.test(digest),
    )
  ) {
    fail('STATE_CORRUPT', 'published Plugin snapshot metadata is invalid');
  }
}

function miniAppPermissionKey(pluginId: string, source: MiniAppPermissionSource): string {
  return `${source}\0${pluginId}`;
}

function miniAppGrantKey(permission: string, resource: string): string {
  return `${permission}\0${resource}`;
}

function assertPermissionPluginId(value: string): string {
  if (!value.trim() || value.length > 256) {
    fail('MINIAPP_PERMISSION_IDENTITY_INVALID', 'Mini App permission owner is invalid');
  }
  return value;
}

function assertCanonicalRoot(value: string): string {
  if (!path.isAbsolute(value)) fail('LOCAL_IDENTITY_INVALID', 'local Plugin root must be absolute');
  return path.normalize(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code: string, detail: string): never {
  throw new PluginRepositoryError(code, detail);
}

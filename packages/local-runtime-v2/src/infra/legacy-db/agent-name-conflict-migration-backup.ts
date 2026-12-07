import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { resolveAgentDbPath } from './agent-db.js';
import { loadBetterSqlite3Module } from './better-sqlite3-loader.js';
import type { DatabaseLike } from './database-contracts.js';
import { openLocalRuntimeDb } from './db.js';
import type { AgentNameMapping } from './agent-name-conflict-migration-manifest.js';
import {
  isRecord,
  listTables,
  mapAgentName,
  parseJsonValueOrThrow,
  quoteIdentifier,
  readAffectedPlanFiles,
  tableColumns,
  tableExists,
} from './agent-name-conflict-migration-files.js';
import { discoverAffectedLedgerSessions } from './agent-name-conflict-migration-runtime.js';
import { resolveV2DirectoryContract } from './v2-paths.js';
import { resolveV2SessionArtifactPathsSync } from './v2-session-artifacts.js';

const ROOT_AGENT_DEFINITION_FILE = 'agent.md';
const UNREADABLE_ROOT_AGENT_DEFINITION_MARKER_FILE = `${ROOT_AGENT_DEFINITION_FILE}.unreadable.json`;
const UNREADABLE_ROOT_AGENT_DEFINITION_MARKER = JSON.stringify(
  {
    schemaVersion: 1,
    source: ROOT_AGENT_DEFINITION_FILE,
    status: 'unreadable',
    reason: 'access_denied',
    recovery: 'The original file remains in the renamed agent directory.',
  },
  null,
  2,
).concat('\n');

type SymlinkSkipReason = 'EPERM' | 'EACCES' | 'ENOSYS';

type RootAgentDefinitionBackup =
  | { readonly status: 'file' }
  | { readonly status: 'directory' }
  | {
      readonly status: 'symlink';
      readonly linkTarget: string | null;
      readonly reason?: SymlinkSkipReason;
    }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'ignored' };

export function ensureBackup(
  dataDir: string,
  agentDb: DatabaseLike,
  backupDir: string,
  mappings: AgentNameMapping[],
): void {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  backupSqlite(agentDb, path.join(backupDir, path.basename(resolveAgentDbPath(dataDir))));
  const runtimeDbPath = resolveV2DirectoryContract(dataDir).runtimeStateDb;
  if (fs.existsSync(runtimeDbPath)) {
    const Database =
      loadBetterSqlite3Module<
        new (filename: string, options?: Record<string, unknown>) => DatabaseLike
      >();
    const source = new Database(runtimeDbPath, { readonly: true, fileMustExist: true });
    try {
      backupSqlite(source, path.join(backupDir, path.basename(runtimeDbPath)));
    } finally {
      source.close();
    }
  }
  ensureBackupArtifacts(dataDir, backupDir, mappings);
}

/**
 * V2 owns the runtime-state database, so its startup collision repair backs
 * up that already-open connection once before changing any names or files.
 */
export function ensureV2AgentNameConflictBackup(
  dataDir: string,
  runtimeDb: DatabaseLike,
  backupDir: string,
  mappings: AgentNameMapping[],
): void {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const runtimeDbPath = resolveV2DirectoryContract(dataDir).runtimeStateDb;
  backupSqlite(runtimeDb, path.join(backupDir, path.basename(runtimeDbPath)));
  ensureBackupArtifacts(dataDir, backupDir, mappings, runtimeDb);
}

function ensureBackupArtifacts(
  dataDir: string,
  backupDir: string,
  mappings: AgentNameMapping[],
  runtimeDb?: DatabaseLike,
): void {
  backupChannelFiles(dataDir, backupDir);
  backupAgentDirectories(dataDir, backupDir, mappings);
  backupCredentialsAndPlans(dataDir, backupDir, mappings);
  backupSessionArtifacts(dataDir, backupDir, mappings, runtimeDb ?? openLocalRuntimeDb(dataDir));
  backupMemoryTracking(dataDir, backupDir);
}

function backupChannelFiles(dataDir: string, backupDir: string): void {
  const files = [
    'channel-bindings.yaml',
    'feishu-channel.yaml',
    'telegram-channel.yaml',
    'wechat-channel.yaml',
    'channel-routes.yaml',
    'channel-owner.yaml',
    'access-control.yaml',
  ];
  const fileBackupDir = path.join(backupDir, 'files');
  for (const file of files) {
    const source = path.join(dataDir, file);
    if (!fs.existsSync(source)) continue;
    fs.mkdirSync(fileBackupDir, { recursive: true, mode: 0o700 });
    const target = path.join(fileBackupDir, file);
    if (!fs.existsSync(target)) fs.copyFileSync(source, target);
  }
}

function backupAgentDirectories(
  dataDir: string,
  backupDir: string,
  mappings: AgentNameMapping[],
): void {
  const agentBackupDir = path.join(backupDir, 'agents');
  for (const mapping of mappings) {
    const source = path.join(dataDir, 'agents', mapping.from);
    if (!lstatOptional(source)) continue;
    fs.mkdirSync(agentBackupDir, { recursive: true, mode: 0o700 });
    const target = path.join(agentBackupDir, mapping.from);
    backupMappedAgentDirectory(source, target);
  }
}

function backupCredentialsAndPlans(
  dataDir: string,
  backupDir: string,
  mappings: AgentNameMapping[],
): void {
  const credentialsBackupDir = path.join(backupDir, 'credentials');
  for (const mapping of mappings) {
    const source = path.join(dataDir, 'credentials', mapping.from);
    if (!lstatOptional(source)) continue;
    const target = path.join(credentialsBackupDir, mapping.from);
    if (hasPublishedBackupTarget(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    backupMappedPlainDirectory(source, target);
  }
  const planBackupDir = path.join(backupDir, 'plans');
  for (const plan of readAffectedPlanFiles(dataDir, mappings)) {
    const target = path.join(planBackupDir, plan.planId, 'plan.json');
    if (fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(plan.filePath, target);
  }
}

function backupSessionArtifacts(
  dataDir: string,
  backupDir: string,
  mappings: AgentNameMapping[],
  resolvedRuntimeDb: DatabaseLike,
): void {
  const sessionBackupDir = path.join(backupDir, 'sessions');
  for (const row of resolvedRuntimeDb
    .prepare('SELECT session_id, record_json FROM local_runtime_sessions')
    .all() as Array<{ session_id?: unknown; record_json?: unknown }>) {
    if (typeof row.session_id !== 'string' || typeof row.record_json !== 'string') continue;
    let record: unknown;
    try {
      record = JSON.parse(row.record_json);
    } catch {
      throw new Error(`invalid_json:local_runtime_sessions.record_json`);
    }
    if (!isRecord(record) || !mappings.some((mapping) => record.agentName === mapping.from))
      continue;
    const sessionPaths = resolveV2SessionArtifactPathsSync(dataDir, row.session_id);
    const target = path.join(sessionBackupDir, row.session_id);
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    backupSessionFiles(sessionPaths, target);
  }
  for (const session of discoverAffectedLedgerSessions(dataDir, mappings)) {
    const target = path.join(sessionBackupDir, session.sessionId);
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    backupSessionFiles(session.paths, target);
  }
}

function backupSessionFiles(paths: { ledger: string; snapshot: string }, target: string): void {
  for (const file of [paths.ledger, paths.snapshot]) {
    const targetFile = path.join(target, path.basename(file));
    if (fs.existsSync(file) && !fs.existsSync(targetFile)) fs.copyFileSync(file, targetFile);
  }
}

function backupMemoryTracking(dataDir: string, backupDir: string): void {
  const trackingDir = path.join(dataDir, 'memory', 'tracking');
  if (fs.existsSync(trackingDir)) {
    const target = path.join(backupDir, 'memory', 'tracking');
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const file of fs.readdirSync(trackingDir)) {
      const targetFile = path.join(target, file);
      if (file.endsWith('.json') && !fs.existsSync(targetFile))
        fs.copyFileSync(path.join(trackingDir, file), targetFile);
    }
  }
}

function backupMappedPlainDirectory(source: string, target: string): void {
  if (hasPublishedBackupTarget(target)) return;
  const staging = `${target}.agent-name-conflict-staging`;
  removeStagingTree(staging);

  const sourceMetadata = fs.lstatSync(source);
  if (sourceMetadata.isSymbolicLink()) {
    publishTopLevelSymlinkBackup(source, staging, target);
    return;
  }
  if (sourceMetadata.isDirectory()) {
    copyDirectoryContentsForBackup(source, staging);
    fs.renameSync(staging, target);
    return;
  }
  if (sourceMetadata.isFile()) {
    fs.copyFileSync(source, staging);
    fs.renameSync(staging, target);
  }
}

/**
 * A root `agent.md` with denied read access is a per-Agent configuration
 * failure: preserve it by rename, leave a recovery marker in the backup, and
 * allow startup to report the bounded configuration diagnostic later. Every
 * other source or destination failure remains a migration failure.
 */
function backupMappedAgentDirectory(source: string, target: string): void {
  // Backups are immutable once published. Their existence means a previous
  // invocation completed the entire Agent directory backup.
  if (hasPublishedBackupTarget(target)) return;

  const staging = `${target}.agent-name-conflict-staging`;

  // Publish only a complete directory. Failed copies remain in staging, so a
  // retry cannot mistake a partial directory for a complete backup.
  removeStagingTree(staging);
  const sourceMetadata = fs.lstatSync(source);
  if (sourceMetadata.isSymbolicLink()) {
    publishTopLevelSymlinkBackup(source, staging, target);
    return;
  }
  if (!sourceMetadata.isDirectory()) {
    if (sourceMetadata.isFile()) {
      fs.copyFileSync(source, staging);
      fs.renameSync(staging, target);
    }
    return;
  }

  const sourceAgentDefinition = path.resolve(source, ROOT_AGENT_DEFINITION_FILE);
  const definition = inspectRootAgentDefinitionForBackup(sourceAgentDefinition);

  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const rootEntries = fs.readdirSync(source).sort();
  const reservedNames = new Set(rootEntries);
  if (definition.status === 'unreadable') {
    reservedNames.add(UNREADABLE_ROOT_AGENT_DEFINITION_MARKER_FILE);
  }
  for (const entryName of rootEntries) {
    const sourceEntry = path.join(source, entryName);
    if (path.resolve(sourceEntry) === sourceAgentDefinition) continue;
    copyDirectoryChildForBackup({
      sourceEntry,
      targetDir: staging,
      entryName,
      reservedNames,
    });
  }
  backupRootAgentDefinition({
    sourceAgentDefinition,
    staging,
    definition,
    reservedNames,
  });
  fs.renameSync(staging, target);
}

function inspectRootAgentDefinitionForBackup(source: string): RootAgentDefinitionBackup {
  const metadata = readRootAgentDefinitionMetadata(source);
  if ('status' in metadata) return metadata;
  if (metadata.isSymbolicLink()) return inspectRootAgentDefinitionSymlink(source);
  if (metadata.isDirectory()) return { status: 'directory' };
  if (!metadata.isFile()) return { status: 'ignored' };
  return verifyRootAgentDefinitionReadableFile(source);
}

function readRootAgentDefinitionMetadata(
  source: string,
): fs.Stats | Extract<RootAgentDefinitionBackup, { readonly status: 'missing' | 'unreadable' }> {
  try {
    return fs.lstatSync(source);
  } catch (error) {
    const knownFailure = rootAgentDefinitionAccessFailure(error);
    if (knownFailure) return knownFailure;
    throw error;
  }
}

function inspectRootAgentDefinitionSymlink(source: string): RootAgentDefinitionBackup {
  try {
    return { status: 'symlink', linkTarget: fs.readlinkSync(source) };
  } catch (error) {
    const knownFailure = rootAgentDefinitionAccessFailure(error);
    if (knownFailure) return knownFailure;
    if (errorCode(error) === 'ENOSYS') {
      return { status: 'symlink', linkTarget: null, reason: 'ENOSYS' };
    }
    throw error;
  }
}

function verifyRootAgentDefinitionReadableFile(
  source: string,
): Extract<RootAgentDefinitionBackup, { readonly status: 'file' | 'missing' | 'unreadable' }> {
  let descriptor: number;
  try {
    descriptor = fs.openSync(source, 'r');
  } catch (error) {
    const knownFailure = rootAgentDefinitionAccessFailure(error);
    if (knownFailure) return knownFailure;
    throw error;
  }
  fs.closeSync(descriptor);
  return { status: 'file' };
}

function backupRootAgentDefinition(input: {
  sourceAgentDefinition: string;
  staging: string;
  definition: RootAgentDefinitionBackup;
  reservedNames: ReadonlySet<string>;
}): void {
  const { sourceAgentDefinition, staging, definition, reservedNames } = input;
  const stagedTarget = path.join(staging, ROOT_AGENT_DEFINITION_FILE);
  switch (definition.status) {
    case 'file':
      fs.copyFileSync(sourceAgentDefinition, stagedTarget);
      return;
    case 'directory':
      copyDirectoryContentsForBackup(sourceAgentDefinition, stagedTarget);
      return;
    case 'symlink':
      backupRootAgentDefinitionSymlink({
        sourceAgentDefinition,
        staging,
        linkTarget: definition.linkTarget,
        fallbackReason: definition.reason,
        reservedNames,
      });
      return;
    case 'unreadable':
      writeUnreadableRootAgentDefinitionMarker(staging);
      break;
    case 'missing':
    case 'ignored':
      break;
  }
}

function backupRootAgentDefinitionSymlink(input: {
  sourceAgentDefinition: string;
  staging: string;
  linkTarget: string | null;
  fallbackReason?: SymlinkSkipReason;
  reservedNames: ReadonlySet<string>;
}): void {
  const { sourceAgentDefinition, staging, linkTarget, fallbackReason, reservedNames } = input;
  const stagedTarget = path.join(staging, ROOT_AGENT_DEFINITION_FILE);
  let skipReason = fallbackReason;
  if (linkTarget !== null && !skipReason) {
    const created = tryCreateSymlink(linkTarget, sourceAgentDefinition, stagedTarget);
    if (created === 'created') return;
    skipReason = created;
  }
  fallbackRootSymlinkContent({
    sourceAgentDefinition,
    staging,
    stagedTarget,
    linkTarget,
    reason: skipReason ?? 'EPERM',
    reservedNames,
  });
}

function fallbackRootSymlinkContent(input: {
  sourceAgentDefinition: string;
  staging: string;
  stagedTarget: string;
  linkTarget: string | null;
  reason: SymlinkSkipReason;
  reservedNames: ReadonlySet<string>;
}): void {
  const targetState = inspectDereferencedRootTarget(input.sourceAgentDefinition);
  if (targetState === 'unreadable') {
    writeUnreadableRootAgentDefinitionMarker(input.staging);
    return;
  }
  if (targetState === 'readable_file') {
    fs.copyFileSync(input.sourceAgentDefinition, input.stagedTarget);
  }
  writeSymlinkSkippedMarker({
    targetDir: input.staging,
    entryName: ROOT_AGENT_DEFINITION_FILE,
    reservedNames: input.reservedNames,
    reason: input.reason,
    linkTarget: input.linkTarget,
  });
}

function inspectDereferencedRootTarget(
  source: string,
): 'readable_file' | 'unreadable' | 'skipped_target' {
  let targetStat: fs.Stats;
  try {
    targetStat = fs.statSync(source);
  } catch (error) {
    if (isAccessDeniedError(error)) return 'unreadable';
    if (isBrokenSymlinkTargetError(error)) return 'skipped_target';
    throw error;
  }
  if (!targetStat.isFile()) return 'skipped_target';
  const fileAccess = verifyRootAgentDefinitionReadableFile(source);
  if (fileAccess.status === 'unreadable') return 'unreadable';
  return fileAccess.status === 'file' ? 'readable_file' : 'skipped_target';
}

function writeUnreadableRootAgentDefinitionMarker(staging: string): void {
  fs.writeFileSync(
    path.join(staging, UNREADABLE_ROOT_AGENT_DEFINITION_MARKER_FILE),
    UNREADABLE_ROOT_AGENT_DEFINITION_MARKER,
    { mode: 0o600 },
  );
}

function copyDirectoryContentsForBackup(sourceDir: string, targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const entries = fs.readdirSync(sourceDir).sort();
  const reservedNames = new Set(entries);
  for (const entryName of entries) {
    copyDirectoryChildForBackup({
      sourceEntry: path.join(sourceDir, entryName),
      targetDir,
      entryName,
      reservedNames,
    });
  }
}

function copyDirectoryChildForBackup(input: {
  sourceEntry: string;
  targetDir: string;
  entryName: string;
  reservedNames: ReadonlySet<string>;
}): void {
  const metadata = lstatOptional(input.sourceEntry);
  if (!metadata) return;
  if (metadata.isSymbolicLink()) {
    copySymlinkChildForBackup(input);
    return;
  }
  const targetEntry = path.join(input.targetDir, input.entryName);
  if (metadata.isDirectory()) {
    copyDirectoryContentsForBackup(input.sourceEntry, targetEntry);
    return;
  }
  if (metadata.isFile()) {
    fs.copyFileSync(input.sourceEntry, targetEntry);
  }
}

function copySymlinkChildForBackup(input: {
  sourceEntry: string;
  targetDir: string;
  entryName: string;
  reservedNames: ReadonlySet<string>;
}): void {
  const readResult = readSymlinkTargetForBackup(input.sourceEntry);
  if (readResult.status === 'skipped') {
    writeSymlinkSkippedMarker({
      targetDir: input.targetDir,
      entryName: input.entryName,
      reservedNames: input.reservedNames,
      reason: readResult.reason,
      linkTarget: null,
    });
    return;
  }
  const targetEntry = path.join(input.targetDir, input.entryName);
  const created = tryCreateSymlink(readResult.linkTarget, input.sourceEntry, targetEntry);
  if (created === 'created') return;
  writeSymlinkSkippedMarker({
    targetDir: input.targetDir,
    entryName: input.entryName,
    reservedNames: input.reservedNames,
    reason: created,
    linkTarget: readResult.linkTarget,
  });
}

function publishTopLevelSymlinkBackup(source: string, staging: string, target: string): void {
  const entryName = path.basename(target);
  const readResult = readSymlinkTargetForBackup(source);
  if (readResult.status === 'target') {
    const created = tryCreateSymlink(readResult.linkTarget, source, staging);
    if (created === 'created') {
      fs.renameSync(staging, target);
      return;
    }
    publishTopLevelSymlinkMarker(staging, target, {
      entryName,
      reason: created,
      linkTarget: readResult.linkTarget,
    });
    return;
  }
  publishTopLevelSymlinkMarker(staging, target, {
    entryName,
    reason: readResult.reason,
    linkTarget: null,
  });
}

function publishTopLevelSymlinkMarker(
  staging: string,
  target: string,
  marker: { entryName: string; reason: SymlinkSkipReason; linkTarget: string | null },
): void {
  const markerStaging = `${staging}.symlink.json`;
  fs.writeFileSync(
    markerStaging,
    formatSymlinkSkippedMarker(marker.entryName, marker.reason, marker.linkTarget),
    { mode: 0o600 },
  );
  fs.renameSync(markerStaging, `${target}.symlink.json`);
}

function readSymlinkTargetForBackup(
  sourceEntry: string,
):
  | { readonly status: 'target'; readonly linkTarget: string }
  | { readonly status: 'skipped'; readonly reason: SymlinkSkipReason } {
  try {
    return { status: 'target', linkTarget: fs.readlinkSync(sourceEntry) };
  } catch (error) {
    const reason = symlinkPrivilegeFailureCode(error);
    if (reason) return { status: 'skipped', reason };
    throw error;
  }
}

function tryCreateSymlink(
  linkTarget: string,
  sourceEntry: string,
  targetEntry: string,
): 'created' | SymlinkSkipReason {
  const symlinkType = resolveWindowsSymlinkType(sourceEntry);
  try {
    if (symlinkType) fs.symlinkSync(linkTarget, targetEntry, symlinkType);
    else fs.symlinkSync(linkTarget, targetEntry);
    return 'created';
  } catch (error) {
    const reason = symlinkPrivilegeFailureCode(error);
    if (!reason) throw error;
    fs.rmSync(targetEntry, { force: true });
    return reason;
  }
}

function resolveWindowsSymlinkType(sourceEntry: string): 'dir' | 'file' | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    return fs.statSync(sourceEntry).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'file';
  }
}

function writeSymlinkSkippedMarker(input: {
  targetDir: string;
  entryName: string;
  reservedNames: ReadonlySet<string>;
  reason: SymlinkSkipReason;
  linkTarget: string | null;
}): void {
  const markerPath = resolveSymlinkMarkerPath(
    input.targetDir,
    input.entryName,
    input.reservedNames,
  );
  fs.writeFileSync(
    markerPath,
    formatSymlinkSkippedMarker(input.entryName, input.reason, input.linkTarget),
    { mode: 0o600 },
  );
}

function formatSymlinkSkippedMarker(
  entryName: string,
  reason: SymlinkSkipReason,
  linkTarget: string | null,
): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      source: entryName,
      status: 'symlink_skipped',
      reason,
      linkTarget,
      recovery: 'The original symbolic link remains in the renamed directory.',
    },
    null,
    2,
  )}\n`;
}

function resolveSymlinkMarkerPath(
  targetDir: string,
  entryName: string,
  reservedNames: ReadonlySet<string>,
): string {
  const baseCandidate = `${entryName}.symlink.json`;
  if (!reservedNames.has(baseCandidate) && !lstatOptional(path.join(targetDir, baseCandidate))) {
    return path.join(targetDir, baseCandidate);
  }
  let suffix = 2;
  let candidate = `${entryName}.symlink.${suffix}.json`;
  while (reservedNames.has(candidate) || Boolean(lstatOptional(path.join(targetDir, candidate)))) {
    suffix += 1;
    candidate = `${entryName}.symlink.${suffix}.json`;
  }
  return path.join(targetDir, candidate);
}

function hasPublishedBackupTarget(target: string): boolean {
  return Boolean(lstatOptional(target) ?? lstatOptional(`${target}.symlink.json`));
}

function removeStagingTree(staging: string): void {
  rmTreeForceWritable(staging);
  rmTreeForceWritable(`${staging}.symlink.json`);
}

function rmTreeForceWritable(targetPath: string): void {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch (error) {
    if (!isAccessDeniedError(error)) throw error;
    makeTreeWritableBestEffort(targetPath);
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
}

function makeTreeWritableBestEffort(targetPath: string): void {
  const metadata = lstatOptional(targetPath);
  if (!metadata || metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    unlockDirectoryEntriesBestEffort(targetPath);
    return;
  }
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // Best-effort unlock before the authoritative rmSync retry.
  }
}

function unlockDirectoryEntriesBestEffort(directoryPath: string): void {
  try {
    fs.chmodSync(directoryPath, 0o700);
    for (const entry of fs.readdirSync(directoryPath)) {
      makeTreeWritableBestEffort(path.join(directoryPath, entry));
    }
  } catch {
    // Best-effort unlock before the authoritative rmSync retry.
  }
}

function lstatOptional(targetPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function rootAgentDefinitionAccessFailure(
  error: unknown,
): Extract<RootAgentDefinitionBackup, { readonly status: 'missing' | 'unreadable' }> | undefined {
  if (isAccessDeniedError(error)) return { status: 'unreadable' };
  if (errorCode(error) === 'ENOENT') return { status: 'missing' };
  return undefined;
}

function symlinkPrivilegeFailureCode(error: unknown): SymlinkSkipReason | undefined {
  const code = errorCode(error);
  if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') return code;
  return undefined;
}

function isAccessDeniedError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EACCES' || code === 'EPERM';
}

function isBrokenSymlinkTargetError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR';
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function backupSqlite(db: DatabaseLike, target: string): void {
  if (fs.existsSync(target)) return;
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    db.prepare('VACUUM INTO ?').run(temporary);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function applyDirectoryAndPrimaryRename(
  dataDir: string,
  db: DatabaseLike,
  mapping: AgentNameMapping,
  nowMs: () => number,
): void {
  const agentsDir = path.join(dataDir, 'agents');
  const sourceDir = path.join(agentsDir, mapping.from);
  const targetDir = path.join(agentsDir, mapping.to);
  const stagingDir = path.join(agentsDir, `.agent-name-conflict-${mapping.from}.tmp`);
  const credentialsDir = path.join(dataDir, 'credentials');
  const sourceCredentialsDir = path.join(credentialsDir, mapping.from);
  const targetCredentialsDir = path.join(credentialsDir, mapping.to);
  const stagingCredentialsDir = path.join(
    credentialsDir,
    `.agent-name-conflict-${mapping.from}.tmp`,
  );
  const sourceRow = db
    .prepare('SELECT creation_source FROM agents WHERE agent_name = ?')
    .get(mapping.from) as { creation_source?: unknown } | undefined;
  const targetRow = db
    .prepare('SELECT creation_source FROM agents WHERE agent_name = ?')
    .get(mapping.to) as { creation_source?: unknown } | undefined;

  if (sourceRow && targetRow) {
    throw new Error(`rename_target_already_exists:${mapping.from}:${mapping.to}`);
  }
  checkRenameTarget(
    { source: sourceDir, staging: stagingDir, target: targetDir },
    `rename_directory_target_already_exists:${mapping.from}:${mapping.to}`,
  );
  checkRenameTarget(
    { source: sourceCredentialsDir, staging: stagingCredentialsDir, target: targetCredentialsDir },
    `rename_credentials_target_already_exists:${mapping.from}:${mapping.to}`,
  );
  renameIfMissing(sourceDir, stagingDir);
  renameIfMissing(sourceCredentialsDir, stagingCredentialsDir);
  if (sourceRow) {
    db.prepare('UPDATE agents SET agent_name = ?, updated_at = ? WHERE agent_name = ?').run(
      mapping.to,
      nowMs(),
      mapping.from,
    );
  }
  renameIfMissing(stagingDir, targetDir);
  renameIfMissing(stagingCredentialsDir, targetCredentialsDir);
  if (sourceRow && !db.prepare('SELECT 1 FROM agents WHERE agent_name = ?').get(mapping.to)) {
    throw new Error(`rename_primary_row_missing:${mapping.from}:${mapping.to}`);
  }
  mapping.stage = 'renamed';
  // The caller persists the manifest at the next phase boundary. Directory
  // staging and the fixed mapping make a retry deterministic even if the
  // process exits before that write.
}

function checkRenameTarget(
  paths: { source: string; staging: string; target: string },
  message: string,
): void {
  if (
    (fs.existsSync(paths.source) || fs.existsSync(paths.staging)) &&
    fs.existsSync(paths.target)
  ) {
    throw new Error(message);
  }
}

function renameIfMissing(source: string, target: string): void {
  if (fs.existsSync(source) && !fs.existsSync(target)) fs.renameSync(source, target);
}

export function rewritePrimaryAgentDatabaseReferences(
  db: DatabaseLike,
  mappings: AgentNameMapping[],
): number {
  let updated = 0;
  for (const table of listTables(db)) {
    // `agents.agent_name` is handled by applyDirectoryAndPrimaryRename. Every
    // other legacy table that carries the same foreign key must move in the
    // same SQLite transaction so a key collision rolls back the whole DB.
    if (table === 'agents') continue;
    if (!tableColumns(db, table).has('agent_name')) continue;
    for (const mapping of mappings) {
      const result = db
        .prepare(`UPDATE ${quoteIdentifier(table)} SET agent_name = ? WHERE agent_name = ?`)
        .run(mapping.to, mapping.from) as { changes?: number };
      updated += result.changes ?? 0;
    }
  }
  updated += rewritePrimaryPinnedItemsPreference(db, mappings);
  return updated;
}

function rewritePrimaryPinnedItemsPreference(
  db: DatabaseLike,
  mappings: AgentNameMapping[],
): number {
  if (!tableExists(db, 'preferences')) return 0;
  const columns = tableColumns(db, 'preferences');
  if (!columns.has('key') || !columns.has('value')) return 0;
  const row = db
    .prepare('SELECT rowid, value FROM preferences WHERE key = ?')
    .get('pinned-items-order') as { rowid?: unknown; value?: unknown } | undefined;
  if (typeof row?.rowid !== 'number' || typeof row.value !== 'string') return 0;
  const parsed = parseJsonValueOrThrow(row.value, 'preferences.pinned-items-order');
  if (!Array.isArray(parsed)) return 0;
  let changed = false;
  let count = 0;
  const next = parsed.map((item) => {
    if (!isRecord(item) || item.type !== 'agent' || typeof item.id !== 'string') return item;
    const mapped = mapAgentName(item.id, mappings);
    if (mapped === item.id) return item;
    changed = true;
    count += 1;
    return { ...item, id: mapped };
  });
  if (!changed) return 0;
  db.prepare('UPDATE preferences SET value = ? WHERE rowid = ?').run(
    JSON.stringify(next),
    row.rowid,
  );
  return count;
}

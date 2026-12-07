import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { writeFileAtomically } from '../../../../../infra/file/atomic-write.js';
import {
  canonicalActiveHistoryRevision,
  type CanonicalHistoryEnvelope,
} from '../../../sessions/representation/canonical-history-contract.js';
import { safeHistoryPathSegment, type SessionHistoryPaths } from '../session-history-paths.js';

export interface HistoryMutationStagingManifest {
  readonly schemaVersion: 1;
  readonly kind: 'rewind';
  readonly sessionId: string;
  readonly operationId: string;
  readonly sourceGeneration: number;
  readonly generation: number;
  readonly sourceRevision: string;
  readonly targetRevision: string;
  readonly snapshots: readonly HistoryMutationStagingSnapshot[];
  readonly operationData?: unknown;
  readonly previousRewindHash?: string | null;
}

interface HistoryMutationStagingSnapshot {
  readonly generation: number;
  readonly fileName: string;
  readonly revision: string;
}

interface RewindStagingInput {
  readonly sessionId: string;
  readonly operationId: string;
  readonly sourceGeneration?: number;
  readonly generation: number;
  readonly expectedRevision: string;
  readonly active: readonly CanonicalHistoryEnvelope[];
  readonly snapshots: readonly HistoryMutationStagingSnapshot[];
  readonly operationData?: unknown;
  readonly previousRewindHash?: string | null;
}

const STAGING_DIRECTORY_PREFIX = '.history-mutation-';
const HISTORY_MUTATION_PUBLISHED_FILE = 'published.json';

/** Cleanup evidence is best effort and can never make a completed rewind fail. */
export async function markHistoryMutationPublished(
  stagingDir: string,
  targetRevision: string,
): Promise<void> {
  try {
    await writeFile(
      join(stagingDir, HISTORY_MUTATION_PUBLISHED_FILE),
      JSON.stringify({ targetRevision }),
      { flag: 'wx' },
    );
  } catch {
    // Missing evidence keeps the receipt; the active history is already committed.
  }
}

const CURRENT_REWIND_FILE = '.history-current-rewind.json';
const REWIND_OWNERSHIP_FILE = 'ownership.json';

interface RewindOwnership {
  readonly schemaVersion: 1;
  readonly operationIdHash: string;
  readonly previousRewindHash: string | null;
}

function rewindHash(operationId: string): string {
  return createHash('sha256').update(operationId).digest('hex');
}

/** Bounded metadata only; old development markers stored the raw operation id. */
export async function readCurrentHistoryRewind(sessionDir: string): Promise<string | undefined> {
  const file = join(sessionDir, CURRENT_REWIND_FILE);
  try {
    await lstat(file);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const value = await readReceiptObject(file, 1024);
  if (isRecord(value) && value.schemaVersion === 1) {
    if (isRewindHash(value.operationIdHash)) return value.operationIdHash;
    if (typeof value.operationId === 'string') return rewindHash(value.operationId);
  }
  throw new Error('Invalid history rewind ownership marker');
}

/** Both the full manifest and this small proof retain the predecessor for interrupted commits. */
export async function commitHistoryRewindOwnership(
  sessionDir: string,
  stagingDir: string,
  manifest: HistoryMutationStagingManifest,
): Promise<void> {
  if (manifest.previousRewindHash === undefined) throw new Error('Missing rewind predecessor');
  const operationIdHash = rewindHash(manifest.operationId);
  const ownership: RewindOwnership = {
    schemaVersion: 1,
    operationIdHash,
    previousRewindHash: manifest.previousRewindHash,
  };
  await writeFileAtomically(join(stagingDir, REWIND_OWNERSHIP_FILE), JSON.stringify(ownership), {
    mode: 0o600,
  });
  await writeFileAtomically(
    join(sessionDir, CURRENT_REWIND_FILE),
    JSON.stringify({ schemaVersion: 1, operationIdHash }),
    { mode: 0o600 },
  );
}

/** The staged successor can finish claiming ownership after a crash between the two writes. */
export async function resumeHistoryRewindOwnership(
  sessionDir: string,
  stagingDir: string,
  manifest: HistoryMutationStagingManifest,
): Promise<void> {
  const current = await readCurrentHistoryRewind(sessionDir);
  const own = rewindHash(manifest.operationId);
  const predecessor = manifest.previousRewindHash;
  if (!canResumeHistoryRewind(current, own, predecessor)) throw supersededRewind();
  if (predecessor !== undefined)
    await commitHistoryRewindOwnership(sessionDir, stagingDir, manifest);
}

/** Recovery and reclamation must agree on which operation can still resume. */
function canResumeHistoryRewind(
  current: string | undefined,
  own: string,
  predecessor: string | null | undefined,
): boolean {
  return (
    current === own ||
    (current === undefined
      ? predecessor === undefined || predecessor === null
      : current === predecessor)
  );
}

export async function assertCurrentHistoryRewind(
  sessionDir: string,
  operationId: string,
): Promise<void> {
  const current = await readCurrentHistoryRewind(sessionDir);
  if (current !== undefined && current !== rewindHash(operationId)) throw supersededRewind();
}

function supersededRewind(): Error {
  return new Error('Canonical history rewind was superseded by a newer operation');
}

/** Pending/unknown receipts use only small proofs; the payload is decoded only before reclamation. */
export async function readHistoryMutationReceiptState(
  stagingDir: string,
  sessionId: string,
): Promise<
  { manifest: HistoryMutationStagingManifest; published: boolean; superseded: boolean } | undefined
> {
  try {
    const proof = await readReclaimProof(stagingDir);
    if (!proof) return undefined;
    const manifest = await readStagingManifest(stagingDir, sessionId);
    if (!manifest) return undefined;
    const published = proof.publishedRevision === manifest.targetRevision;
    const superseded = matchesSupersededProof(proof.ownership, manifest);
    return published || superseded ? { manifest, published, superseded } : undefined;
  } catch {
    return undefined;
  }
}

async function readReclaimProof(
  stagingDir: string,
): Promise<{ publishedRevision?: string; ownership?: RewindOwnership } | undefined> {
  const published = await readReceiptObject(
    join(stagingDir, HISTORY_MUTATION_PUBLISHED_FILE),
    64 * 1024,
  );
  if (isRecord(published) && typeof published.targetRevision === 'string')
    return { publishedRevision: published.targetRevision };
  const value = await readReceiptObject(join(stagingDir, REWIND_OWNERSHIP_FILE), 1024);
  if (!isRewindOwnership(value)) return undefined;
  const current = await readCurrentHistoryRewind(dirname(stagingDir));
  // A missing current marker is insufficient proof for deletion, even if recovery rejects it.
  if (
    current === undefined ||
    canResumeHistoryRewind(current, value.operationIdHash, value.previousRewindHash)
  )
    return undefined;
  return { ownership: value };
}

function matchesSupersededProof(
  ownership: RewindOwnership | undefined,
  manifest: HistoryMutationStagingManifest,
): boolean {
  return Boolean(
    ownership &&
    !isTurnRetraction(manifest.operationData) &&
    ownership.operationIdHash === rewindHash(manifest.operationId) &&
    ownership.previousRewindHash === manifest.previousRewindHash,
  );
}

async function readStagingManifest(
  stagingDir: string,
  sessionId: string,
): Promise<HistoryMutationStagingManifest | undefined> {
  const raw = await readReceiptFile(join(stagingDir, 'manifest.json'));
  if (raw === undefined) return undefined;
  const value: unknown = JSON.parse(raw);
  if (
    !isRecord(value) ||
    typeof value.operationId !== 'string' ||
    historyMutationStagingDirectoryName(value.operationId) !== basename(stagingDir)
  )
    return undefined;
  return decodeHistoryMutationManifestValue(value, { sessionId, operationId: value.operationId });
}

export function isTurnRetraction(data: unknown): boolean {
  return isRecord(data) && data.semanticMutation === 'retract-turn';
}

function isRewindHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function isOptionalRewindHash(value: unknown): boolean {
  return value === undefined || value === null || isRewindHash(value);
}

function isRewindOwnership(value: unknown): value is RewindOwnership {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    isRewindHash(value.operationIdHash) &&
    value.previousRewindHash !== undefined &&
    isOptionalRewindHash(value.previousRewindHash)
  );
}

async function readReceiptObject(path: string, maxBytes: number): Promise<unknown> {
  try {
    const raw = await readReceiptFile(path, maxBytes);
    return raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function readReceiptFile(
  path: string,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    return info.isFile() && info.size <= maxBytes ? readFile(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** Name of one operation's staging directory inside its Session directory. */
export function historyMutationStagingDirectoryName(operationId: string): string {
  return `${STAGING_DIRECTORY_PREFIX}${safeHistoryPathSegment(operationId)}`;
}

/** True only for names that {@link historyMutationStagingDirectoryName} can produce. */
export function isHistoryMutationStagingDirectoryName(name: string): boolean {
  if (!name.startsWith(STAGING_DIRECTORY_PREFIX)) return false;
  const segment = name.slice(STAGING_DIRECTORY_PREFIX.length);
  return safeHistoryPathSegment(segment) === segment;
}

export function historyMutationStagingPaths(
  paths: SessionHistoryPaths,
  operationId: string,
): SessionHistoryPaths {
  const sessionDir = join(paths.sessionDir, historyMutationStagingDirectoryName(operationId));
  return {
    ...paths,
    sessionDir,
    manifest: join(sessionDir, 'manifest.json'),
    messages: join(sessionDir, 'messages.jsonl'),
    snapshots: join(sessionDir, 'snapshots'),
    reports: join(sessionDir, 'reports'),
  };
}

export function toHistoryMutationStagingManifest(
  input: RewindStagingInput,
): HistoryMutationStagingManifest {
  return {
    schemaVersion: 1,
    kind: 'rewind',
    sessionId: input.sessionId,
    operationId: input.operationId,
    sourceGeneration: input.sourceGeneration ?? input.generation,
    generation: input.generation,
    sourceRevision: input.expectedRevision,
    targetRevision: canonicalActiveHistoryRevision(input.active),
    snapshots: input.snapshots.map(({ generation, fileName, revision }) => ({
      generation,
      fileName,
      revision,
    })),
    ...(input.operationData === undefined ? {} : { operationData: input.operationData }),
    ...(input.previousRewindHash === undefined
      ? {}
      : { previousRewindHash: input.previousRewindHash }),
  };
}

export function decodeHistoryMutationStagingManifest(
  raw: string,
  expected: { readonly sessionId: string; readonly operationId: string },
): HistoryMutationStagingManifest {
  return decodeHistoryMutationManifestValue(JSON.parse(raw), expected);
}

function decodeHistoryMutationManifestValue(
  value: unknown,
  expected: { readonly sessionId: string; readonly operationId: string },
): HistoryMutationStagingManifest {
  if (!isManifest(value, expected)) {
    throw new Error('Invalid history mutation staging manifest');
  }
  const snapshots = value.snapshots.map(decodeSnapshot);
  return {
    schemaVersion: 1,
    kind: 'rewind',
    sessionId: expected.sessionId,
    operationId: expected.operationId,
    sourceGeneration: value.sourceGeneration ?? value.generation,
    generation: value.generation,
    sourceRevision: value.sourceRevision,
    targetRevision: value.targetRevision,
    snapshots,
    ...(value.operationData === undefined ? {} : { operationData: value.operationData }),
    ...(value.previousRewindHash === undefined
      ? {}
      : { previousRewindHash: value.previousRewindHash }),
  };
}

type EncodedManifest = Omit<HistoryMutationStagingManifest, 'snapshots' | 'sourceGeneration'> & {
  readonly sourceGeneration?: number;
  readonly snapshots: readonly unknown[];
};

function isManifest(
  value: unknown,
  expected: { readonly sessionId: string; readonly operationId: string },
): value is EncodedManifest {
  return isManifestIdentity(value, expected) && hasManifestPayload(value);
}

function isManifestIdentity(
  value: unknown,
  expected: { readonly sessionId: string; readonly operationId: string },
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    value.kind === 'rewind' &&
    value.sessionId === expected.sessionId &&
    value.operationId === expected.operationId
  );
}

function hasManifestPayload(value: Record<string, unknown>): value is EncodedManifest {
  return (
    typeof value.generation === 'number' &&
    Number.isSafeInteger(value.generation) &&
    (value.sourceGeneration === undefined ||
      (typeof value.sourceGeneration === 'number' &&
        Number.isSafeInteger(value.sourceGeneration) &&
        value.sourceGeneration >= 0)) &&
    typeof value.sourceRevision === 'string' &&
    typeof value.targetRevision === 'string' &&
    Array.isArray(value.snapshots) &&
    isOptionalRewindHash(value.previousRewindHash)
  );
}

function decodeSnapshot(value: unknown): HistoryMutationStagingSnapshot {
  if (!isSnapshot(value)) throw new Error('Invalid history mutation staging snapshot');
  return value;
}

function isSnapshot(value: unknown): value is HistoryMutationStagingSnapshot {
  return (
    isRecord(value) &&
    typeof value.generation === 'number' &&
    Number.isSafeInteger(value.generation) &&
    typeof value.fileName === 'string' &&
    typeof value.revision === 'string'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { READ_MAX_LINE_CHARS } from '@mavis/agent-tools/read-contract';
import {
  TOOL_OUTPUT_READABLE_FORMAT,
  boundedTextChunks,
  hasLineExceedingReadLimit,
  readableArtifactLines,
  toolOutputArtifactNames,
  toolOutputImageArtifactName,
} from '@mavis/harness/compaction';

const TOOL_OUTPUT_DIRECTORY = 'tool-outputs';
const READABLE_WRITE_BATCH_BYTES = 64 * 1_024;

interface ArtifactDescription {
  readonly bytes: number;
  readonly sha256: string;
}

export interface ToolOutputArtifactRepositoryOptions {
  readonly resolveSessionReportsDirectory: (sessionId: string) => string | Promise<string>;
  /** The directory under `reports/` the artifacts go into; `tool-outputs` by default. */
  readonly directoryName?: string;
  /**
   * Read-only lookup of the Session reports directory: must not bind history,
   * create directories or write manifests. Used to publish the Session's read
   * grant, which runs on every tool call. Without it no grant is published.
   */
  readonly inspectSessionReportsDirectory?: (sessionId: string) => Promise<string | undefined>;
}

interface ReadableDirectoryLocation {
  readonly reports: string;
  readonly directory: string;
}

/** Located read-grant paths kept per process; each entry is a short path pair. */
const READABLE_DIRECTORY_CACHE_LIMIT = 512;

export interface ToolOutputArtifactWriteInput {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly agentName?: string;
  readonly workspaceDir?: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: unknown;
  readonly text: string;
  readonly originalBytes: number;
  readonly sensitive: boolean;
  /** One of several artifacts of the same call (for example `result-01`). */
  readonly part?: string;
}

export interface ToolOutputImageWriteInput {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** Base64 image data. */
  readonly data: string;
  readonly mimeType: string;
}

/** Persists oversized tool text under the Session-owned reports directory. */
export class ToolOutputArtifactRepository {
  private readonly readableDirectories = new Map<string, ReadableDirectoryLocation>();

  private readonly directoryName: string;

  constructor(private readonly options: ToolOutputArtifactRepositoryOptions) {
    this.directoryName = options.directoryName ?? TOOL_OUTPUT_DIRECTORY;
  }

  async write(input: ToolOutputArtifactWriteInput) {
    const canonicalDirectory = await this.resolveDirectory(input.sessionId);
    const identity = toolOutputArtifactNames(input);
    const artifactPath = join(canonicalDirectory, identity.fileName);
    await ensureRawArtifact(artifactPath, input.text, identity.contentSha256);

    if (hasLineExceedingReadLimit(input.text, READ_MAX_LINE_CHARS)) {
      const readablePath = join(canonicalDirectory, identity.readableFileName);
      await ensureReadableArtifact(readablePath, input.text, {
        originalBytes: Buffer.byteLength(input.text),
        contentSha256: identity.contentSha256,
      });
      return {
        reference: readablePath,
        metadata: {
          artifact_kind: 'tool_output',
          sensitive: input.sensitive,
          content_sha256: identity.contentSha256,
          read_format: TOOL_OUTPUT_READABLE_FORMAT,
          raw_reference: artifactPath,
        },
      };
    }

    return {
      reference: artifactPath,
      metadata: {
        artifact_kind: 'tool_output',
        sensitive: input.sensitive,
        content_sha256: identity.contentSha256,
      },
    };
  }

  /** Persists a tool result image so history can name a file instead of carrying it. */
  async writeImage(input: ToolOutputImageWriteInput): Promise<{ readonly reference: string }> {
    const canonicalDirectory = await this.resolveDirectory(input.sessionId);
    const bytes = Buffer.from(input.data, 'base64');
    const contentSha256 = createHash('sha256').update(bytes).digest('hex');
    const artifactPath = join(
      canonicalDirectory,
      toolOutputImageArtifactName({ ...input, contentSha256 }),
    );
    const expected = { bytes: bytes.length, sha256: contentSha256 };
    const existing = await readSafeFileInfo(artifactPath, 'Existing tool output image');
    if (existing) {
      await verifyArtifactInfo(artifactPath, existing, expected, 'Existing tool output image');
    } else {
      await publishArtifactAtomically(
        artifactPath,
        'Existing tool output image',
        async (handle) => {
          await handle.writeFile(bytes);
          return expected;
        },
      );
    }
    return { reference: artifactPath };
  }

  /** Where this Session's tool output is written; it may not exist yet. */
  async directory(sessionId: string): Promise<string> {
    return join(await this.options.resolveSessionReportsDirectory(sessionId), this.directoryName);
  }

  /**
   * The Session's own tool-output directory, published to the permission layer
   * as the Session's read grant. The runtime hands the Agent a path when it
   * externalizes an oversized tool result, so the Agent must be able to read
   * that artifact back.
   *
   * Side-effect free: the location comes from a read-only lookup (no history
   * binding, no directory creation), so Sessions that never externalized a
   * result pay nothing. `undefined` means there is nothing to grant: the
   * Session is unknown, nothing has been written yet, or the directory fails
   * the same safety checks the writer applies.
   *
   * The grant is the located (lexical) path, never its realpath. Resolving it
   * here would erase any symlink swapped into an ancestor such as `reports/`
   * before the permission layer could see it; the permission layer
   * canonicalizes the lexical path itself and rejects a root reached through
   * any symlink below the private runtime root.
   *
   * Only the located path is cached, bounded by count. The directory itself is
   * re-validated on every call, so a deleted or swapped-in directory is never
   * granted from a stale cache entry.
   */
  async readableDirectory(sessionId: string): Promise<string | undefined> {
    const located = await this.locateReadableDirectory(sessionId);
    if (!located) return undefined;
    if (!(await isSafeExistingDirectory(located.reports, located.directory))) {
      this.readableDirectories.delete(sessionId);
      return undefined;
    }
    this.rememberReadableDirectory(sessionId, located);
    return located.directory;
  }

  private async locateReadableDirectory(
    sessionId: string,
  ): Promise<ReadableDirectoryLocation | undefined> {
    const cached = this.readableDirectories.get(sessionId);
    if (cached) return cached;
    const inspect = this.options.inspectSessionReportsDirectory;
    if (!inspect) return undefined;
    const reports = await inspect(sessionId);
    return reports ? { reports, directory: join(reports, this.directoryName) } : undefined;
  }

  private rememberReadableDirectory(sessionId: string, location: ReadableDirectoryLocation): void {
    // Refresh recency, then evict the least recently used entries.
    this.readableDirectories.delete(sessionId);
    this.readableDirectories.set(sessionId, location);
    while (this.readableDirectories.size > READABLE_DIRECTORY_CACHE_LIMIT) {
      const oldest = this.readableDirectories.keys().next().value;
      if (oldest === undefined) break;
      this.readableDirectories.delete(oldest);
    }
  }

  private async resolveDirectory(sessionId: string): Promise<string> {
    const reportsDirectory = await this.options.resolveSessionReportsDirectory(sessionId);
    const directory = join(reportsDirectory, this.directoryName);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const [canonicalReportsDirectory, canonicalDirectory] = await Promise.all([
      realpath(reportsDirectory),
      realpath(directory),
    ]);
    if (!isPathInside(canonicalDirectory, canonicalReportsDirectory)) {
      throw new Error('Tool output artifact directory escapes its Session reports directory.');
    }
    const directoryInfo = await lstat(canonicalDirectory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new Error('Tool output artifact directory is not a safe directory.');
    }
    return canonicalDirectory;
  }
}

function isPathInside(candidate: string, parent: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return pathFromParent !== '' && !pathFromParent.startsWith('..') && !isAbsolute(pathFromParent);
}

/**
 * Whether an existing tool-output directory passes the writer's safety checks,
 * without creating anything: it must be a real directory (not a symlink) whose
 * canonical path stays inside the canonical reports directory. Symlinks in
 * higher ancestors are the permission layer's job (see `readableDirectory`).
 */
async function isSafeExistingDirectory(
  reportsDirectory: string,
  directory: string,
): Promise<boolean> {
  try {
    const directoryInfo = await lstat(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) return false;
    const [canonicalReportsDirectory, canonicalDirectory] = await Promise.all([
      realpath(reportsDirectory),
      realpath(directory),
    ]);
    return isPathInside(canonicalDirectory, canonicalReportsDirectory);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function ensureRawArtifact(
  artifactPath: string,
  text: string,
  contentSha256: string,
): Promise<void> {
  const expected = { bytes: Buffer.byteLength(text), sha256: contentSha256 };
  const existing = await readSafeFileInfo(artifactPath, 'Existing tool output artifact');
  if (existing) {
    await verifyArtifactInfo(artifactPath, existing, expected, 'Existing tool output artifact');
    return;
  }

  await publishArtifactAtomically(artifactPath, 'Existing tool output artifact', (handle) =>
    writeRawArtifact(handle, text),
  );
}

async function ensureReadableArtifact(
  artifactPath: string,
  text: string,
  identity: { readonly originalBytes: number; readonly contentSha256: string },
): Promise<void> {
  const existing = await readSafeFileInfo(artifactPath, 'Existing readable tool output artifact');
  if (existing) {
    const expected = describeReadableArtifact(text, identity);
    await verifyArtifactInfo(
      artifactPath,
      existing,
      expected,
      'Existing readable tool output artifact',
    );
    return;
  }

  await publishArtifactAtomically(
    artifactPath,
    'Existing readable tool output artifact',
    (handle) => writeReadableArtifact(handle, text, identity),
  );
}

async function publishArtifactAtomically(
  artifactPath: string,
  existingLabel: string,
  writeTemporary: (handle: Awaited<ReturnType<typeof open>>) => Promise<ArtifactDescription>,
): Promise<void> {
  const temporaryPath = `${artifactPath}.${process.pid}-${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, 'wx', 0o600);
  try {
    let written: ArtifactDescription;
    try {
      written = await writeTemporary(handle);
    } finally {
      await handle.close();
    }

    try {
      await link(temporaryPath, artifactPath);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      await verifyArtifact(artifactPath, written.bytes, written.sha256, existingLabel);
    }
  } finally {
    await removeBestEffort(temporaryPath);
  }
}

async function writeRawArtifact(
  handle: Awaited<ReturnType<typeof open>>,
  text: string,
): Promise<ArtifactDescription> {
  const hash = createHash('sha256');
  let bytes = 0;
  for (const chunk of boundedTextChunks(text)) {
    await handle.writeFile(chunk, 'utf8');
    hash.update(chunk);
    bytes += Buffer.byteLength(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function writeReadableArtifact(
  handle: Awaited<ReturnType<typeof open>>,
  text: string,
  identity: { readonly originalBytes: number; readonly contentSha256: string },
): Promise<ArtifactDescription> {
  const hash = createHash('sha256');
  let bytes = 0;
  let pending = '';
  let pendingBytes = 0;
  for (const line of readableArtifactLines(text, identity)) {
    const lineBytes = Buffer.byteLength(line);
    if (pendingBytes > 0 && pendingBytes + lineBytes > READABLE_WRITE_BATCH_BYTES) {
      await handle.writeFile(pending, 'utf8');
      pending = '';
      pendingBytes = 0;
    }
    pending += line;
    pendingBytes += lineBytes;
    hash.update(line);
    bytes += lineBytes;
  }
  if (pendingBytes > 0) await handle.writeFile(pending, 'utf8');
  return { bytes, sha256: hash.digest('hex') };
}

async function removeBestEffort(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // A temporary cleanup failure must not replace the artifact result.
  }
}

function describeReadableArtifact(
  text: string,
  identity: { readonly originalBytes: number; readonly contentSha256: string },
): ArtifactDescription {
  const hash = createHash('sha256');
  let bytes = 0;
  for (const line of readableArtifactLines(text, identity)) {
    hash.update(line);
    bytes += Buffer.byteLength(line);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function verifyArtifact(
  artifactPath: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): Promise<void> {
  const existing = await readSafeFileInfo(artifactPath, label);
  if (!existing) throw new Error(`${label} disappeared during verification.`);
  await verifyArtifactInfo(
    artifactPath,
    existing,
    { bytes: expectedBytes, sha256: expectedSha256 },
    label,
  );
}

async function readSafeFileInfo(artifactPath: string, label: string) {
  try {
    const info = await lstat(artifactPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`${label} is not a safe file.`);
    }
    return info;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function verifyArtifactInfo(
  artifactPath: string,
  existing: Awaited<ReturnType<typeof lstat>>,
  expected: ArtifactDescription,
  label: string,
): Promise<void> {
  if (existing.size !== expected.bytes || (await sha256File(artifactPath)) !== expected.sha256) {
    throw new Error(`${label} content does not match this result.`);
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'EEXIST'
  );
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

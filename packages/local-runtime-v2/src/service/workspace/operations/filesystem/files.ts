import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { constants } from 'node:fs';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { isUtf8 } from 'node:buffer';
import {
  OFFICE_PREVIEW_TOO_LARGE,
  officePreviewByteLimit,
} from '@mavis/shared/office-preview-limits';
import { decodeWorkspaceText, isWorkspaceFileBinary } from './workspace-path.js';
import {
  clamp,
  decodeBase64Content,
  DEFAULT_MAX_INLINE_FILE_BYTES,
  digest,
  existingPath,
  existingRoot,
  HIDDEN_DIRS,
  nonNegativeInteger,
  optional,
  optionalFileAccess,
  resolveWorkspaceFileWritePath,
  revisionForPath,
  statRevision,
  toRelativePath,
  withFileAccessErrors,
  WorkspaceFileError,
} from './file-access.js';
import type {
  WorkspaceFileContent,
  WorkspaceFileReadOptions,
  WorkspaceFileTreeEntry,
  WorkspaceFileTreeResult,
} from '../../contracts.js';

export {
  DEFAULT_MAX_INLINE_FILE_BYTES,
  existingRoot,
  resolveWorkspaceFileWritePath,
  WorkspaceFileError,
} from './file-access.js';
export {
  getFileSystemGitInfo,
  listFileSystemDirectories,
  listWorkspaceSearchCandidates,
  searchWorkspaceFiles,
} from './file-search.js';
export { WorkspaceFileUploads } from './file-uploads.js';

const PREVIEW_MIME_TYPES = new Map([
  ['.aac', 'audio/aac'],
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.csv', 'text/csv'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.flac', 'audio/flac'],
  ['.gif', 'image/gif'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.key', 'application/vnd.apple.keynote'],
  ['.m4a', 'audio/mp4'],
  ['.mkv', 'video/x-matroska'],
  ['.mov', 'video/quicktime'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.pdf', 'application/pdf'],
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.wav', 'audio/wav'],
  ['.webm', 'video/webm'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12'],
]);

function readTreeEntry(input: {
  root: string;
  directory: string;
  entry: Dirent;
  includeHidden: boolean;
}): WorkspaceFileTreeEntry | undefined {
  const { root, directory, entry, includeHidden } = input;
  // Do not follow links while producing a workspace tree.  A symlink can
  // point outside the selected root; direct reads validate the real path, but
  // exposing its target metadata here would still leak information and make
  // the tree inconsistent with the read/write boundary.
  if (
    entry.isSymbolicLink() ||
    isWorkspaceTreeNoiseName(entry.name) ||
    (!includeHidden && entry.name.startsWith('.'))
  )
    return undefined;
  const absolute = join(directory, entry.name);
  const type = fileType(entry);
  return {
    name: entry.name,
    path: toRelativePath(root, absolute),
    type,
    ...(type === 'directory' && HIDDEN_DIRS.has(entry.name) ? { ignored: true } : {}),
  };
}

function isWorkspaceTreeNoiseName(name: string): boolean {
  return name === '.git' || name === '.DS_Store' || name.startsWith('._');
}

function fileType(info: Pick<Stats, 'isDirectory' | 'isFile'>): 'file' | 'directory' | 'other' {
  if (info.isDirectory()) return 'directory';
  if (info.isFile()) return 'file';
  return 'other';
}

function sortTreeEntries(a: WorkspaceFileTreeEntry, b: WorkspaceFileTreeEntry): number {
  if (a.type === b.type) return a.name.localeCompare(b.name);
  if (a.type === 'directory') return -1;
  return 1;
}

export async function listWorkspaceFileTree(input: {
  workspace: string;
  path?: string;
  cursor?: string;
  limit?: number;
  includeHidden?: boolean;
}): Promise<WorkspaceFileTreeResult> {
  const root = await existingRoot(input.workspace);
  const directory = await existingPath(root, input.path ?? '.');
  if (!directory) throw new WorkspaceFileError('FILE_NOT_FOUND', 'Workspace path was not found');
  const directoryStat = await withFileAccessErrors(() => stat(directory));
  if (!directoryStat.isDirectory()) {
    throw new WorkspaceFileError('NOT_A_DIRECTORY', 'Workspace path is not a directory');
  }
  // Tree entries come from Dirent types only. Probing each child would make
  // Electron open user `.asar` files as archives and keep them locked.
  const dirents = await withFileAccessErrors(() => readdir(directory, { withFileTypes: true }));
  const entries = dirents
    .map((entry) =>
      readTreeEntry({
        root,
        directory,
        entry,
        // Preserve the V1 tree shape by including dotfiles unless the
        // caller explicitly opts out through the new flag.
        includeHidden: input.includeHidden !== false,
      }),
    )
    .filter((entry): entry is WorkspaceFileTreeEntry => entry !== undefined);
  entries.sort(sortTreeEntries);

  const snapshotId = digest(
    JSON.stringify({
      root,
      path: toRelativePath(root, directory),
      includeHidden: input.includeHidden !== false,
      // Directory membership/type is the stable page identity.
      entries: entries.map((entry) => [entry.path, entry.type]),
    }),
  );
  const offset = decodeCursor(input.cursor, snapshotId);
  const limit = clamp(input.limit, 1, 200, 50);
  const page = entries.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    entries: page,
    snapshotId,
    ...(nextOffset < entries.length
      ? { nextCursor: encodeCursor({ snapshotId, offset: nextOffset }) }
      : {}),
  };
}

export const MAX_RAW_CHUNK_BYTES = 256 * 1024;

function isBoundedRawChunk(options: WorkspaceFileReadOptions): boolean {
  // 预览也会用 raw 探测文件头。只有调用方明确限制了分块和响应大小时才按块读取。
  return (
    options.raw === true &&
    options.length !== undefined &&
    options.maxBytes !== undefined &&
    options.length <= options.maxBytes &&
    options.maxBytes <= MAX_RAW_CHUNK_BYTES
  );
}

export async function readWorkspaceFile(
  workspace: string,
  filePath: string,
  options: WorkspaceFileReadOptions = {},
  maxInlineFileBytes = DEFAULT_MAX_INLINE_FILE_BYTES,
): Promise<WorkspaceFileContent & { sizeBytes: number; truncated: boolean; revision?: string }> {
  const root = await existingRoot(workspace);
  const target = await existingPath(root, filePath);
  if (!target) throw new WorkspaceFileError('FILE_NOT_FOUND', 'File was not found');
  const info = await withFileAccessErrors(() => stat(target));
  if (!info.isFile()) throw new WorkspaceFileError('NOT_A_FILE', 'Workspace path is not a file');
  const previewLimit = officePreviewByteLimit(filePath);
  if (previewLimit !== undefined && info.size > previewLimit && !isBoundedRawChunk(options)) {
    throw new WorkspaceFileError(
      OFFICE_PREVIEW_TOO_LARGE,
      'Office file exceeds the inline preview size limit',
    );
  }
  const offset = nonNegativeInteger(options.offset, 'offset');
  const requestedLength = readLength(options);
  const maxBytes = readMaxBytes(options, maxInlineFileBytes);
  const available = Math.max(0, info.size - offset);
  const bytesToRead = Math.min(available, requestedLength, maxBytes);
  const truncated = offset + bytesToRead < info.size;
  const { bytes, classificationBytes, revision } = await readFileSnapshot(target, info, {
    offset,
    length: bytesToRead,
    fixed: options.length !== undefined,
  });
  const extension = extname(filePath).toLowerCase();
  // Preview formats preserve original bytes; other files retain BOM/encoding-aware classification.
  const binary =
    PREVIEW_MIME_TYPES.has(extension) ||
    isWorkspaceFileBinary(filePath, classificationBytes, classificationBytes.length < info.size);
  return formatFileContent({
    bytes,
    extension,
    binary,
    raw: options.raw === true,
    partial: offset > 0 || truncated,
    sizeBytes: info.size,
    truncated,
    revision,
  });
}

export async function saveWorkspaceFile(input: {
  workspace: string;
  filePath: string;
  content?: string;
  contentBase64?: string;
  encoding?: string;
  expectedRevision?: string;
}): Promise<{ ok: boolean; revision?: string; error?: string }> {
  validateSaveInput(input);
  const target = await resolveWorkspaceFileWritePath(input.workspace, input.filePath);
  const currentInfo = await optionalFileAccess(() => stat(target));
  if (currentInfo && !currentInfo.isFile()) {
    throw new WorkspaceFileError('NOT_A_FILE', 'Workspace path is not a file');
  }
  if (input.expectedRevision !== undefined) {
    const currentRevision = currentInfo ? await revisionForPath(target) : undefined;
    if (input.expectedRevision !== currentRevision) {
      throw new WorkspaceFileError('REVISION_CONFLICT', 'Workspace file revision does not match');
    }
  }
  const bytes = decodeSaveContent(input);
  await withFileAccessErrors(async () => {
    if (currentInfo) {
      // rename only checks the parent directory. Confirm write access to the
      // existing file without truncating it, including OS ACL/read-only rules.
      const existing = await open(target, constants.O_WRONLY);
      await existing.close();
    }
    await mkdir(dirname(target), { recursive: true });
    await replaceFileContent(target, bytes, currentInfo ? currentInfo.mode & 0o777 : undefined);
  });
  // The committed bytes already provide the small-file revision. Reopening
  // would unnecessarily demand read permission on a valid write-only target.
  const revision =
    bytes.length <= DEFAULT_MAX_INLINE_FILE_BYTES ? digest(bytes) : await revisionForPath(target);
  return { ok: true, revision };
}

async function replaceFileContent(target: string, bytes: Buffer, mode?: number): Promise<void> {
  const temp = join(dirname(target), `.mcode-${randomBytes(8).toString('hex')}.tmp`);
  const handle = await withFileAccessErrors(() => open(temp, 'wx', 0o600));
  try {
    try {
      await handle.writeFile(bytes);
      // Creation applies umask; restore ordinary permissions after writing.
      // Never carry setuid/setgid bits to a newly authored inode.
      if (mode !== undefined) await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await withFileAccessErrors(() => rename(temp, target));
  } finally {
    await optional(() => unlink(temp));
  }
}

/**
 * Host-scope by design: previews are keyed by absolute path because message
 * attachments and plugin assets legitimately live outside any workspace root.
 * Callers reach this only through the authenticated local socket (the remote
 * client already owns the host account over SSH), so the guards below bound
 * resource usage rather than enforce a workspace boundary.
 */
export async function previewWorkspaceFile(
  filePath: string,
  maxInlineFileBytes = DEFAULT_MAX_INLINE_FILE_BYTES,
): Promise<{ contentBase64: string; mimeType: string; sizeBytes: number }> {
  const extension = extname(filePath).toLowerCase();
  const mimeType = PREVIEW_MIME_TYPES.get(extension);
  if (!mimeType)
    throw new WorkspaceFileError('INVALID_REQUEST', 'Only previewable binary files are supported');
  if (!isAbsolute(filePath))
    throw new WorkspaceFileError('PATH_TRAVERSAL', 'Preview path must be absolute');
  if (hasParentTraversalSegment(filePath))
    throw new WorkspaceFileError('PATH_TRAVERSAL', 'Preview path traversal denied');
  const info = await optionalFileAccess(() => stat(filePath));
  if (!info?.isFile()) throw new WorkspaceFileError('FILE_NOT_FOUND', 'File was not found');
  if (info.size > maxInlineFileBytes)
    throw new WorkspaceFileError('FILE_TOO_LARGE', 'File content is too large for inline response');
  const bytes = await withFileAccessErrors(() => readFile(filePath));
  return { contentBase64: bytes.toString('base64'), mimeType, sizeBytes: bytes.byteLength };
}

async function readFileSnapshot(
  filePath: string,
  info: Stats,
  { offset, length, fixed }: { offset: number; length: number; fixed: boolean },
): Promise<{ bytes: Buffer; classificationBytes: Buffer; revision: string }> {
  // Small files use the same buffer for content and revision, including ranged reads.
  const complete = info.size <= DEFAULT_MAX_INLINE_FILE_BYTES;
  // Taken before reading; the read is rejected below if the file changes after `info`.
  const largeRevision = complete ? undefined : await largeFileRevision(filePath, info);
  const read = { offset: complete ? 0 : offset, length: complete ? info.size : length };
  const content = await readRange(filePath, read.offset, read.length);
  const bytes = complete ? content.subarray(offset, offset + length) : content;
  let classificationBytes = bytes;
  if (offset !== 0 || bytes.length < Math.min(info.size, 8_000)) {
    classificationBytes = complete
      ? content.subarray(0, 8_000)
      : await readRange(filePath, 0, Math.min(info.size, 8_000));
  }
  await assertFileReadUnchanged(filePath, info, { ...read, content }, fixed);
  return {
    bytes,
    classificationBytes,
    revision: largeRevision ?? digest(content),
  };
}

/**
 * The revision of a large file, from a second stat that must still describe `info`: the caller
 * reports `info.size`, and an append between the two stats would otherwise pair that old length
 * with a revision that already covers the appended bytes, letting a later save drop them. Size is
 * compared exactly and identity at the precision `info` has; a same-size rewrite in between changes the mtime or ctime and is
 * rejected by `assertFileReadUnchanged`.
 */
async function largeFileRevision(filePath: string, info: Stats): Promise<string> {
  const current = await withFileAccessErrors(() => stat(filePath, { bigint: true }));
  // `info` holds dev and ino as numbers, already rounded above 2^53; compare them at that precision
  // so a large identity (common on Windows) does not look like a different file.
  if (
    current.size !== BigInt(info.size) ||
    Number(current.dev) !== info.dev ||
    Number(current.ino) !== info.ino
  ) {
    throw new WorkspaceFileError('REVISION_CONFLICT', 'Workspace file changed while being read');
  }
  return statRevision(current);
}

async function assertFileReadUnchanged(
  filePath: string,
  before: Stats,
  read: { content: Buffer; offset: number; length: number },
  fixedRange: boolean,
): Promise<void> {
  const after = await optionalFileAccess(() => stat(filePath));
  // A caller-bounded range is a snapshot of the bytes that existed before the read: an append on
  // the same inode leaves them intact, so growth passes once a re-read of the range matches byte
  // for byte. This catches a rewrite that overlaps the read; a rewrite finished before the first
  // read returns consistent bytes with the pre-read revision, so a later save conflicts instead.
  // Whole-file reads, truncation and replacement stay strict.
  const stamp = (info?: Stats) => info && `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const sameFile = after?.dev === before.dev && after?.ino === before.ino;
  const grown = fixedRange && !!after && after.size > before.size;
  const unchanged =
    sameFile &&
    read.content.length === read.length &&
    (stamp(after) === stamp(before) ||
      (grown && (await readRange(filePath, read.offset, read.length)).equals(read.content)));
  if (!unchanged) {
    throw new WorkspaceFileError('REVISION_CONFLICT', 'Workspace file changed while being read');
  }
}

async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
  const handle = await withFileAccessErrors(() => open(path, 'r'));
  try {
    // Even an empty file must be opened before reporting a successful read.
    if (length <= 0) return Buffer.alloc(0);
    const buffer = Buffer.alloc(length);
    const result = await withFileAccessErrors(() => handle.read(buffer, 0, length, offset));
    return result.bytesRead === length ? buffer : buffer.subarray(0, result.bytesRead);
  } finally {
    await handle.close();
  }
}

function encodeCursor(value: { snapshotId: string; offset: number }): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined, snapshotId: string): number {
  if (!cursor) return 0;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      snapshotId?: string;
      offset?: number;
    };
    if (
      value.snapshotId !== snapshotId ||
      !Number.isSafeInteger(value.offset) ||
      (value.offset ?? -1) < 0
    ) {
      throw new Error('cursor mismatch');
    }
    return value.offset as number;
  } catch {
    throw new WorkspaceFileError('INVALID_REQUEST', 'Invalid or stale file tree cursor');
  }
}

function readLength(options: WorkspaceFileReadOptions): number {
  return options.length === undefined
    ? Number.MAX_SAFE_INTEGER
    : nonNegativeInteger(options.length, 'length');
}

function readMaxBytes(options: WorkspaceFileReadOptions, maxInlineFileBytes: number): number {
  if (options.maxBytes !== undefined) {
    nonNegativeInteger(options.maxBytes, 'maxBytes');
    if (options.maxBytes === 0) {
      throw new WorkspaceFileError('INVALID_REQUEST', 'maxBytes must be positive');
    }
  }
  return clamp(options.maxBytes ?? maxInlineFileBytes, 1, maxInlineFileBytes, maxInlineFileBytes);
}

function needsBase64(bytes: Buffer, binary: boolean, partial: boolean): boolean {
  // A byte range may split a UTF-8 code point; preserve those bytes as base64.
  return binary || (partial && !isUtf8(bytes));
}

export function encodeWorkspaceFileChunk(filePath: string, bytes: Buffer) {
  return needsBase64(bytes, isWorkspaceFileBinary(filePath, bytes, true), true)
    ? { content: bytes.toString('base64'), encoding: 'base64' }
    : { content: bytes.toString('utf8'), encoding: 'utf8' };
}

function formatFileContent(input: {
  bytes: Buffer;
  extension: string;
  binary: boolean;
  raw: boolean;
  partial: boolean;
  sizeBytes: number;
  truncated: boolean;
  revision: string;
}): WorkspaceFileContent & { sizeBytes: number; truncated: boolean; revision?: string } {
  const { bytes, extension, binary, raw, sizeBytes, truncated, revision } = input;
  if (raw || needsBase64(bytes, binary, input.partial)) {
    const mimeType = PREVIEW_MIME_TYPES.get(extension);
    return {
      type: binary ? 'binary' : 'text',
      content: bytes.toString('base64'),
      encoding: 'base64',
      ...(mimeType ? { mimeType } : {}),
      sizeBytes,
      truncated,
      revision,
    };
  }
  const decoded = decodeWorkspaceText(bytes);
  return {
    type: 'text',
    content: decoded.content,
    encoding: decoded.encoding,
    sizeBytes,
    truncated,
    revision,
  };
}

function validateSaveInput(input: { content?: string; contentBase64?: string }): void {
  if (input.content !== undefined && input.contentBase64 !== undefined) {
    throw new WorkspaceFileError('INVALID_REQUEST', 'Provide either content or contentBase64');
  }
  if (input.content === undefined && input.contentBase64 === undefined) {
    throw new WorkspaceFileError('INVALID_REQUEST', 'File content is required');
  }
}

function decodeSaveContent(input: {
  content?: string;
  contentBase64?: string;
  encoding?: string;
}): Buffer {
  if (input.contentBase64 !== undefined) {
    return decodeBase64Content(input.contentBase64, input.encoding, true);
  }
  if (input.encoding === undefined || input.encoding === 'utf-8' || input.encoding === 'utf8') {
    return Buffer.from(input.content ?? '', 'utf8');
  }
  if (input.encoding === 'base64') {
    return decodeBase64Content(input.content ?? '', input.encoding);
  }
  throw new WorkspaceFileError(
    'INVALID_REQUEST',
    `Unsupported content encoding: ${input.encoding}`,
  );
}

function hasParentTraversalSegment(value: string): boolean {
  return value.split(/[\\/]+/u).some((segment) => segment === '..');
}

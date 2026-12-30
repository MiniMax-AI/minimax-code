import type { Dirent } from 'node:fs';
import { appendFile, lstat, mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  TaskOutputChunk,
  TaskOutputReadOptions,
  TaskOutputReadResult,
  TaskOutputRef,
  TaskOutputStore,
} from '@mavis/background-task/local';

type DataDirInput = string | (() => string);
const DEFAULT_OUTPUT_READ_LIMIT_BYTES = 64 * 1024;
const UTF8_RANGE_ALIGNMENT_BYTES = 6;
const TASK_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
export class FsLocalTaskOutputStore implements TaskOutputStore {
  constructor(private readonly dataDir: DataDirInput) {}

  async append(chunk: TaskOutputChunk): Promise<TaskOutputRef> {
    const file = this.outputFile(chunk.taskId);
    await mkdir(path.dirname(file), { recursive: true });
    const currentSize = (await fileInfo(file))?.size ?? 0;
    const offset = chunk.offset ?? currentSize;
    await appendFile(file, chunk.content, 'utf8');
    return {
      taskId: chunk.taskId,
      kind: 'file',
      uri: file,
      offset: offset + Buffer.byteLength(chunk.content, 'utf8'),
      updatedAt: chunk.timestamp ?? Date.now(),
    };
  }

  async read(taskId: string, options: TaskOutputReadOptions = {}): Promise<TaskOutputReadResult> {
    const file = this.outputFile(taskId);
    const offset = normalizeByteOffset(options.offset);
    const limit = Math.max(0, options.limitBytes ?? DEFAULT_OUTPUT_READ_LIMIT_BYTES);
    const slice = await readUtf8Range(file, offset, limit);
    const updatedAt = await mtimeMs(file);
    return {
      content: slice.content,
      nextOffset: slice.nextOffset,
      truncated: slice.truncated,
      outputRef: {
        taskId,
        kind: 'file',
        uri: file,
        offset: slice.nextOffset,
        ...(updatedAt === undefined ? {} : { updatedAt }),
      },
    };
  }

  async tail(taskId: string, limitBytes = 8_192): Promise<TaskOutputReadResult> {
    const file = this.outputFile(taskId);
    const size = (await fileInfo(file))?.size ?? 0;
    const offset = Math.max(0, size - limitBytes);
    return this.read(taskId, { offset, limitBytes });
  }

  async finalize(taskId: string, summary?: string): Promise<void> {
    if (summary === undefined) return;
    const file = this.summaryFile(taskId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, summary, 'utf8');
  }

  async verifyReadable(taskId: string, hasSavedOutput: boolean): Promise<void> {
    try {
      const handle = await open(this.outputFile(taskId), 'r');
      await handle.close();
    } catch (error) {
      if (hasSavedOutput || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  /**
   * Deletes the task's output directory without following symlinks. `removed` is true once
   * nothing is left at the path, a missing directory included. A symlink, any other entry type, or
   * a failed removal (EBUSY/EPERM while a file is open on Windows) keeps the path for a later try,
   * and so does a directory or direct file modified at or after `unchangedSinceMs`. `bytes` sums
   * the regular files directly inside the removed directory.
   */
  async remove(
    taskId: string,
    options: { readonly unchangedSinceMs?: number } = {},
  ): Promise<{ readonly removed: boolean; readonly bytes: number }> {
    // Writes reject ids outside the pattern, so no directory can exist for them.
    if (!TASK_ID_PATTERN.test(taskId)) return { removed: true, bytes: 0 };
    const root = this.outputRoot();
    const rootKind = await entryKind(root);
    if (rootKind !== 'directory') return { removed: rootKind === 'missing', bytes: 0 };
    const dir = path.join(root, taskId);
    const dirKind = await entryKind(dir);
    if (dirKind !== 'directory') return { removed: dirKind === 'missing', bytes: 0 };
    const files = await directFiles(dir);
    if (options.unchangedSinceMs !== undefined && files.changedAtMs >= options.unchangedSinceMs) {
      return { removed: false, bytes: 0 };
    }
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      return { removed: true, bytes: files.bytes };
    } catch {
      return { removed: false, bytes: 0 };
    }
  }

  /** Names of the plain task directories in the output root; none when the root is not one. */
  async listTaskIds(): Promise<string[]> {
    const root = this.outputRoot();
    if ((await entryKind(root)) !== 'directory') return [];
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory() && TASK_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  }

  private outputFile(taskId: string): string {
    return path.join(this.taskDir(taskId), 'output.log');
  }

  private summaryFile(taskId: string): string {
    return path.join(this.taskDir(taskId), 'summary.txt');
  }

  private taskDir(taskId: string): string {
    if (!TASK_ID_PATTERN.test(taskId))
      throw new Error(`Invalid local background task id: ${taskId}`);
    return path.join(this.outputRoot(), taskId);
  }

  private outputRoot(): string {
    return path.join(resolveDataDir(this.dataDir), 'background-tasks');
  }
}

async function entryKind(target: string): Promise<'missing' | 'directory' | 'other'> {
  try {
    return (await lstat(target)).isDirectory() ? 'directory' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'other';
  }
}

/**
 * Sizes of the regular files directly inside `dir`, and the latest change of the directory or
 * any of them. A directory that cannot be read counts as just changed.
 */
async function directFiles(
  dir: string,
): Promise<{ readonly bytes: number; readonly changedAtMs: number }> {
  let entries: Dirent[];
  let changedAtMs: number;
  try {
    changedAtMs = (await lstat(dir)).mtimeMs;
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, changedAtMs: Number.POSITIVE_INFINITY };
  }
  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      const info = await lstat(path.join(dir, entry.name));
      bytes += info.size;
      changedAtMs = Math.max(changedAtMs, info.mtimeMs);
    } catch {
      // A file that vanished meanwhile frees nothing more.
    }
  }
  return { bytes, changedAtMs };
}

async function readUtf8Range(
  file: string,
  offset: number,
  limitBytes: number,
): Promise<{ content: string; nextOffset: number; truncated: boolean }> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { content: '', nextOffset: 0, truncated: false };
  }
  try {
    const size = (await handle.stat()).size;
    const readOffset = Math.min(offset, size);
    // An arbitrary offset may first skip three continuation bytes, then need
    // three more bytes to complete a 4-byte code point at the page end.
    const buffer = Buffer.alloc(
      Math.min(size - readOffset, limitBytes + UTF8_RANGE_ALIGNMENT_BYTES),
    );
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readOffset);
    const available = buffer.subarray(0, bytesRead);
    return alignUtf8Range(available, readOffset, size, limitBytes);
  } finally {
    await handle.close();
  }
}

function isUtf8ContinuationByte(byte: number | undefined): boolean {
  return ((byte ?? 0) & 0xc0) === 0x80;
}

function normalizeByteOffset(offset: number | undefined): number {
  return Number.isFinite(offset) ? Math.max(0, Math.floor(offset ?? 0)) : 0;
}

async function mtimeMs(file: string): Promise<number | undefined> {
  const info = await fileInfo(file);
  return info ? Math.floor(info.mtimeMs) : undefined;
}

function resolveDataDir(dataDir: DataDirInput): string {
  return typeof dataDir === 'function' ? dataDir() : dataDir;
}

async function fileInfo(file: string) {
  try {
    return await stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function alignUtf8Range(available: Buffer, readOffset: number, size: number, limitBytes: number) {
  let start = 0;
  while (isUtf8ContinuationByte(available[start])) start += 1;
  const end = utf8RangeEnd(available, start, limitBytes, size - readOffset);
  return {
    content: available.subarray(start, end).toString('utf8'),
    nextOffset: readOffset + end,
    truncated: readOffset + end < size,
  };
}

function utf8RangeEnd(
  available: Buffer,
  start: number,
  limitBytes: number,
  remainingBytes: number,
): number {
  let end = Math.min(available.length, start + limitBytes);

  while (end > start && end < remainingBytes && isUtf8ContinuationByte(available[end])) end -= 1;
  if (end === start && start < available.length && limitBytes > 0) {
    end += 1;
    while (end < available.length && isUtf8ContinuationByte(available[end])) end += 1;
  }
  return end;
}

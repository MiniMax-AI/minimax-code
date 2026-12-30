import { constants } from 'node:fs';
import { open, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { fileReferencePath } from '@mavis/shared/asset-markup';
import { isSensitivePath } from '@mavis/shared/sensitive-paths';
import path, { resolve } from 'node:path';
import {
  MAX_CHECK_BYTES,
  type ReadDeliverable,
  type SizeDeliverable,
} from '../review-checks/done-checks.js';

import {
  ASSIGNMENT_EXECUTOR_FEATURE,
  mapPeerTransportError,
  PEER_RUNTIME_ERROR_CODES,
  PeerRuntimeError,
  type PeerRuntimeRegistry,
} from '../../peer-runtime/index.js';
import {
  isAssignedByBunny,
  isRemoteAssignment,
  type AssignmentTaskRepository,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  encodeWorkspaceFileChunk,
  git,
  MAX_RAW_CHUNK_BYTES,
  searchWorkspaceFiles,
} from '../../workspace/index.js';
import { verifyExecutionTarget } from './remote-coordinator.js';
import type { RemoteTaskFacts } from './remote-task-facts.js';

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

export interface TaskFileReadInput {
  /** Task session ID dispatched by Bunny. */
  readonly task: string;
  /** Path relative to the task workspace (or absolute path inside the task workspace/project). */
  readonly path: string;
  /** Byte offset to begin reading from (default 0). */
  readonly offset?: number;
  /** Maximum bytes to read in this chunk (capped at 256 KiB). */
  readonly length?: number;
}

export interface TaskFileReadResult {
  readonly task: string;
  readonly path: string;
  readonly content: string;
  readonly encoding: string;
  readonly sizeBytes: number;
  readonly offset: number;
  readonly length: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
  readonly revision: string;
}

export interface TaskFileSearchInput {
  readonly task: string;
  readonly query: string;
  readonly limit?: number;
}

export interface TaskFileSearchResult {
  readonly task: string;
  readonly workspaceDir: string;
  readonly paths: readonly string[];
}

export interface TaskFilesServiceOptions {
  readonly sessions: { get(sessionId: string): Promise<SessionRecord | undefined> };
  readonly tasks: Pick<AssignmentTaskRepository, 'get'>;
  readonly registry?: PeerRuntimeRegistry;
  readonly remoteFacts?: RemoteTaskFacts;
}

/**
 * Read-only task file inspection service for Bunny and its explore/verifier subagents (plan §4.6,
 * §6 P3 #2, §10.8). Dispatches by the task's execution location:
 * - local tasks read inside the task's local workspace/project root (symlinks & `..` verified);
 * - remote SSH tasks read via peer DesktopService `readWorkspaceFile` / `searchWorkspaceFiles`
 *   (path & symlink authorization enforced on the SSH host).
 * Never exposes any write, delete, folder upload, or cross-host transfer capability.
 */
export class TaskFilesService {
  constructor(private readonly options: TaskFilesServiceOptions) {}

  async read(input: TaskFileReadInput): Promise<TaskFileReadResult> {
    const taskId = input.task.trim();
    const targetPath = input.path.trim();
    if (!taskId) throw new Error('task is required');
    if (!targetPath) throw new Error('path is required');

    const offset = normalizeOffset(input.offset);
    const length = normalizeLength(input.length);
    const assignment = await this.requireBunnyTask(taskId);

    if (isRemoteAssignment(assignment)) {
      return this.readRemote(taskId, assignment, { path: targetPath, offset, length });
    }
    return this.readLocal(taskId, { path: targetPath, offset, length });
  }

  async search(input: TaskFileSearchInput): Promise<TaskFileSearchResult> {
    const taskId = input.task.trim();
    const query = input.query.trim();
    if (!taskId) throw new Error('task is required');
    if (!query) throw new Error('query is required');

    const limit = normalizeLimit(input.limit);
    const assignment = await this.requireBunnyTask(taskId);

    if (isRemoteAssignment(assignment)) {
      return this.searchRemote(taskId, assignment, query, limit);
    }
    return this.searchLocal(taskId, query, limit);
  }

  private async requireBunnyTask(taskId: string): Promise<SessionAssignment> {
    const assignment = await this.options.tasks.get(taskId);
    if (!isAssignedByBunny(assignment)) {
      throw Object.assign(new Error(`Task is not owned by Bunny: ${taskId}`), {
        code: 'TASK_FILE_ACCESS_DENIED',
      });
    }
    return assignment;
  }

  private async readRemote(
    taskId: string,
    assignment: SessionAssignment,
    req: { readonly path: string; readonly offset: number; readonly length: number },
  ): Promise<TaskFileReadResult> {
    const { runtimeId, workspaceDir, client } = await this.connectRemoteWorkspace(
      taskId,
      assignment,
    );
    try {
      const resp = await client.readWorkspaceFile({
        workspace: workspaceDir,
        path: req.path,
        offset: req.offset,
        length: req.length,
        maxBytes: req.length,
        raw: true,
      });
      if (resp.error) throw new Error(resp.error);
      return buildRemoteReadResult(taskId, req.path, req.offset, resp);
    } catch (error) {
      throw mapPeerTransportError(error, runtimeId);
    }
  }

  private async searchRemote(
    taskId: string,
    assignment: SessionAssignment,
    query: string,
    limit: number,
  ): Promise<TaskFileSearchResult> {
    const { runtimeId, workspaceDir, client } = await this.connectRemoteWorkspace(
      taskId,
      assignment,
    );
    try {
      const resp = await client.searchWorkspaceFiles({
        workspace: workspaceDir,
        query,
        limit,
      });
      return {
        task: taskId,
        workspaceDir,
        paths: Array.isArray(resp.paths) ? resp.paths : [],
      };
    } catch (error) {
      throw mapPeerTransportError(error, runtimeId);
    }
  }

  private async connectRemoteWorkspace(taskId: string, assignment: SessionAssignment) {
    const runtimeId = assignment.executorRuntimeId;
    if (!runtimeId || !this.options.registry) {
      throw new PeerRuntimeError(
        PEER_RUNTIME_ERROR_CODES.UNSUPPORTED_HOST,
        'Peer SSH file access is only available inside the Electron Desktop host.',
      );
    }
    const view = this.options.remoteFacts?.readCachedView(taskId, assignment);
    if (this.options.remoteFacts?.isIdentityChanged(taskId)) {
      throw new PeerRuntimeError(
        PEER_RUNTIME_ERROR_CODES.IDENTITY_CHANGED,
        'SSH host identity changed; refusing remote file read.',
        { runtimeId },
      );
    }
    await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
    const workspaceDir = view?.workspaceDir;
    if (!workspaceDir) {
      throw new PeerRuntimeError(
        PEER_RUNTIME_ERROR_CODES.UNAVAILABLE,
        `Remote workspace directory is not yet known for task ${taskId}.`,
        { runtimeId },
      );
    }
    const client = await this.options.registry.client(runtimeId);
    await verifyExecutionTarget(client, this.options.remoteFacts, runtimeId, { sessionId: taskId, assignment });
    return { runtimeId, workspaceDir, client };
  }

  private async readLocal(
    taskId: string,
    req: { readonly path: string; readonly offset: number; readonly length: number },
  ): Promise<TaskFileReadResult> {
    const session = await this.requireLocalSession(taskId);
    const allowedRoots = await resolveAllowedLocalRoots(session);
    const resolvedTarget = await resolveSafeLocalFile(session.workspaceDir, req.path, allowedRoots);
    const fileStat = await stat(resolvedTarget);
    if (!fileStat.isFile()) {
      throw Object.assign(new Error(`Not a regular file: ${req.path}`), {
        code: 'TASK_FILE_NOT_A_FILE',
      });
    }
    const sizeBytes = fileStat.size;
    const toRead = Math.max(0, Math.min(req.length, Math.max(0, sizeBytes - req.offset)));
    const buffer = Buffer.alloc(toRead);
    if (toRead > 0) {
      const handle = await open(resolvedTarget, 'r');
      try {
        const { bytesRead } = await handle.read(buffer, 0, toRead, req.offset);
        if (bytesRead !== toRead) throw new Error('Task file changed during read');
      } finally {
        await handle.close();
      }
    }
    const truncated = req.offset + toRead < sizeBytes;
    const revision = `stat:${String(sizeBytes)}:${String(Math.trunc(fileStat.mtimeMs))}`;
    return {
      task: taskId,
      path: req.path,
      ...encodeWorkspaceFileChunk(resolvedTarget, buffer),
      sizeBytes,
      offset: req.offset,
      length: toRead,
      truncated,
      ...(truncated ? { nextOffset: req.offset + toRead } : {}),
      revision,
    };
  }

  private async searchLocal(
    taskId: string,
    query: string,
    limit: number,
  ): Promise<TaskFileSearchResult> {
    const session = await this.requireLocalSession(taskId);
    const paths = await searchWorkspaceFiles(session.workspaceDir, query, limit);
    return {
      task: taskId,
      workspaceDir: session.workspaceDir,
      paths,
    };
  }

  private async requireLocalSession(taskId: string): Promise<SessionRecord> {
    const session = await this.options.sessions.get(taskId);
    if (!session || session.archived) {
      throw new Error(`Task session is missing or archived: ${taskId}`);
    }
    return session;
  }
}

function normalizeOffset(offset: number | undefined): number {
  if (offset === undefined) return 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('offset must be a non-negative integer');
  }
  return offset;
}

function normalizeLength(length: number | undefined): number {
  if (length === undefined) return MAX_RAW_CHUNK_BYTES;
  if (!Number.isSafeInteger(length) || length <= 0) {
    throw new Error('length must be a positive integer');
  }
  return Math.min(length, MAX_RAW_CHUNK_BYTES);
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SEARCH_LIMIT;
  if (!Number.isSafeInteger(limit) || limit <= 0) return DEFAULT_SEARCH_LIMIT;
  return Math.min(limit, MAX_SEARCH_LIMIT);
}

async function resolveAllowedLocalRoots(session: SessionRecord): Promise<string[]> {
  const candidates = [
    session.workspaceDir,
    session.projectWorkspaceDir,
    session.runLocation?.parentRepoDir,
  ].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0);
  const resolved: string[] = [];
  for (const dir of candidates) {
    try {
      resolved.push(await realpath(dir));
    } catch {
      resolved.push(path.resolve(dir));
    }
  }
  return [...new Set(resolved)];
}

async function resolveSafeLocalFile(
  workspaceDir: string,
  requestedPath: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(workspaceDir, requestedPath);
  const realTarget = await realpath(candidate);
  const inside = allowedRoots.some((root) => isWithinRoot(root, realTarget));
  if (!inside) {
    throw Object.assign(new Error(`Path escapes task workspace: ${requestedPath}`), {
      code: 'TASK_FILE_OUTSIDE_WORKSPACE',
    });
  }
  return realTarget;
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function buildRemoteReadResult(
  taskId: string,
  filePath: string,
  offset: number,
  resp: {
    readonly content?: string;
    readonly encoding?: string;
    readonly sizeBytes?: number | string;
    readonly truncated?: boolean;
    readonly revision?: string;
  },
): TaskFileReadResult {
  const bytes = Buffer.from(resp.content ?? '', resp.encoding === 'base64' ? 'base64' : 'utf8');
  const chunkBytes = bytes.byteLength;
  const sizeBytes = resp.sizeBytes !== undefined ? Number(resp.sizeBytes) : offset + chunkBytes;
  const truncated = resp.truncated === true || offset + chunkBytes < sizeBytes;
  return {
    task: taskId,
    path: filePath,
    ...encodeWorkspaceFileChunk(filePath, bytes),
    sizeBytes,
    offset,
    length: chunkBytes,
    truncated,
    ...(truncated ? { nextOffset: offset + chunkBytes } : {}),
    revision: resp.revision ?? '',
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export const MAX_OBSERVED_FILES = 64;
const gitReadOptions = {
  timeoutMs: 3000,
  env: {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false',
  },
};

function localFileReference(file: string) {
  if (!file || file.length > 1024 || /\p{Cc}/u.test(file)) return undefined;
  const local = fileReferencePath(file);
  if (!local || /\p{Cc}|^[a-z][a-z\d+.-]*:\/\/|^[/\\]{2}/iu.test(local)) return undefined;
  if (local !== file && !path.isAbsolute(local)) return undefined;
  return local;
}

/** 外部回复里的文件名不可信。只认执行目录内的相对位置，不按同名文件猜测。 */
export function externalFileName(directory: string, file: string): string | undefined {
  const local = localFileReference(file);
  if (!local) return undefined;
  const target = resolve(directory, local);
  if (!isWithinRoot(directory, target) || isSensitivePath(target)) return undefined;
  return path.relative(directory, target) || undefined;
}

export async function externalWorkspaceRoot(directory: string) {
  const root = await realpath(directory);
  if (isSensitivePath(root)) throw new Error('Restricted workspace');
  return root;
}

export async function externalFileInfo(root: string, name: string) {
  if (!externalFileName(root, name)) throw new Error('Restricted file');
  const file = resolve(root, name);
  try {
    const target = await resolveSafeLocalFile(root, name, [root]);
    if (path.relative(file, target) || isSensitivePath(target)) throw new Error('Indirect file');
    const info = await stat(target);
    if (!info.isFile()) throw new Error('Unavailable file');
    return { info, target };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/** 只读普通文件。快照、回报复核共用执行前固定的真实根目录和读取上限。 */
export async function readExternalFile(root: string, name: string, budget: { remaining: number }) {
  const file = await externalFileInfo(root, name);
  if (!file) return undefined;
  const { info, target } = file;
  if (info.size > budget.remaining) throw new Error('File exceeds review budget');
  budget.remaining -= info.size;
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino)
      throw new Error('Replaced file');
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('File changed while reading');
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** 无 Git 的事项资料目录也要核对。限制目录项和文件数，扫描不全不能算通过。 */
async function inventory(root: string) {
  const dirs = [root];
  const files: string[] = [];
  let remaining = 512;
  for (const dir of dirs) {
    if (path.relative(dir, await realpath(dir))) throw new Error('Moved directory');
    for await (const entry of await opendir(dir)) {
      if (--remaining < 0 || files.length >= MAX_OBSERVED_FILES) return { files, partial: true };
      const target = path.join(dir, entry.name);
      if (entry.name === 'node_modules' || isSensitivePath(target)) continue;
      if (entry.isDirectory()) dirs.push(target);
      else if (entry.isFile()) files.push(path.relative(root, target));
    }
  }
  return { files, partial: false };
}

/** 被忽略的旧文件可能只因强制暂存而出现在差异中。只记名字，不读忽略目录的内容。 */
export async function ignoredBeforeExecution(root: string) {
  const result = await git(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', '.'],
    root,
    gitReadOptions,
  );
  const names = result.stdout.split('\0', 513);
  if (result.code || names[512]) throw new Error('Incomplete ignored paths');
  const ignored = names.flatMap((name) => {
    const file = externalFileName(root, name);
    return file ? [file] : [];
  });
  return (name: string) =>
    ignored.some((file) => name === file || name.startsWith(file + path.sep));
}

/** 始终与执行前的 HEAD 比，助手在本轮提交的文件也包括在内。 */
export async function externalWorkspaceFiles(root: string, revision?: string | null) {
  let base = revision;
  if (base === undefined) {
    const head = await git(['rev-parse', '--verify', 'HEAD'], root, gitReadOptions);
    base = head.code === 0 ? head.stdout.trim() : null;
  }
  if (!base) return { base, ...(await inventory(root)) };
  const [tracked, added] = await Promise.all([
    git(
      [
        'diff',
        '--relative',
        '--no-ext-diff',
        '--no-textconv',
        '--name-only',
        '--no-renames',
        '-z',
        base,
        '--',
        '.',
      ],
      root,
      gitReadOptions,
    ),
    git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], root, gitReadOptions),
  ]);
  if (tracked.code || added.code) throw new Error('Workspace changes unavailable');
  const files: string[] = [];
  const names = (tracked.stdout + added.stdout).split('\0', 513);
  for (const name of names.slice(0, 512)) {
    if (files.length >= MAX_OBSERVED_FILES && name) return { base, files, partial: true };
    const file = externalFileName(root, name);
    if (file) files.push(file);
  }
  return { base, files, partial: !!names[512] };
}

/** A reader for one task's deliveries: relative paths resolve against its workspace. */
export function deliverableReader(workspaceDir: string): ReadDeliverable {
  return async (filePath) => {
    const file = resolve(workspaceDir, filePath);
    try {
      const info = await stat(file);
      if (!info.isFile()) return { unreadable: 'failed', error: 'not a regular file' };
      if (info.size > MAX_CHECK_BYTES) return { unreadable: 'too_large', bytes: info.size };
      return (await readFile(file)).toString('utf8');
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      return { unreadable: 'failed', error: code ?? String(error) };
    }
  };
}

/** File sizes for one task's deliveries, without reading them. */
export function deliverableSize(workspaceDir: string): SizeDeliverable {
  return async (filePath) => {
    try {
      const info = await stat(resolve(workspaceDir, filePath));
      return info.isFile() ? info.size : undefined;
    } catch {
      return undefined;
    }
  };
}

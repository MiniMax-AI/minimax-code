import { createHash, randomBytes, type Hash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  decodeBase64Content,
  DEFAULT_MAX_INLINE_FILE_BYTES,
  optional,
  optionalFileAccess,
  resolveWorkspaceFileWritePath,
  revisionForPath,
  withFileAccessErrors,
  WorkspaceFileError,
} from './file-access.js';

/** Largest decoded chunk one append accepts; keeps each request far below message limits. */
const WORKSPACE_FILE_UPLOAD_MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const WORKSPACE_FILE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const WORKSPACE_FILE_UPLOAD_IDLE_MS = 5 * 60_000;
const WORKSPACE_FILE_UPLOAD_MAX_ACTIVE = 16;
/**
 * A live upload renews its temporary file's mtime every lease period (also while committing or
 * receiving empty chunks), and a whole-file save lasts far shorter, so one untouched for this
 * long was left by a save or an upload that ended without cleanup (for example a killed Runtime).
 * Any Runtime sharing the directory may then remove it.
 */
const WORKSPACE_FILE_STALE_TEMP_MS = 60 * 60_000;
const WORKSPACE_FILE_UPLOAD_LEASE_MS = 5 * 60_000;
/** Names `replaceFileContent` and uploads give their temporary files; nothing else matches. */
const WORKSPACE_FILE_TEMP_NAME = /^\.mcode-[0-9a-f]{16}\.tmp$/u;

interface WorkspaceFileUploadSession {
  readonly id: string;
  /** Request inputs, resolved again on commit in case a directory changed meanwhile. */
  readonly workspace: string;
  readonly filePath: string;
  readonly target: string;
  readonly temp: string;
  readonly handle: FileHandle;
  /** Identity of the temporary file; only this file is renamed or removed. */
  readonly tempIdentity: { readonly dev: bigint; readonly ino: bigint };
  readonly size: number;
  readonly expectedRevision: string | undefined;
  /** Running digest of the sequential bytes; gives the small-file revision without rereading. */
  readonly hash: Hash;
  received: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Renews the temporary file's mtime, so other Runtimes never sweep it as stale. */
  lease: ReturnType<typeof setInterval> | undefined;
  /** The renewal in flight; a commit waits for it, so it cannot touch the committed file. */
  renewing: Promise<unknown> | undefined;
  /** Set once by `end`; every caller of `end` waits for the same cleanup. */
  cleanup: Promise<void> | undefined;
  /** Appends and commit for one upload run one at a time. */
  queue: Promise<unknown>;
  /** Set on abort, expiry, close or a terminal failure; queued work then does nothing. */
  ended: boolean;
}

export interface WorkspaceFileUploadsOptions {
  idleMs?: number;
  /** @internal How often a live upload renews its temporary file's mtime. */
  leaseRefreshMs?: number;
  /** Rejects targets the chunked path must not write; asked on begin and again on commit. */
  admitTarget?: (target: string) => Promise<void>;
  /** @internal Test seam for the temporary file handle. */
  openTemp?: (path: string) => Promise<FileHandle>;
  /** @internal Test seam for the identity check after the rename. */
  lstatPlaced?: (path: string) => Promise<BigIntStats>;
}

/**
 * Chunked save with the same write semantics as `saveWorkspaceFile`: bytes go to a private
 * temporary file next to the target and replace it only on commit, after the path and the
 * expected revision are checked again. Abort, idle expiry, close and every failure remove the
 * temporary file and leave the target untouched.
 */
export class WorkspaceFileUploads {
  private readonly sessions = new Map<string, WorkspaceFileUploadSession>();
  /** Begins between admission and registration; they count against the active limit. */
  private starting = 0;
  private readonly beginning = new Set<Promise<unknown>>();
  /** Uploads whose cleanup is in flight; they have already left `sessions`. */
  private readonly ending = new Set<WorkspaceFileUploadSession>();
  private closed = false;
  private readonly idleMs: number;
  private readonly leaseRefreshMs: number;
  private readonly admitTarget: (target: string) => Promise<void>;
  private readonly openTemp: (path: string) => Promise<FileHandle>;
  private readonly lstatPlaced: (path: string) => Promise<BigIntStats>;

  constructor(options: WorkspaceFileUploadsOptions = {}) {
    this.idleMs = options.idleMs ?? WORKSPACE_FILE_UPLOAD_IDLE_MS;
    this.leaseRefreshMs = options.leaseRefreshMs ?? WORKSPACE_FILE_UPLOAD_LEASE_MS;
    this.admitTarget = options.admitTarget ?? (async () => undefined);
    this.openTemp = options.openTemp ?? ((path) => open(path, 'wx', 0o600));
    this.lstatPlaced = options.lstatPlaced ?? ((path) => lstat(path, { bigint: true }));
  }

  async begin(input: {
    workspace: string;
    filePath: string;
    sizeBytes: number;
    expectedRevision?: string;
  }): Promise<{ uploadId: string; maxChunkBytes: number }> {
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      input.sizeBytes > WORKSPACE_FILE_UPLOAD_MAX_BYTES
    ) {
      throw new WorkspaceFileError('INVALID_REQUEST', 'Invalid upload size');
    }
    if (this.closed) throw new WorkspaceFileError('INVALID_REQUEST', 'Uploads are closed');
    // Reserve the slot before the first await, so concurrent begins cannot pass the limit.
    if (this.sessions.size + this.starting >= WORKSPACE_FILE_UPLOAD_MAX_ACTIVE) {
      throw new WorkspaceFileError('INVALID_REQUEST', 'Too many uploads in progress');
    }
    this.starting += 1;
    const started = this.start(input);
    this.beginning.add(started);
    try {
      return await started;
    } finally {
      this.beginning.delete(started);
      this.starting -= 1;
    }
  }

  private async start(
    input: Parameters<WorkspaceFileUploads['begin']>[0],
  ): Promise<{ uploadId: string; maxChunkBytes: number }> {
    const target = await resolveWorkspaceFileWritePath(input.workspace, input.filePath);
    await this.admitTarget(target);
    // Fail before any bytes move; commit checks again because the file can still change.
    await assertRevision(target, await assertWritableTarget(target), input.expectedRevision);
    await withFileAccessErrors(() => mkdir(dirname(target), { recursive: true }));
    await this.removeStaleTemporaryFiles(dirname(target));
    const temp = join(dirname(target), `.mcode-${randomBytes(8).toString('hex')}.tmp`);
    const handle = await withFileAccessErrors(() => this.openTemp(temp));
    let identity: BigIntStats;
    try {
      identity = await handle.stat({ bigint: true });
    } catch (error) {
      await optional(() => handle.close());
      await optional(() => unlink(temp));
      throw error;
    }
    const session: WorkspaceFileUploadSession = {
      id: randomBytes(16).toString('hex'),
      workspace: input.workspace,
      filePath: input.filePath,
      target,
      temp,
      handle,
      tempIdentity: { dev: identity.dev, ino: identity.ino },
      size: input.sizeBytes,
      expectedRevision: input.expectedRevision,
      hash: createHash('sha256'),
      received: 0,
      timer: undefined,
      lease: undefined,
      renewing: undefined,
      cleanup: undefined,
      queue: Promise.resolve(),
      ended: false,
    };
    if (this.closed) {
      await this.end(session);
      throw new WorkspaceFileError('INVALID_REQUEST', 'Uploads are closed');
    }
    this.sessions.set(session.id, session);
    this.touch(session);
    // Through the handle, so a swapped path cannot redirect it; a failure only shortens the lease.
    // One at a time, so the commit has a single renewal to wait for.
    session.lease = setInterval(() => {
      session.renewing ??= (async () => {
        await optional(() => session.handle.utimes(new Date(), new Date()));
        session.renewing = undefined;
      })();
    }, this.leaseRefreshMs);
    session.lease.unref?.();
    return { uploadId: session.id, maxChunkBytes: WORKSPACE_FILE_UPLOAD_MAX_CHUNK_BYTES };
  }

  async append(input: {
    uploadId: string;
    offset: number;
    contentBase64: string;
  }): Promise<{ receivedBytes: number }> {
    const session = this.require(input.uploadId);
    return this.run(session, async () => {
      this.require(session.id); // Ended while queued?
      const bytes = decodeBase64Content(input.contentBase64, undefined);
      if (bytes.length > WORKSPACE_FILE_UPLOAD_MAX_CHUNK_BYTES) {
        throw new WorkspaceFileError('INVALID_REQUEST', 'Upload chunk is too large');
      }
      if (input.offset !== session.received) {
        throw new WorkspaceFileError('INVALID_REQUEST', 'Upload chunks must be sequential');
      }
      if (session.received + bytes.length > session.size) {
        throw new WorkspaceFileError('INVALID_REQUEST', 'Upload exceeds the declared size');
      }
      try {
        await withFileAccessErrors(() => writeFully(session.handle, bytes, session.received));
      } catch (error) {
        // Part of the chunk may be on disk; the upload cannot continue from a known offset.
        await this.end(session);
        throw error;
      }
      session.hash.update(bytes);
      session.received += bytes.length;
      this.touch(session);
      return { receivedBytes: session.received };
    });
  }

  /** The canonical target and workspace of an upload, for callers that serialize writes. */
  ownerOf(uploadId: string): { target: string; workspace: string } {
    const session = this.require(uploadId);
    return { target: session.target, workspace: session.workspace };
  }

  async commit(input: { uploadId: string }): Promise<{ ok: true; revision: string }> {
    const session = this.require(input.uploadId);
    return this.run(session, async () => {
      this.require(session.id); // Ended while queued?
      if (session.received !== session.size) {
        throw new WorkspaceFileError('INVALID_REQUEST', 'Upload is incomplete');
      }
      // Committing; an idle expiry must not abort the rename halfway.
      if (session.timer) clearTimeout(session.timer);
      session.timer = undefined;
      try {
        const target = await this.verifyCommitTarget(session);
        // Fail early, before the sync; the target is checked again once the sync is done.
        const currentInfo = await assertWritableTarget(target);
        await assertRevision(target, currentInfo, session.expectedRevision);
        // Creation applied umask; restore ordinary permissions, never setuid/setgid.
        if (currentInfo) await session.handle.chmod(currentInfo.mode & 0o777);
        if ((await session.handle.stat()).size !== session.size) {
          throw new Error('Upload temporary file does not hold the declared size');
        }
        await session.handle.sync();
        // The lease is not needed past here. A renewal landing after the rename would change
        // the committed file's mtime and stale the revision returned below, so wait it out.
        clearInterval(session.lease);
        await session.renewing;
        // The digest of the bytes as they arrived; also the revision of a small upload.
        const sum = `sha256:${session.hash.digest('hex')}`;
        const rev = session.size > DEFAULT_MAX_INLINE_FILE_BYTES ? undefined : sum;
        // sync can take long and the target may change meanwhile, so the revision and path
        // checks run again after it, right before the rename.
        await assertRevision(target, await assertWritableTarget(target), session.expectedRevision);
        await this.verifyCommitLocation(session, target);
        if (session.ended) throw new WorkspaceFileError('INVALID_REQUEST', 'Upload was aborted');
        await withFileAccessErrors(() => rename(session.temp, target));
        await this.verifyCommitted(session, target, sum);
        return { ok: true as const, revision: rev ?? (await revisionForPath(target)) };
      } finally {
        await this.end(session);
      }
    });
  }

  /**
   * A directory on the path may have been replaced (for example by a link out of the workspace)
   * since begin; the write must still land on the same in-workspace file, from our own temporary
   * file holding every declared byte.
   */
  private async verifyCommitTarget(session: WorkspaceFileUploadSession): Promise<string> {
    const target = await resolveWorkspaceFileWritePath(session.workspace, session.filePath);
    if (target !== session.target) {
      throw new WorkspaceFileError('REVISION_CONFLICT', 'Workspace file path changed');
    }
    await this.admitTarget(target);
    return target;
  }

  /**
   * The last checks before the rename: the temporary path still names our file, then its
   * directory still is the target's directory inside the workspace. The directory check is last,
   * so a directory swapped before it is caught; the rename follows with no other await.
   *
   * The target revision is checked just before these, after the sync. A write to the target
   * between that check and the rename (a few stat and realpath calls) is still replaced; whole-
   * file saves share this kind of window, as Node offers no compare-and-rename.
   *
   * Remaining window: Node has no renameat, so the rename resolves the directory path again. A
   * process that swaps the directory for a link out of the workspace between the realpath below
   * and the rename can still make it land outside; `verifyCommitted` then reports the failure but
   * does not undo it (deleting there could remove someone else's file). Such a process runs as the
   * same account, and the Runtime already lets agents run shell commands as that account, so this
   * is defence in depth against accidents, not a security boundary.
   */
  private async verifyCommitLocation(session: WorkspaceFileUploadSession, target: string) {
    if (!(await ownsTemporaryFile(session))) {
      throw new WorkspaceFileError('REVISION_CONFLICT', 'Upload temporary file changed');
    }
    const tempDirectory = await withFileAccessErrors(() => realpath(dirname(session.temp)));
    if (tempDirectory !== dirname(target)) {
      throw new WorkspaceFileError('PATH_TRAVERSAL', 'Path traversal denied');
    }
  }

  /**
   * Catches afterwards a swap in the instant between the last check and the rename: the rename
   * must have put our file at the target. FAT and exFAT may renumber a file when it is renamed
   * (macOS msdosfs does for empty files), so a different inode still counts as ours when the
   * target is a regular file at the expected path with our size and the digest of our bytes.
   * Type and size are checked before reading, so a FIFO or an oversized file is never read.
   */
  private async verifyCommitted(session: WorkspaceFileUploadSession, target: string, sum: string) {
    if ((await optional(() => realpath(dirname(target)))) !== dirname(target)) {
      throw new WorkspaceFileError('PATH_TRAVERSAL', 'Path traversal denied');
    }
    const placed = await optional(() => this.lstatPlaced(target));
    if (placed?.dev === session.tempIdentity.dev && placed.ino === session.tempIdentity.ino) return;
    const regular = placed?.isFile() === true && placed.size === BigInt(session.size);
    if (!regular || (await optional(() => digestOfPrefix(target, session.size))) !== sum) {
      throw new WorkspaceFileError('REVISION_CONFLICT', 'Workspace file changed while committing');
    }
  }

  async abort(input: { uploadId: string }): Promise<{ ok: true }> {
    const session = this.sessions.get(input.uploadId);
    if (session) {
      // Marked first: a commit already queued behind an append sees it before renaming.
      session.ended = true;
      if (session.timer) clearTimeout(session.timer);
      session.timer = undefined;
      await session.queue;
      await this.end(session);
    }
    return { ok: true };
  }

  /**
   * Stop admitting uploads, wait for begins in flight, then abort every upload. Never rejects;
   * a temporary file that cannot be removed is left behind for the stale-file sweep.
   */
  async dispose(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.beginning]);
    await Promise.allSettled([...this.sessions.keys()].map((uploadId) => this.abort({ uploadId })));
    // Uploads that were already ending have left `sessions` but may still be cleaning up.
    await Promise.allSettled([...this.ending].map((session) => session.cleanup));
  }

  private require(uploadId: string): WorkspaceFileUploadSession {
    const session = typeof uploadId === 'string' ? this.sessions.get(uploadId) : undefined;
    if (!session || session.ended) {
      throw new WorkspaceFileError('INVALID_REQUEST', 'Upload not found or expired');
    }
    return session;
  }

  /** Serialize work per upload; `queue` never rejects, so a failed step does not block the next. */
  private run<T>(session: WorkspaceFileUploadSession, work: () => Promise<T>): Promise<T> {
    const next = (async () => {
      await session.queue;
      return work();
    })();
    session.queue = (async () => {
      try {
        await next;
      } catch {
        // The caller of `run` receives this failure.
      }
    })();
    return next;
  }

  private touch(session: WorkspaceFileUploadSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => void this.abort({ uploadId: session.id }), this.idleMs);
    session.timer.unref?.();
  }

  /**
   * Terminal: forget the upload and remove its own temporary file. Idempotent; every caller, and
   * `dispose`, waits for the same cleanup, which never rejects.
   */
  private end(session: WorkspaceFileUploadSession): Promise<void> {
    if (session.cleanup) return session.cleanup;
    session.ended = true;
    if (session.timer) clearTimeout(session.timer);
    clearInterval(session.lease);
    session.timer = session.lease = undefined;
    this.sessions.delete(session.id);
    this.ending.add(session);
    session.cleanup = (async () => {
      try {
        // Checked while the handle is still open, so the inode cannot have been reused.
        const owned = await ownsTemporaryFile(session);
        await optional(() => session.handle.close());
        if (owned) await optional(() => unlink(session.temp));
      } finally {
        this.ending.delete(session);
      }
    })();
    return session.cleanup;
  }

  /** Remove temporary files that no save or upload has touched for longer than any can idle. */
  private async removeStaleTemporaryFiles(directory: string): Promise<void> {
    const names = await optional(() => readdir(directory));
    if (!names) return;
    const live = new Set([...this.sessions.values()].map((session) => session.temp));
    const cutoff = Date.now() - WORKSPACE_FILE_STALE_TEMP_MS;
    await Promise.all(
      names
        .filter((name) => WORKSPACE_FILE_TEMP_NAME.test(name))
        .map(async (name) => {
          const path = join(directory, name);
          if (live.has(path)) return;
          const info = await optional(() => lstat(path));
          if (info?.isFile() && info.mtimeMs < cutoff) await optional(() => unlink(path));
        }),
    );
  }
}

/**
 * The digest of the first `size` bytes of a file the caller found regular and of that size; reads
 * no more than that. Opened without following links or blocking, so a FIFO swapped in after the
 * caller's lstat reads as empty (a mismatch) instead of hanging.
 */
async function digestOfPrefix(path: string, size: number): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const hash = createHash('sha256');
  const bytes = size > 0 ? (await open(path, flags)).createReadStream({ end: size - 1 }) : [];
  for await (const chunk of bytes) hash.update(chunk as Buffer);
  return `sha256:${hash.digest('hex')}`;
}

/** Write a whole chunk; `write` may store fewer bytes than asked. */
async function writeFully(handle: FileHandle, bytes: Buffer, position: number): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(
      bytes,
      written,
      bytes.length - written,
      position + written,
    );
    if (!(bytesWritten > 0)) throw new Error('Upload write made no progress');
    written += bytesWritten;
  }
}

/** Whether the temporary path still names the file this upload created. */
async function ownsTemporaryFile(session: WorkspaceFileUploadSession): Promise<boolean> {
  const info = await optional(() => lstat(session.temp, { bigint: true }));
  return (
    info !== undefined &&
    info.isFile() &&
    info.dev === session.tempIdentity.dev &&
    info.ino === session.tempIdentity.ino
  );
}

/** Rejects when the target is no longer at the revision the upload started from. */
async function assertRevision(target: string, info: Stats | undefined, expected?: string) {
  if (expected === undefined) return;
  if (expected !== (info ? await revisionForPath(target) : undefined)) {
    throw new WorkspaceFileError('REVISION_CONFLICT', 'Workspace file revision does not match');
  }
}

/** Same checks as a whole-file save: a file, and writable without truncating it. */
async function assertWritableTarget(target: string): Promise<Stats | undefined> {
  const currentInfo = await optionalFileAccess(() => stat(target));
  if (currentInfo && !currentInfo.isFile()) {
    throw new WorkspaceFileError('NOT_A_FILE', 'Workspace path is not a file');
  }
  if (currentInfo) {
    await withFileAccessErrors(async () => {
      const existing = await open(target, constants.O_WRONLY);
      await existing.close();
    });
  }
  return currentInfo;
}

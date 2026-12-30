import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * {@link createDiskLogTransport} 的配置。transport 把 UTF-8 日志文本写进 `dir` 下按小时切分的文件，
 * 同时限制保留时间和总大小，长期运行的用户机器上占用的磁盘有上限。
 *
 * 每一行在 `write()` 返回前就写进了文件：当前文件一直开着，每行直接写，之后进程崩溃、
 * 内存溢出或被强制结束，这一行也已经在文件里（整机断电时还在系统缓存里的内容除外）。
 * 当前文件开着时被删掉或换掉，距离上次核对超过 1 秒的那次写入会发现，重新建文件接着写。
 * 过期清理在后台跑，不挡写入。
 *
 * 和 Electron 主进程的文件日志（`apps/electron/main/utils/logger.ts`）相比，还有两点不同：
 *
 * 1. **按小时切分，不按天。** 本地 runtime 和 CLI 内嵌的 runtime 忙的时候每小时能写十万行以上，
 *    按天一个文件不好 tail/grep，日志包也只能整天带或者不带。按小时也和反馈日志包、CLI 诊断命令
 *    已经在扫的 `runtime-\d{10}\.log`（YYYYMMDDHH）对得上。
 * 2. **限制总大小。** Electron 日志只按 7 天过期清理，对一天 1MB 左右的界面进程够用；本地 runtime
 *    忙的时候一天就能超过 512MB（SSE 回合、MCP 往来、ND 审计），没有总量上限的话，
 *    一个忙的日子在下一次每日清理之前什么都删不掉。
 */
export interface DiskLogTransportOptions {
  /**
   * Absolute path of the directory to write log files into. Created on first
   * write with `recursive: true`; if the directory cannot be created every
   * subsequent write surfaces the error via {@link DiskLogTransportOptions.onError}
   * without throwing to the caller.
   */
  dir: string;
  /**
   * Filename prefix. The final on-disk name is
   * `<prefix>-<YYYYMMDDHH>.log` (or `<prefix>-<YYYYMMDDHH>.<part>.log` when
   * a single hour exceeds {@link maxBytesPerFile}). Defaults to `runtime` so
   * the output matches the `runtime-\d{10}(?:\.\d+)?\.log` pattern the
   * Electron feedback bundle scanner already recognises.
   */
  prefix?: string;
  /**
   * Soft cap on a single file's bytes. When the current hour's file would
   * exceed this, the transport rolls over to `.1.log`, `.2.log`, ... within
   * the same hour bucket. A single log line that is by itself larger than
   * the cap is written unsplit — losing a whole line is worse than a
   * slightly oversized file.
   *
   * Defaults to 50 MiB. Matches the per-file tail cap the upload bundle
   * applies (`RUNTIME_LOG_TAIL_BYTES = 20 * 1024 * 1024`) with 2.5× headroom
   * so a whole hour still typically fits in one file.
   */
  maxBytesPerFile?: number;
  /**
   * Hard cap on total bytes across all `<prefix>-*.log` files in `dir`. When
   * a rotation triggers the retention sweep and the sum exceeds this cap,
   * the oldest files are unlinked until the sum is ≤ the cap. Defaults to
   * 512 MiB — same order of magnitude as the upload zip cap so we never
   * silently accumulate more than the user could actually ship in a
   * feedback bundle.
   */
  maxTotalBytes?: number;
  /**
   * Hard cutoff by mtime. Files older than `now - retentionMs` are deleted
   * on the next retention sweep. Defaults to 7 days to match the Electron
   * main-process log cleanup (`cleanupOldLogs` in `utils/logger.ts`).
   */
  retentionMs?: number;
  /**
   * 时钟。每次 {@link DiskLogTransport.write} 调一次（算当前小时，判断要不要核对开着的文件），
   * 每次清理调一次（算过期时间）。测试传可控的时钟，不用真的等时间过去。默认 `Date.now`。
   */
  now?: () => number;
  /**
   * 磁盘出错时的回调。{@link DiskLogTransport.write} 不会抛错，打日志不能把调用方弄坏，
   * 所有磁盘错误（mkdir、打开、写入、关闭、删除）都交到这里。默认什么都不做。
   */
  onError?: (err: Error) => void;
}

/**
 * {@link createDiskLogTransport} 返回的句柄。调用方负责在退出时调用 {@link close}。
 */
export interface DiskLogTransport {
  /**
   * 把一段文本追加到当前文件，返回前就已经写进文件（交给了操作系统）。同一个 transport 的写入
   * 按调用顺序落盘。返回这段文本有没有写进文件：写失败时错误交给 `onError`，不抛给调用方；
   * {@link close} 之后的写入直接丢掉，也返回 false。
   */
  write(text: string): boolean;
  /**
   * 写入都是当场完成的，没有排队的写入要等，直接返回。保留它是给上传日志前先调一下的老调用方。
   */
  flush(): Promise<void>;
  /**
   * 关掉当前文件，等后台清理跑完再清理一次，之后不再接受写入。可以重复调用。
   */
  close(): Promise<void>;
  /**
   * Absolute path of the file the next write would append to, or `null`
   * before the first write has picked an hour bucket. Exposed for tests
   * and diagnostics — production callers should not depend on this.
   */
  getCurrentFilePath(): string | null;
}

const DEFAULT_MAX_BYTES_PER_FILE = 50 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 开着的日志文件距离上次核对超过这么久（毫秒），下一次写之前按路径再核对一次。按会话的日志文件也用它。 */
export const OPEN_FILE_CHECK_INTERVAL_MS = 1000;

interface RotationState {
  hourKey: string | null;
  partIndex: number;
  currentPath: string | null;
  currentSize: number;
  /** 当前文件打开着的文件描述符；还没打开或已经关掉时为 null。 */
  fd: number | null;
  /** 上次确认 {@link fd} 还是 {@link currentPath} 上那个文件的时间（`now()` 的值）。 */
  checkedAt: number;
}

/**
 * Build an hourly-rotating file transport with retention + total-bytes cap.
 *
 * Ownership contract: the caller (typically a runtime host wiring block)
 * owns the returned handle and must call {@link DiskLogTransport.close} on
 * shutdown. The transport does NOT install any process-level exit hooks —
 * that is a host concern.
 */
export function createDiskLogTransport(opts: DiskLogTransportOptions): DiskLogTransport {
  const dir = opts.dir;
  const prefix = opts.prefix ?? 'runtime';
  const maxBytesPerFile = opts.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
  const now = opts.now ?? Date.now;
  const onError = opts.onError ?? (() => {});

  if (prefix.length === 0 || /[/\\]/.test(prefix)) {
    throw new Error(`createDiskLogTransport: invalid prefix ${JSON.stringify(prefix)}`);
  }
  if (maxBytesPerFile <= 0 || maxTotalBytes <= 0 || retentionMs <= 0) {
    throw new Error(
      'createDiskLogTransport: maxBytesPerFile, maxTotalBytes, retentionMs must be > 0',
    );
  }

  const state: RotationState = {
    hourKey: null,
    partIndex: 0,
    currentPath: null,
    currentSize: 0,
    fd: null,
    checkedAt: 0,
  };

  let dirEnsured = false;
  let closed = false;
  let sweepInFlight = false;
  let sweepQueued = false;

  const filenameFor = (hourKey: string, part: number): string =>
    part === 0 ? `${prefix}-${hourKey}.log` : `${prefix}-${hourKey}.${part}.log`;

  const ensureDir = (): void => {
    if (dirEnsured) return;
    fs.mkdirSync(dir, { recursive: true });
    dirEnsured = true;
  };

  // 关掉当前文件：换小时、写满换下一个分片、写失败和 close() 时调用。
  const closeFile = (): void => {
    const fd = state.fd;
    if (fd === null) return;
    state.fd = null;
    try {
      fs.closeSync(fd);
    } catch (err) {
      onError(err as Error);
    }
  };

  // 以追加方式打开文件。日志目录在运行中被删掉时，重建一次再打开。
  const openFile = (filePath: string): number => {
    try {
      return fs.openSync(filePath, 'a');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      fs.mkdirSync(dir, { recursive: true });
      return fs.openSync(filePath, 'a');
    }
  };

  const rotateFor = (byteLen: number, at: number): boolean => {
    const hourKey = formatHourKey(at);
    if (hourKey !== state.hourKey) {
      closeFile();
      state.hourKey = hourKey;
      state.partIndex = 0;
      state.currentPath = path.join(dir, filenameFor(hourKey, 0));
      state.currentSize = fileSizeOr0(state.currentPath);
      scheduleSweep();
    }
    // Roll to `.N.log` inside the same hour bucket if the write would push
    // us past maxBytesPerFile. Skip when `currentSize === 0` so a single
    // oversized log line still lands somewhere instead of triggering an
    // infinite roll loop.
    let rolledIntraHour = false;
    while (state.currentSize > 0 && state.currentSize + byteLen > maxBytesPerFile) {
      closeFile();
      state.partIndex += 1;
      state.currentPath = path.join(dir, filenameFor(state.hourKey, state.partIndex));
      state.currentSize = fileSizeOr0(state.currentPath);
      rolledIntraHour = true;
    }
    return rolledIntraHour;
  };

  const scheduleSweep = (): void => {
    if (sweepInFlight) {
      sweepQueued = true;
      return;
    }
    sweepInFlight = true;
    // 清理放到后台跑，慢的清理不会拖住任何一行日志。它从不删最新的文件，也就不会删到正在写的文件。
    void Promise.resolve()
      .then(() => runRetentionSweep({ dir, prefix, maxTotalBytes, retentionMs, now, onError }))
      .catch((err) => onError(err as Error))
      .finally(() => {
        sweepInFlight = false;
        if (sweepQueued) {
          sweepQueued = false;
          scheduleSweep();
        }
      });
  };

  const write = (text: string): boolean => {
    if (closed) return false;
    const buf = Buffer.from(text, 'utf8');
    const at = now();
    try {
      ensureDir();
      const rolledIntraHour = rotateFor(buf.byteLength, at);
      if (!state.currentPath) return false;
      // 距离上次核对超过 1 秒时，按路径核对开着的文件；被删掉或换掉了就关掉，下面重新打开（会新建文件）。
      if (state.fd !== null && at - state.checkedAt > OPEN_FILE_CHECK_INTERVAL_MS) {
        state.checkedAt = at;
        if (!fdMatchesPath(state.fd, state.currentPath)) {
          closeFile();
          state.currentSize = fileSizeOr0(state.currentPath);
        }
      }
      if (state.fd === null) {
        state.fd = openFile(state.currentPath);
        state.checkedAt = at;
      }
      writeFully(state.fd, buf);
      state.currentSize += buf.byteLength;
      // Intra-hour rollover is exactly the case where a single hour is on
      // track to blow past `maxTotalBytes` — a busy hour can produce many
      // `.N.log` shards before the natural hour-boundary sweep. Kick the
      // sweep after the new shard is written so the total-bytes cap sees the
      // shard that caused the rollover. (Codex Review P2 on MR !3981.)
      if (rolledIntraHour) {
        scheduleSweep();
      }
      return true;
    } catch (err) {
      // 写失败时关掉文件，下一次写入重新打开：打不开的原因（比如文件位置被目录占着）消失后就能接着写。
      // 文件开着时被删掉或换掉不会让写入失败，靠上面写之前的核对发现。
      closeFile();
      onError(err as Error);
      return false;
    }
  };

  const flush = async (): Promise<void> => {};

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    closeFile();
    // Wait for any in-flight background sweep before running the final one,
    // so the final result is deterministic for tests.
    await waitFor(() => !sweepInFlight);
    try {
      await runRetentionSweep({ dir, prefix, maxTotalBytes, retentionMs, now, onError });
    } catch (err) {
      onError(err as Error);
    }
  };

  return {
    write,
    flush,
    close,
    getCurrentFilePath: () => state.currentPath,
  };
}

/**
 * Format an epoch-ms timestamp as `YYYYMMDDHH` in the local timezone. Local
 * TZ matches the Electron main-process file logger (`getDateString()`),
 * which uses the user's wall-clock time so the filename lines up with what
 * they see in the UI when they trigger a feedback upload.
 */
export function formatHourKey(epochMs: number): string {
  const d = new Date(epochMs);
  const y = d.getFullYear().toString().padStart(4, '0');
  const m = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  const hh = d.getHours().toString().padStart(2, '0');
  return `${y}${m}${day}${hh}`;
}

function fileSizeOr0(p: string): number {
  try {
    const stat = fs.statSync(p);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/**
 * `fd` 是不是还是 `filePath` 上的那个文件。文件开着时被删掉或换掉（用户手动删日志、共用数据目录的另一个
 * 进程清理），往旧的 fd 写不会出错，行会写进已经删掉的文件，所以写之前隔一阵按路径核对一次。按路径查不到
 * （ENOENT，或者 Windows 上删除还没完成时的 EPERM 等）也算不是。按会话的日志文件也用它，不在包外导出。
 */
export function fdMatchesPath(fd: number, filePath: string): boolean {
  try {
    const onDisk = fs.statSync(filePath);
    const open = fs.fstatSync(fd);
    return onDisk.ino === open.ino && onDisk.dev === open.dev;
  } catch {
    return false;
  }
}

/** 把整段内容写进文件；一次没写完就接着写剩下的。按会话的日志文件也用它，不在包外导出。 */
export function writeFully(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error('disk log write made no progress');
    offset += written;
  }
}

async function waitFor(pred: () => boolean, tries = 50, delayMs = 5): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (pred()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
}

interface SweepOptions {
  dir: string;
  prefix: string;
  maxTotalBytes: number;
  retentionMs: number;
  now: () => number;
  onError: (err: Error) => void;
}

/**
 * Enforce retention (mtime cutoff) and total-bytes cap on the log directory.
 *
 * Sweep is best-effort: individual unlink errors are surfaced via `onError`
 * and skipped; a `readdir` failure is treated as "directory does not exist
 * yet" (typical before the very first write) and returns silently.
 */
async function runRetentionSweep(opts: SweepOptions): Promise<void> {
  const { dir, prefix, maxTotalBytes, retentionMs, now, onError } = opts;
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  const pattern = new RegExp(`^${escapeRegex(prefix)}-\\d{10}(?:\\.\\d+)?\\.log$`);
  const cutoff = now() - retentionMs;

  interface Entry {
    path: string;
    size: number;
    mtimeMs: number;
    live: boolean;
  }

  const stats: Entry[] = [];
  for (const name of entries) {
    if (!pattern.test(name)) continue;
    const filePath = path.join(dir, name);
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) continue;
      stats.push({ path: filePath, size: stat.size, mtimeMs: stat.mtimeMs, live: true });
    } catch {
      // Skip individual failures
    }
  }

  // 1) mtime retention
  for (const e of stats) {
    if (e.mtimeMs < cutoff) {
      try {
        await fsp.unlink(e.path);
        e.live = false;
      } catch (err) {
        onError(err as Error);
      }
    }
  }

  // 2) total-bytes cap — evict oldest until under budget. Keep at least the
  //    newest file even if it alone exceeds the cap, so the transport can
  //    still land the current hour's writes.
  const remaining = stats
    .filter((e) => e.live)
    .sort((a, b) => a.mtimeMs - b.mtimeMs || compareLogPaths(a.path, b.path));
  let total = remaining.reduce((sum, e) => sum + e.size, 0);
  for (let i = 0; i < remaining.length - 1 && total > maxTotalBytes; i += 1) {
    const e = remaining[i];
    if (!e) continue;
    try {
      await fsp.unlink(e.path);
      total -= e.size;
    } catch (err) {
      onError(err as Error);
    }
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compareLogPaths(a: string, b: string): number {
  const ap = parseLogPath(path.basename(a));
  const bp = parseLogPath(path.basename(b));
  if (!ap || !bp) return path.basename(a).localeCompare(path.basename(b));
  return ap.hourKey.localeCompare(bp.hourKey) || ap.partIndex - bp.partIndex;
}

function parseLogPath(name: string): { hourKey: string; partIndex: number } | null {
  const match = /-(\d{10})(?:\.(\d+))?\.log$/.exec(name);
  if (!match) return null;
  const hourKey = match[1];
  if (!hourKey) return null;
  return { hourKey, partIndex: match[2] ? Number(match[2]) : 0 };
}

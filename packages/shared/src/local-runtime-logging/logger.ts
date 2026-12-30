import path from 'node:path';
import type { Logger as PinoLogger } from 'pino';

import {
  createDiskLogTransport,
  createSessionLogger,
  createSessionLogTransport,
  createStructuredLogger,
  readLogSessionId,
  SESSION_LOG_DIR,
  wrapTraceContextLogger,
  type DiskLogTransport,
  type DiskLogTransportOptions,
  type SessionLogTransport,
  type SessionLogTransportOptions,
  type StructuredLoggerOptions,
  type TraceContextLike,
} from '../logging/index.js';

/**
 * local-runtime logger facade.
 *
 * Per `.harness/docs/local-runtime-observability.md` — local-runtime business
 * code MUST import logger APIs from this module, never call `console.*` and
 * never reach into `@mavis/shared/logging` directly. This keeps the field
 * shape stable, sources go through the trace-context wrapper, and the host
 * can later swap the underlying transport without touching call sites.
 *
 * Allowed APIs: the six methods on `logger` — `info`, `warn`, `error`,
 * `ctxInfo`, `ctxWarn`, `ctxError`.
 *
 * Diagnostic events (privacy-tagged JSONL, redaction metadata, diagnostic
 * bundles) intentionally stay in `packages/local-runtime-v2/src/infra/observability/`
 * — that module is the diagnostic event sink, not the engineering logger.
 *
 * Persistent-disk fan-out (hourly-rotating file, retention cutoff, total-bytes
 * cap) is opt-in: the host wiring calls {@link configureLocalRuntimeLogging}
 * during boot with a real `dir`, which swaps the module-level base logger for
 * one whose pretty output is teed into
 * `<dataDir>/v2/observability/logs/runtime-<YYYYMMDDHH>[.N].log`. Feedback and
 * local diagnostic bundles scan that prefix, so once disk fan-out is on,
 * every module that uses this facade shows up in user-triggered diagnostics
 * automatically.
 *
 * Permission records and Bunny's own lines (`bunny.*`, `bunny_context_config`) that name a
 * Session (top-level `session_id` or `sessionId`) are written to that Session's own file instead,
 * `<dir>/sessions/<sessionId>/runtime-MM-DD.log`, and not to the terminal or
 * the hourly file; warnings and errors go to both. The Session files get the
 * same size limits and retention as the hourly file. Diagnostic bundles take
 * the Session files of the Session they are about.
 *
 * 每条日志在调用返回前就写进了文件，runtime 随后崩溃也不丢。`loggerOptions.diskOnly` 打开时
 * （桌面端打包版），日志只写文件，写文件失败的那一行才打到终端，由 main 记下来。
 */

export type LogFields = Record<string, unknown>;

// Layout of the per-Session files, for readers such as diagnostic bundles.
export { isSessionLogFile, SESSION_LOG_DIR } from '../logging/index.js';

/**
 * Options for {@link configureLocalRuntimeLogging}. The disk-transport knobs
 * mirror {@link DiskLogTransportOptions} but with `dir` promoted to a
 * top-level required field so callers cannot accidentally initialise the disk
 * transport without a target directory.
 */
export interface ConfigureLocalRuntimeLoggingOptions extends Omit<DiskLogTransportOptions, 'dir'> {
  /**
   * Absolute path of the log directory. When omitted, disk fan-out is
   * disabled and the base logger writes to stdout only (existing behaviour
   * before this facade grew a disk arm).
   */
  dir?: string;
  /**
   * pino logger 的选项。桌面端打包版在这里打开 `diskOnly`，测试也会用。Session 文件的 logger
   * 只取其中的 `level`、`env` 和 `destination`（写 Session 文件失败的行改写到这里）。
   */
  loggerOptions?: Omit<StructuredLoggerOptions, 'disk'>;
}

let activeDisk: DiskLogTransport | null = null;
let activeSessionDisk: SessionLogTransport | null = null;
let baseLogger: PinoLogger = wrapTraceContextLogger(createStructuredLogger());
let sessionLogger: PinoLogger | null = null;

/**
 * Install (or re-install) the local-runtime engineering logger. Called by
 * the host wiring during boot. Safe to call more than once — the previous
 * disk transport (if any) is detached synchronously and its final flush
 * runs in the background so the caller is not held on cold-start latency.
 *
 * When `opts.dir` is omitted the disk arm is disabled and the base logger
 * falls back to stdout-only. That path is intended for tests / CLI utilities
 * that don't own a `dataDir` yet.
 */
export function configureLocalRuntimeLogging(opts: ConfigureLocalRuntimeLoggingOptions = {}): void {
  const previous = activeDisk;
  const previousSession = activeSessionDisk;
  activeDisk = null;
  activeSessionDisk = null;
  sessionLogger = null;

  if (opts.dir) {
    const {
      dir,
      prefix,
      maxBytesPerFile,
      maxTotalBytes,
      retentionMs,
      now,
      onError,
      loggerOptions,
    } = opts;
    const diskOpts: DiskLogTransportOptions = { dir };
    if (prefix !== undefined) diskOpts.prefix = prefix;
    if (maxBytesPerFile !== undefined) diskOpts.maxBytesPerFile = maxBytesPerFile;
    if (maxTotalBytes !== undefined) diskOpts.maxTotalBytes = maxTotalBytes;
    if (retentionMs !== undefined) diskOpts.retentionMs = retentionMs;
    if (now !== undefined) diskOpts.now = now;
    if (onError !== undefined) diskOpts.onError = onError;
    const disk = createDiskLogTransport(diskOpts);
    activeDisk = disk;
    baseLogger = wrapTraceContextLogger(createStructuredLogger({ ...loggerOptions, disk }));

    // Session files use the same limits as the hourly log, counted separately.
    const sessionDiskOpts: SessionLogTransportOptions = { dir: path.join(dir, SESSION_LOG_DIR) };
    if (maxBytesPerFile !== undefined) sessionDiskOpts.maxBytesPerFile = maxBytesPerFile;
    if (maxTotalBytes !== undefined) sessionDiskOpts.maxTotalBytes = maxTotalBytes;
    if (retentionMs !== undefined) sessionDiskOpts.retentionMs = retentionMs;
    if (now !== undefined) sessionDiskOpts.now = now;
    if (onError !== undefined) sessionDiskOpts.onError = onError;
    const sessionDisk = createSessionLogTransport(sessionDiskOpts);
    activeSessionDisk = sessionDisk;
    sessionLogger = wrapTraceContextLogger(createSessionLogger(sessionDisk, loggerOptions));
  } else {
    baseLogger = wrapTraceContextLogger(createStructuredLogger(opts.loggerOptions ?? {}));
  }

  // Fire-and-forget: the previous transports keep draining their own write
  // chains in the background. Any close errors already routed through the
  // transports' `onError` sink; we just prevent an unhandled rejection.
  if (previous) void previous.close().catch(() => {});
  if (previousSession) void previousSession.close().catch(() => {});
}

/**
 * 日志已经是当场写进文件的；这里等 Session 文件的后台清理跑完，不拆掉 logger。上传日志、
 * 导出诊断包之前调用，读日志目录时不会碰上正在删的文件。
 */
export async function flushLocalRuntimeLogging(): Promise<void> {
  await Promise.all([activeDisk?.flush(), activeSessionDisk?.flush()]);
}

/**
 * Close the disk transport (flush + retention sweep + stop accepting new
 * writes). Called during Electron `will-quit` / CLI graceful shutdown so the
 * final rotation sweep runs before the process exits.
 *
 * After shutdown the module-level logger keeps working (stdout only) — a
 * subsequent {@link configureLocalRuntimeLogging} call re-installs it.
 */
export async function shutdownLocalRuntimeLogging(): Promise<void> {
  if (!activeDisk) return;
  const old = activeDisk;
  const oldSession = activeSessionDisk;
  activeDisk = null;
  activeSessionDisk = null;
  sessionLogger = null;
  // Close errors were already surfaced via onError.
  await Promise.allSettled([old.close(), oldSession?.close()]);
  baseLogger = wrapTraceContextLogger(createStructuredLogger());
}

/**
 * The complete facade surface: plain leveled logging plus the ctx* variants
 * that carry a trace context. The ctx* methods put the context into the
 * standard `{ ctx: { traceId } }` field slot the trace-context wrapper
 * renders (never hand-write a `traceId` field — see the observability doc).
 * One object on purpose: consumers that receive dependencies instead of
 * importing this module (e.g. the local-runtime-v2 HTTP pipeline) inject
 * `logger` as-is, so their tests can assert log behavior with capturing
 * fakes instead of module mocking.
 */
export interface LocalRuntimeLogger {
  info(fields: LogFields, message: string): void;
  warn(fields: LogFields, message: string): void;
  error(fields: LogFields, message: string): void;
  ctxInfo(ctx: TraceContextLike, fields: LogFields, message: string): void;
  ctxWarn(ctx: TraceContextLike, fields: LogFields, message: string): void;
  ctxError(ctx: TraceContextLike, fields: LogFields, message: string): void;
}

/**
 * Permission and Bunny records that name a Session go to that Session's file instead of
 * the terminal and the hourly runtime log; warnings and errors go to both.
 */
function write(level: 'info' | 'warn' | 'error', fields: LogFields, message: string): void {
  if (sessionLogger && isSessionRecord(message) && readLogSessionId(fields)) {
    sessionLogger[level](fields, message);
    if (level === 'info') return;
  }
  baseLogger[level](fields, message);
}

/**
 * Records kept with their Session: permission decisions and Bunny's own lines (`bunny.*`,
 * `bunny_context_config`).
 */
function isSessionRecord(message: string): boolean {
  return (
    message.startsWith('permission.') ||
    message.startsWith('[permission] ') ||
    message.startsWith('bunny.') ||
    message === 'bunny_context_config'
  );
}

export const logger: LocalRuntimeLogger = {
  info(fields: LogFields, message: string): void {
    write('info', fields, message);
  },
  warn(fields: LogFields, message: string): void {
    write('warn', fields, message);
  },
  error(fields: LogFields, message: string): void {
    write('error', fields, message);
  },
  ctxInfo(ctx: TraceContextLike, fields: LogFields, message: string): void {
    write('info', { ctx, ...fields }, message);
  },
  ctxWarn(ctx: TraceContextLike, fields: LogFields, message: string): void {
    write('warn', { ctx, ...fields }, message);
  },
  ctxError(ctx: TraceContextLike, fields: LogFields, message: string): void {
    write('error', { ctx, ...fields }, message);
  },
};

export type { TraceContextLike, StructuredLoggerOptions, DiskLogTransport };

/**
 * Test-only helper: returns the underlying pino logger so spec files can
 * assert structured calls without rebuilding the facade. Not part of the
 * package's runtime API and not re-exported from `index.ts`.
 *
 * @internal
 */
export function __getBaseLoggerForTests(): PinoLogger {
  return baseLogger;
}

/**
 * Test-only helper: returns the active disk transport so spec files can
 * inspect rotation state / flush during assertions.
 *
 * @internal
 */
export function __getActiveDiskTransportForTests(): DiskLogTransport | null {
  return activeDisk;
}

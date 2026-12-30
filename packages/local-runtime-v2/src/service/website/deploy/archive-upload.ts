import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import JSZip from 'jszip';

import type { LocalWebsiteDeployStage } from '@mavis/agent-tools/desktop';

import { logger } from '../../../infra/logging/logger.js';

import { deployFailure, ensureNotAborted, runDeployStage } from './deploy-failure.js';

const GET_UPLOAD_URL_PATH = '/mavis/api/v1/mcp/get_upload_url';
const ARCHIVE_MIME = 'application/zip';
const ARCHIVE_GENERATE_OPTIONS = {
  type: 'nodebuffer',
  compression: 'DEFLATE',
  compressionOptions: { level: 6 },
} as const;

/** Default exclusions keep dev output and credentials out of public archives. */
export const DEFAULT_IGNORE_PATTERNS: readonly RegExp[] = [
  /^\.git$/u,
  /^node_modules$/u,
  /^\.DS_Store$/u,
  /^\.env(\..+)?$/u,
];

/** Gateway capabilities needed to obtain a presigned URL and upload an archive. */
export interface WebsiteDeployGateway {
  postGatewayJson(
    pathname: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  putBytes(
    url: string,
    body: RequestInit['body'],
    headers: Record<string, string>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<void>;
}

export interface DeployableFile {
  absPath: string;
  relPath: string;
  bytes: number;
}

export interface UploadedArchive {
  ossKey: string;
}

interface UploadArchiveInput {
  files: DeployableFile[];
  archiveName: string;
  gateway: WebsiteDeployGateway;
  signal?: AbortSignal;
  timeoutMs: number;
  source: boolean;
  differentFromOssKey?: string;
}

/**
 * Recursively walks a deploy root while omitting ignored entries and symlinks.
 * Relative paths always use POSIX separators for the backend archive contract.
 */
export async function walkDeployableFiles(
  rootDir: string,
  ignorePatterns: readonly RegExp[] = DEFAULT_IGNORE_PATTERNS,
  excludedDir?: string,
): Promise<DeployableFile[]> {
  const rootReal = await realpath(rootDir);
  const excludedReal = excludedDir ? await realpath(excludedDir) : undefined;
  if (excludedReal && (rootReal === excludedReal || isPathInside(excludedReal, rootReal))) {
    return [];
  }
  const out: DeployableFile[] = [];
  const stack: string[] = [rootReal];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const file = await inspectDeployableEntry({
        rootReal,
        dir,
        ent,
        ignorePatterns,
        excludedReal,
      });
      if (file?.kind === 'directory') stack.push(file.realPath);
      if (file?.kind === 'file') out.push(file.file);
    }
  }
  return out;
}

export async function uploadArchive(input: UploadArchiveInput): Promise<UploadedArchive> {
  const packagingStage: LocalWebsiteDeployStage = input.source ? 'upload_source' : 'upload_site';
  ensureNotAborted(
    input.signal,
    `before ${input.source ? 'source' : 'site'} upload`,
    packagingStage,
  );
  const archive = await runDeployStage(packagingStage, input.signal, () =>
    packZip(input.files, input.signal, packagingStage),
  );
  const uploadUrlStage: LocalWebsiteDeployStage = input.source
    ? 'get_upload_url_source'
    : 'get_upload_url';
  const presigned = (await runDeployStage(uploadUrlStage, input.signal, () =>
    input.gateway.postGatewayJson(
      GET_UPLOAD_URL_PATH,
      {
        filename: input.archiveName,
        mime_type: ARCHIVE_MIME,
        size_bytes: archive.byteLength,
        category: 'website',
      },
      input.signal,
      input.timeoutMs,
    ),
  )) as {
    code?: number;
    put_url?: string;
    oss_key?: string;
    error?: string;
    message?: string;
  };
  const { putUrl, ossKey } = readPresignedArchive(presigned, uploadUrlStage);
  if (input.differentFromOssKey === ossKey) {
    throw deployFailure(
      'website_deploy get_upload_url_source returned the public site archive key.',
      'upload_url_rejected',
      uploadUrlStage,
    );
  }
  const uploadStage: LocalWebsiteDeployStage = input.source
    ? 'upload_source_archive'
    : 'upload_archive';
  await runDeployStage(uploadStage, input.signal, () =>
    input.gateway.putBytes(
      putUrl,
      // Normalize Buffer<ArrayBufferLike> for Node 22's DOM BodyInit type;
      // the archive bytes are unchanged.
      new Uint8Array(archive),
      { 'Content-Type': ARCHIVE_MIME },
      input.signal,
      input.timeoutMs,
    ),
  );
  return { ossKey };
}

function readPresignedArchive(
  presigned: {
    code?: number;
    put_url?: string;
    oss_key?: string;
    error?: string;
    message?: string;
  },
  stage: LocalWebsiteDeployStage,
): { putUrl: string; ossKey: string } {
  if ((presigned.code ?? 0) !== 0 || !presigned.put_url || !presigned.oss_key) {
    const detail = presigned.error || presigned.message || 'no put_url/oss_key returned';
    throw deployFailure(
      `website_deploy ${stage} failed: code=${presigned.code ?? 'unknown'} ${detail}`,
      'upload_url_rejected',
      stage,
    );
  }
  return { putUrl: presigned.put_url, ossKey: presigned.oss_key };
}

async function inspectDeployableEntry(input: {
  readonly rootReal: string;
  readonly dir: string;
  readonly ent: import('node:fs').Dirent;
  readonly ignorePatterns: readonly RegExp[];
  readonly excludedReal: string | undefined;
}): Promise<
  | { readonly kind: 'directory'; readonly realPath: string }
  | { readonly kind: 'file'; readonly file: DeployableFile }
  | undefined
> {
  const { rootReal, dir, ent, ignorePatterns, excludedReal } = input;
  if (ignorePatterns.some((re) => re.test(ent.name)) || ent.isSymbolicLink()) return undefined;
  const abs = join(dir, ent.name);
  if (ent.isDirectory()) {
    const realPath = await realpath(abs);
    return excludedReal && realPath === excludedReal ? undefined : { kind: 'directory', realPath };
  }
  if (!ent.isFile()) return undefined;
  const st = await lstat(abs);
  if (!st.isFile()) return undefined;
  return {
    kind: 'file',
    file: { absPath: abs, relPath: relative(rootReal, abs).split(sep).join('/'), bytes: st.size },
  };
}

function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function packZip(
  files: DeployableFile[],
  signal: AbortSignal | undefined,
  stage: LocalWebsiteDeployStage,
): Promise<Buffer> {
  const zip = new JSZip();
  for (const file of files) {
    ensureNotAborted(signal, 'during packaging', stage);
    // Read one file at a time. A createReadStream entry opens its descriptor as
    // soon as it is created and JSZip only drains it inside generateAsync, so a
    // stream error on a not-yet-processed entry is swallowed and the archive
    // never finishes; opening every file up front also exhausts the descriptor
    // limit on large sites. A failed read throws here and becomes packaging_failed.
    zip.file(file.relPath, await readPackagedFile(file.absPath, stage));
  }
  const archive = await generateArchive(zip, signal, stage);
  ensureNotAborted(signal, 'after packaging', stage);
  return archive;
}

/** Reads one file for the archive and logs the failure code (never the path). */
async function readPackagedFile(absPath: string, stage: LocalWebsiteDeployStage): Promise<Buffer> {
  try {
    return await readFile(absPath);
  } catch (err) {
    logger.warn(
      { stage, result: 'failed', error_code: fsErrorCode(err) },
      'website deploy packaging read failed',
    );
    throw err;
  }
}

function fsErrorCode(err: unknown): string {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : 'unknown';
}

/**
 * Runs generateAsync so an abort settles the deploy immediately. Promise.race
 * keeps a handler on the losing promise, so a later rejection from the
 * abandoned generateAsync cannot surface as an unhandled rejection.
 */
async function generateArchive(
  zip: JSZip,
  signal: AbortSignal | undefined,
  stage: LocalWebsiteDeployStage,
): Promise<Buffer> {
  if (signal === undefined) return zip.generateAsync(ARCHIVE_GENERATE_OPTIONS);
  const { promise: aborted, dispose } = abortRejection(signal, stage);
  try {
    return await Promise.race([zip.generateAsync(ARCHIVE_GENERATE_OPTIONS), aborted]);
  } finally {
    dispose();
  }
}

/** Rejects as soon as `signal` aborts; `dispose` detaches the listener. */
function abortRejection(
  signal: AbortSignal,
  stage: LocalWebsiteDeployStage,
): { promise: Promise<never>; dispose: () => void } {
  let rejectAbort: ((reason: unknown) => void) | undefined;
  const onAbort = (): void => {
    // The abandoned generateAsync keeps compressing until it finishes; it cannot be cancelled.
    logger.warn({ stage, result: 'aborted' }, 'website deploy aborted during archive generation');
    rejectAbort?.(deployFailure('website_deploy aborted during packaging', 'aborted', stage));
  };
  const promise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  signal.addEventListener('abort', onAbort, { once: true });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

export function totalBytes(files: readonly DeployableFile[]): number {
  return files.reduce((sum, file) => sum + file.bytes, 0);
}

export function sanitizeStem(name: string): string {
  const replaced = name.replace(/[^A-Za-z0-9_-]/gu, '_');
  let start = 0;
  while (start < replaced.length && replaced.charCodeAt(start) === 95) start += 1;
  let end = replaced.length;
  while (end > start && replaced.charCodeAt(end - 1) === 95) end -= 1;
  return replaced.slice(start, end);
}

import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isSensitivePath } from '@mavis/shared/sensitive-paths';
import { PPTX_PREVIEW_LIMITS_V1 } from '@mavis/shared/pptx-rendering';
import type {
  DiagnosticArtifact,
  DiagnosticArtifactCollectInput,
  DiagnosticArtifactSource,
  DiagnosticSourceDescription,
} from '../diagnostics/diagnostic-bundle.js';
import {
  formatV2TimestampParts,
  isPathInside,
  resolveV2AssetDir,
  resolveV2DirectoryContract,
  sanitizeV2PathSegment,
  type DataDirInput,
} from '../legacy-db/v2-paths.js';
import { readRemoteAssetSource, type RemoteAssetTransport } from './assets-remote-source.js';

const DEFAULT_MAX_LOCAL_ASSET_BYTES = 100 * 1024 * 1024;
const LOCAL_ASSET_STREAM_BUFFER_BYTES = 64 * 1024;

type LocalAssetKind = 'file' | 'image' | 'audio' | 'video' | 'document' | 'archive' | 'binary';
type LocalAssetSourceKind =
  | 'user-upload'
  | 'user-paste'
  | 'generated'
  | 'legacy-migration'
  | 'current-migration'
  | 'unknown';

export interface LocalRuntimeAssetRecord {
  schemaVersion: 1;
  assetId: string;
  kind: LocalAssetKind;
  sourceKind: LocalAssetSourceKind;
  fileName: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  absolutePath: string;
  relativePath: string;
  createdAtMs: number;
  privacy: 'raw-user-asset';
  /** 清理文件名或复制链接后，仍保留来源的敏感标记，不额外记录原路径。 */
  sensitiveSource?: boolean;
  diagnosticUploadDefault: 'never';
  sessionId?: string;
  turnId?: string;
  sourcePath?: string;
  generatedBy?: string;
}

export class LocalAssetManifestDiagnosticSource implements DiagnosticArtifactSource {
  readonly id = 'asset-manifest';
  private readonly dataDir: DataDirInput;

  constructor(dataDir: DataDirInput) {
    this.dataDir = dataDir;
  }

  describe(): DiagnosticSourceDescription {
    return {
      label: 'Local asset manifest',
      privacy: 'masked',
      uploadDefault: 'consent-required',
    };
  }

  async collect(input: DiagnosticArtifactCollectInput): Promise<DiagnosticArtifact[]> {
    const records = listAssetSidecars(resolveV2DirectoryContract(this.dataDir).assets)
      .flatMap((filePath) => readAssetSidecar(filePath))
      .filter((record) => record.createdAtMs >= input.sinceMs)
      .map((record) => ({
        assetId: record.assetId,
        kind: record.kind,
        sourceKind: record.sourceKind,
        fileName: record.fileName,
        mimeType: record.mimeType,
        bytes: record.bytes,
        sha256: record.sha256,
        relativePath: record.relativePath,
        createdAtMs: record.createdAtMs,
        diagnosticUploadDefault: record.diagnosticUploadDefault,
        rawIncluded: false,
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
        ...(record.turnId ? { turnId: record.turnId } : {}),
      }));
    if (records.length === 0) return [];
    const content = Buffer.from(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          generatedAtMs: input.nowMs,
          rawAssetsIncluded: false,
          assets: records,
        },
        null,
        2,
      )}\n`,
      'utf-8',
    );
    return [
      {
        name: 'mavis-assets/asset-manifest.json',
        content,
        bytes: content.byteLength,
        source: this.id,
        privacy: 'masked',
        uploadDefault: 'consent-required',
      },
    ];
  }
}

export interface RegisterLocalAssetInput {
  dataDir: DataDirInput;
  fileName: string;
  mimeType?: string;
  kind?: LocalAssetKind;
  sourceKind?: LocalAssetSourceKind;
  sourcePath?: string;
  sourceUrl?: string;
  sensitiveSource?: true;
  dataUrl?: string;
  remoteAssetTransport?: RemoteAssetTransport;
  sessionId?: string;
  turnId?: string;
  generatedBy?: string;
  nowMs?: () => number;
  maxBytes?: number;
}

export interface RegisteredMessageAttachment {
  type: 'file' | 'image';
  filePath: string;
  fileName: string;
  mimeType: string;
  desktopPath?: string;
  dataUrl?: string;
  assetId?: string;
}

export interface LocalAssetRegistrationReceipt {
  readonly assetId: string;
  readonly filePath: string;
}

export interface ResolveSessionLocalAssetInput {
  readonly dataDir: DataDirInput;
  readonly sessionId: string;
  readonly assetId: string;
}

export interface ResolveSessionLocalAssetSourceInput {
  readonly dataDir: DataDirInput;
  readonly sessionId: string;
  readonly filePath: string;
}

export interface ResolvedSessionLocalAssetSource {
  readonly filePath: string;
  readonly fileName: string;
  readonly assetPath: string;
}

/**
 * Names a registered v2 asset for display and citation: the recorded file name plus the
 * original local source path when its sidecar kept one.
 *
 * This is deliberately not an authorization boundary. The permission gate has already decided
 * whether the caller may read `filePath`; this only turns a path the caller already holds into
 * the name a human recognises — including for an asset another Session registered, which is how
 * a SideChat cites what it inherited from Main. Ownership-checked lookups stay in
 * {@link resolveSessionLocalAsset} and {@link resolveSessionLocalAssetSource}.
 */
export function resolveRegisteredV2AssetSource(input: {
  readonly dataDir: DataDirInput;
  readonly filePath: string;
}): ResolvedSessionLocalAssetSource | undefined {
  const expanded = expandHomePath(input.filePath.trim());
  if (!expanded || !isV2AssetPath(input.dataDir, expanded)) return undefined;
  try {
    const assetPath = realpathSync(expanded);
    const record = readRegisteredAsset(input.dataDir, assetPath);
    if (!record) return undefined;
    return {
      filePath: (record.sourcePath && canonicalExistingPath(record.sourcePath)) || assetPath,
      fileName: record.fileName,
      assetPath,
    };
  } catch {
    return undefined;
  }
}

export interface RegisterSessionLocalAssetInput {
  readonly dataDir: DataDirInput;
  readonly sessionId: string;
  readonly sourcePath: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly kind?: LocalAssetKind;
  readonly generatedBy?: string;
  readonly nowMs?: () => number;
  readonly maxBytes?: number;
}

/** Resolve one immutable v2 asset only when its sidecar owns the exact Session. */
export async function resolveSessionLocalAsset(
  input: ResolveSessionLocalAssetInput,
): Promise<LocalRuntimeAssetRecord | undefined> {
  const assetId = input.assetId.trim();
  const sessionId = input.sessionId.trim();
  if (!assetId || !sessionId) return undefined;
  return listRegisteredV2Assets(input.dataDir).find(
    (record) => record.assetId === assetId && record.sessionId === sessionId,
  );
}

/** Resolve the requested IDs in a single catalog scan, keeping the same Session ownership rule. */
export async function resolveSessionLocalAssets(
  input: Omit<ResolveSessionLocalAssetInput, 'assetId'> & {readonly assetIds:readonly string[]},
):Promise<ReadonlyMap<string,LocalRuntimeAssetRecord>> {
  const sessionId=input.sessionId.trim();
  const wanted=new Set(input.assetIds.map(id=>id.trim()).filter(Boolean));
  const result=new Map<string,LocalRuntimeAssetRecord>();
  if(!sessionId || !wanted.size) return result;
  for(const asset of listRegisteredV2Assets(input.dataDir)) {
    if(asset.sessionId===sessionId && wanted.delete(asset.assetId)) result.set(asset.assetId,asset);
    if(!wanted.size) break;
  }
  return result;
}

/** Resolves either an immutable asset path or its original local source path within one Session. */
export function resolveSessionLocalAssetSource(
  input: ResolveSessionLocalAssetSourceInput,
): ResolvedSessionLocalAssetSource | undefined {
  const sessionId = input.sessionId.trim();
  const candidate = canonicalExistingPath(input.filePath);
  if (!sessionId || !candidate) return undefined;
  const record = listRegisteredV2Assets(input.dataDir).find((asset) => {
    if (asset.sessionId !== sessionId) return false;
    if (canonicalExistingPath(asset.absolutePath) === candidate) return true;
    return asset.sourcePath ? canonicalExistingPath(asset.sourcePath) === candidate : false;
  });
  if (!record) return undefined;
  return {
    filePath:
      (record.sourcePath && canonicalExistingPath(record.sourcePath)) || record.absolutePath,
    fileName: record.fileName,
    assetPath: record.absolutePath,
  };
}

/** Compare the original source and bytes without registering an asset or creating a projection. */
export async function findSessionLocalAsset(input: RegisterSessionLocalAssetInput) {
  return (await inspectSessionLocalAsset(input)).reusable;
}

async function inspectSessionLocalAsset(input: RegisterSessionLocalAssetInput) {
  const sessionId = input.sessionId.trim();
  if (!sessionId) throw new Error('asset_session_required');
  const canonicalSource = await realpath(expandHomePath(input.sourcePath));
  const sourceInfo = await stat(canonicalSource);
  if (!sourceInfo.isFile()) throw new Error('asset_source_not_file');
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_LOCAL_ASSET_BYTES;
  if (sourceInfo.size > maxBytes) throw new Error('asset_too_large');
  const sourceBytes = await readFile(canonicalSource);
  const sha256 = createHash('sha256').update(sourceBytes).digest('hex');
  const reusable = listRegisteredV2Assets(input.dataDir).find(
    (record) =>
      record.sessionId === sessionId &&
      record.sha256 === sha256 &&
      record.bytes === sourceBytes.byteLength &&
      isSameAssetSource(record, canonicalSource),
  );
  return { sessionId, canonicalSource, sourceBytes, maxBytes, reusable };
}

/**
 * Adopt a Session-owned file into the shared v2 asset store. Assets with the
 * same immutable bytes are reused inside one Session; an overwritten source
 * path receives a new assetId because its sha256 changes.
 */
export async function registerSessionLocalAsset(
  input: RegisterSessionLocalAssetInput,
): Promise<LocalRuntimeAssetRecord> {
  const { sessionId, canonicalSource, sourceBytes, maxBytes, reusable } =
    await inspectSessionLocalAsset(input);
  if (reusable) return reusable;

  return materializeLocalAsset(
    {
      dataDir: input.dataDir,
      fileName: input.fileName?.trim() || path.basename(canonicalSource),
      ...sessionAssetMetadata(input),
      sourceKind: 'generated',
      sourcePath: canonicalSource,
      sessionId,
      maxBytes,
    },
    {
      buffer: sourceBytes,
      mimeType: input.mimeType || mimeFromPath(canonicalSource),
    },
  );
}

function sessionAssetMetadata(
  input: RegisterSessionLocalAssetInput,
): Pick<RegisterLocalAssetInput, 'mimeType' | 'kind' | 'generatedBy' | 'nowMs'> {
  return {
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.generatedBy ? { generatedBy: input.generatedBy } : {}),
    ...(input.nowMs ? { nowMs: input.nowMs } : {}),
  };
}

/** 列表只取展示名，不逐个读元数据。转交的附件可能经过多次复制。 */
export function attachmentDisplayName(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/');
  const name = path.posix.basename(normalized);
  if (!/\/v2\/assets\/\d{4}\/\d{2}\/\d{2}\/[^/]+$/u.test(normalized)) return name;
  return name.replace(
    /^(?:\d{2}-\d{2}-\d{2}-\d{3}-asset_\d{8}-\d{6}-\d{3}_[a-f0-9]{12}_[a-f0-9]{8}-)+(?=.)/iu,
    '',
  );
}

export async function registerLocalAsset(
  input: RegisterLocalAssetInput,
): Promise<LocalRuntimeAssetRecord> {
  return materializeLocalAsset(input);
}

async function materializeLocalAsset(
  input: RegisterLocalAssetInput,
  preparedSource?: { readonly buffer: Buffer; readonly mimeType: string },
): Promise<LocalRuntimeAssetRecord> {
  const now = input.nowMs?.() ?? Date.now();
  const stamp = formatV2TimestampParts(now);
  const fileName = sanitizeV2PathSegment(input.fileName, 'attachment');
  const dir = resolveV2AssetDir(input.dataDir, now);
  await mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.attachment.${randomUUID().slice(0, 8)}.tmp`);
  let targetPath: string | undefined;
  try {
    const source = await stageAssetSource(input, tempPath, preparedSource);
    const assetId = `asset_${stamp.compact}_${source.sha256.slice(0, 12)}_${randomUUID().slice(0, 8)}`;
    const targetName = `${stamp.time}-${assetId}-${fileName}`;
    targetPath = path.join(dir, targetName);
    const record = createAssetRecord({ input, source, assetId, fileName, targetPath, now });
    await writeFile(`${targetPath}.asset.json`, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
    await rename(tempPath, targetPath);
    await writeFile(path.join(dir, 'assets.jsonl'), `${JSON.stringify(record)}\n`, {
      encoding: 'utf-8',
      flag: 'a',
    });
    return record;
  } catch (err) {
    await Promise.all([
      safeRm(tempPath),
      ...(targetPath ? [safeRm(targetPath), safeRm(`${targetPath}.asset.json`)] : []),
    ]);
    throw err;
  }
}

export function registerLocalAssetSync(input: RegisterLocalAssetInput): LocalRuntimeAssetRecord {
  const now = input.nowMs?.() ?? Date.now();
  const source = readAssetSourceSync(input);
  const sha256 = createHash('sha256').update(source.buffer).digest('hex');
  const stamp = formatV2TimestampParts(now);
  const fileName = sanitizeV2PathSegment(input.fileName, 'attachment');
  const assetId = `asset_${stamp.compact}_${sha256.slice(0, 12)}_${randomUUID().slice(0, 8)}`;
  const dir = resolveV2AssetDir(input.dataDir, now);
  mkdirSync(dir, { recursive: true });
  const targetName = `${stamp.time}-${assetId}-${fileName}`;
  const targetPath = path.join(dir, targetName);
  const tempPath = path.join(dir, `.${targetName}.${randomUUID().slice(0, 8)}.tmp`);
  const record = createAssetRecord({
    input,
    source: { bytes: source.buffer.byteLength, sha256, mimeType: source.mimeType },
    assetId,
    fileName,
    targetPath,
    now,
  });
  try {
    writeFileSync(tempPath, source.buffer);
    writeFileSync(`${targetPath}.asset.json`, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
    renameSync(tempPath, targetPath);
    writeFileSync(path.join(dir, 'assets.jsonl'), `${JSON.stringify(record)}\n`, {
      encoding: 'utf-8',
      flag: 'a',
    });
  } catch (err) {
    safeRmSync(tempPath);
    safeRmSync(targetPath);
    safeRmSync(`${targetPath}.asset.json`);
    throw err;
  }
  return record;
}

function hasSensitiveSource(
  input: Pick<LocalRuntimeAssetRecord, 'sensitiveSource' | 'fileName' | 'sourcePath'>,
): boolean {
  if (input.sensitiveSource || isSensitivePath(input.fileName)) return true;
  const { sourcePath } = input;
  if (!sourcePath) return false;
  return isSensitivePath(sourcePath) || isSensitivePath(canonicalExistingPath(sourcePath) ?? '');
}

function assetSourceMetadata(
  input: RegisterLocalAssetInput,
): Pick<LocalRuntimeAssetRecord, 'sourceKind' | 'sourcePath' | 'sensitiveSource'> {
  const sensitiveSource = hasSensitiveSource(input);
  return {
    sourceKind: input.sourceKind ?? 'unknown',
    ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
    ...(sensitiveSource || !input.sourcePath ? { sensitiveSource } : {}),
  };
}

function createAssetRecord(context: {
  input: RegisterLocalAssetInput;
  source: { bytes: number; sha256: string; mimeType: string };
  assetId: string;
  fileName: string;
  targetPath: string;
  now: number;
}): LocalRuntimeAssetRecord {
  const { input, source, assetId, fileName, targetPath, now } = context;
  const root = resolveV2DirectoryContract(input.dataDir).root;
  return {
    schemaVersion: 1,
    assetId,
    kind: input.kind ?? inferAssetKind(input.mimeType ?? source.mimeType, fileName),
    ...assetSourceMetadata(input),
    fileName,
    mimeType: input.mimeType || source.mimeType || 'application/octet-stream',
    bytes: source.bytes,
    sha256: source.sha256,
    absolutePath: targetPath,
    relativePath: path.relative(root, targetPath).replaceAll(path.sep, '/'),
    createdAtMs: now,
    privacy: 'raw-user-asset',
    diagnosticUploadDefault: 'never',
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.generatedBy ? { generatedBy: input.generatedBy } : {}),
  };
}

interface RegisterMessageAttachmentsInput {
  dataDir: DataDirInput;
  attachments: RegisteredMessageAttachment[];
  sessionId?: string;
  turnId?: string;
  nowMs?: () => number;
  remoteAssetTransport?: RemoteAssetTransport;
}

export async function registerMessageAttachments(
  input: RegisterMessageAttachmentsInput,
): Promise<RegisteredMessageAttachment[]> {
  const output: RegisteredMessageAttachment[] = [];
  const created: LocalAssetRegistrationReceipt[] = [];
  try {
    for (const attachment of input.attachments) {
      if (
        attachment.assetId &&
        isRegisteredV2AssetPath(input.dataDir, attachment.filePath, attachment.assetId)
      ) {
        output.push(attachment);
        continue;
      }
      output.push(await registerMessageAttachment(input, attachment, created));
    }
  } catch (error) {
    await discardLocalAssetRegistrations({
      dataDir: input.dataDir,
      sessionId: input.sessionId,
      receipts: created,
    });
    throw error;
  }
  return output;
}

function attachmentSource(attachment: RegisteredMessageAttachment) {
  const sourcePath = attachment.filePath || undefined;
  const inlineDataUrl = attachment.dataUrl?.startsWith('data:') ? attachment.dataUrl : undefined;
  const sourceDataUrl = attachment.dataUrl && !inlineDataUrl ? attachment.dataUrl : undefined;
  const remoteSourceUrl = !sourcePath && !inlineDataUrl ? sourceDataUrl : undefined;
  const desktopPath = attachment.desktopPath ?? (!inlineDataUrl ? sourcePath : undefined);
  return { sourcePath, inlineDataUrl, sourceDataUrl, remoteSourceUrl, desktopPath };
}

async function registerMessageAttachment(
  input: RegisterMessageAttachmentsInput,
  attachment: RegisteredMessageAttachment,
  created: LocalAssetRegistrationReceipt[],
): Promise<RegisteredMessageAttachment> {
  const source = attachmentSource(attachment);
  const { sourcePath, inlineDataUrl, remoteSourceUrl, desktopPath, sourceDataUrl } = source;
  if (!sourcePath && !inlineDataUrl && !remoteSourceUrl) return attachment;
  const record = await registerLocalAsset({
    dataDir: input.dataDir,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    kind: attachment.type === 'image' ? 'image' : undefined,
    sourceKind: inlineDataUrl ? 'user-paste' : 'user-upload',
    sourcePath,
    ...(remoteSourceUrl ? { sourceUrl: remoteSourceUrl } : {}),
    dataUrl: inlineDataUrl,
    ...attachmentRegistrationOptions(input, attachment, source),
    sessionId: input.sessionId,
    turnId: input.turnId,
    nowMs: input.nowMs,
  });
  created.push({ assetId: record.assetId, filePath: record.absolutePath });
  return {
    type: attachment.type,
    filePath: record.absolutePath,
    fileName: record.fileName,
    mimeType: record.mimeType,
    ...(desktopPath ? { desktopPath } : {}),
    assetId: record.assetId,
    ...(sourceDataUrl ? { dataUrl: sourceDataUrl } : {}),
  };
}

function attachmentRegistrationOptions(
  input: RegisterMessageAttachmentsInput,
  attachment: RegisteredMessageAttachment,
  source: ReturnType<typeof attachmentSource>,
): Pick<RegisterLocalAssetInput, 'maxBytes' | 'remoteAssetTransport' | 'sensitiveSource'> {
  return {
    ...(source.desktopPath &&
    source.desktopPath !== source.sourcePath &&
    isSensitivePath(source.desktopPath)
      ? { sensitiveSource: true }
      : {}),
    ...(source.sourcePath &&
    !source.inlineDataUrl &&
    !source.remoteSourceUrl &&
    isPptxFileName(attachment.fileName)
      ? { maxBytes: PPTX_PREVIEW_LIMITS_V1.maxInputBytes }
      : {}),
    ...(input.remoteAssetTransport ? { remoteAssetTransport: input.remoteAssetTransport } : {}),
  };
}

/**
 * The largest one file asset registration will accept for this name. Callers that pre-check a
 * size before handing a file over must ask here rather than keep their own copy: a second
 * constant drifts, and then the pre-check and the registration disagree — either letting a
 * dispatch through that rolls back on arrival, or refusing a file the store would have taken.
 */
export function maxLocalAssetBytes(fileName: string): number {
  return isPptxFileName(fileName)
    ? PPTX_PREVIEW_LIMITS_V1.maxInputBytes
    : DEFAULT_MAX_LOCAL_ASSET_BYTES;
}

function isPptxFileName(fileName: string): boolean {
  return path.extname(fileName).toLowerCase() === '.pptx';
}

async function stageAssetSource(
  input: RegisterLocalAssetInput,
  tempPath: string,
  preparedSource?: { readonly buffer: Buffer; readonly mimeType: string },
): Promise<{ bytes: number; mimeType: string; sha256: string }> {
  const sourcePath = input.sourcePath;
  if (!preparedSource && sourcePath && !input.dataUrl && !input.sourceUrl) {
    return stageLocalPathAssetSource(input, sourcePath, tempPath);
  }
  const source = preparedSource ?? (await readAssetSource(input));
  await writeFile(tempPath, source.buffer, { flag: 'wx', mode: 0o600 });
  return {
    bytes: source.buffer.byteLength,
    mimeType: source.mimeType,
    sha256: createHash('sha256').update(source.buffer).digest('hex'),
  };
}

async function stageLocalPathAssetSource(
  input: RegisterLocalAssetInput,
  sourcePath: string,
  tempPath: string,
): Promise<{ bytes: number; mimeType: string; sha256: string }> {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_LOCAL_ASSET_BYTES;
  const sourceHandle = await open(sourcePath, 'r');
  let targetHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await sourceHandle.stat();
    if (!before.isFile()) throw new Error('asset_source_not_file');
    if (before.size > maxBytes) throw new Error('asset_too_large');
    targetHandle = await open(tempPath, 'wx', 0o600);

    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(LOCAL_ASSET_STREAM_BUFFER_BYTES);
    let sourceOffset = 0;
    while (sourceOffset < before.size) {
      const requested = Math.min(buffer.byteLength, before.size - sourceOffset);
      const { bytesRead } = await sourceHandle.read(buffer, 0, requested, sourceOffset);
      if (bytesRead <= 0) throw new Error('asset_source_unreadable');
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      await writeAssetChunk(targetHandle, chunk, sourceOffset);
      sourceOffset += bytesRead;
    }

    assertAssetSourceUnchanged(before, await sourceHandle.stat());
    return {
      bytes: sourceOffset,
      mimeType: input.mimeType ?? mimeFromPath(sourcePath),
      sha256: hash.digest('hex'),
    };
  } finally {
    await closeAssetHandle(targetHandle);
    await closeAssetHandle(sourceHandle);
  }
}

function assertAssetSourceUnchanged(before: Stats, after: Stats): void {
  if (
    after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs ||
    after.ino !== before.ino ||
    after.dev !== before.dev
  ) {
    throw new Error('asset_source_changed');
  }
}

async function writeAssetChunk(
  handle: Awaited<ReturnType<typeof open>>,
  chunk: Buffer,
  sourceOffset: number,
): Promise<void> {
  let chunkOffset = 0;
  while (chunkOffset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(
      chunk,
      chunkOffset,
      chunk.byteLength - chunkOffset,
      sourceOffset + chunkOffset,
    );
    if (bytesWritten <= 0) throw new Error('asset_target_unwritable');
    chunkOffset += bytesWritten;
  }
}

async function closeAssetHandle(
  handle: Awaited<ReturnType<typeof open>> | undefined,
): Promise<void> {
  try {
    await handle?.close();
  } catch {
    // Closing a staged source must not replace its materialization result.
  }
}

/** Removes only request-scoped assets that never reached durable admission. */
export async function discardLocalAssetRegistrations(input: {
  readonly dataDir: DataDirInput;
  readonly sessionId?: string;
  readonly receipts: readonly LocalAssetRegistrationReceipt[];
}): Promise<void> {
  await Promise.all(
    input.receipts.map(async ({ assetId, filePath }) => {
      try {
        if (!isRegisteredV2AssetPath(input.dataDir, filePath, assetId)) return;
        const [record] = readAssetSidecar(`${filePath}.asset.json`);
        if (!record || record.sessionId !== input.sessionId) return;
        await Promise.all([
          rm(filePath, { force: true }),
          rm(`${filePath}.asset.json`, { force: true }),
        ]);
      } catch {
        // Cleanup is best effort and must not replace the original admission failure.
      }
    }),
  );
}

function inferAssetKind(mimeType: string | undefined, fileName: string): LocalAssetKind {
  const mime = (mimeType ?? '').toLowerCase();
  const ext = path.extname(fileName).toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf') return 'document';
  if (
    [
      '.pdf',
      '.doc',
      '.docx',
      '.ppt',
      '.pptx',
      '.xls',
      '.xlsx',
      '.csv',
      '.numbers',
      '.pages',
      '.key',
    ].includes(ext)
  ) {
    return 'document';
  }
  if (['.zip', '.tar', '.gz', '.tgz', '.rar', '.7z'].includes(ext)) return 'archive';
  if (mime.startsWith('text/')) return 'file';
  if (mime) return 'binary';
  return 'file';
}

function isV2AssetPath(dataDir: DataDirInput, filePath: string): boolean {
  if (!filePath) return false;
  try {
    const assetsRoot = realpathSync(resolveV2DirectoryContract(dataDir).assets);
    const assetPath = realpathSync(filePath);
    return isPathInside(assetsRoot, assetPath);
  } catch {
    return false;
  }
}

function readRegisteredAsset(
  dataDir: DataDirInput,
  filePath: string,
  assetId?: string,
): LocalRuntimeAssetRecord | undefined {
  if (!isV2AssetPath(dataDir, filePath)) return undefined;
  const sidecarPath = `${filePath}.asset.json`;
  try {
    const sidecarInfo = lstatSync(sidecarPath);
    if (!sidecarInfo.isFile()) return undefined;
    const [record] = readAssetSidecar(sidecarPath);
    if (!record || (assetId !== undefined && record.assetId !== assetId)) return undefined;
    const root = resolveV2DirectoryContract(dataDir).root;
    const recordedPath = path.join(root, record.relativePath);
    const fileInfo = statSync(filePath);
    if (!fileInfo.isFile() || fileInfo.size !== record.bytes) return undefined;
    return realpathSync(recordedPath) === realpathSync(filePath) ? record : undefined;
  } catch {
    return undefined;
  }
}

function isRegisteredV2AssetPath(dataDir: DataDirInput, filePath: string, assetId: string) {
  return !!readRegisteredAsset(dataDir, filePath, assetId);
}

interface AttachmentOrigin {
  sessionId: string;
  sourcePath: string;
}

function canShareRecord(record: LocalRuntimeAssetRecord, expected?: AttachmentOrigin): boolean {
  if (
    expected &&
    (record.sessionId !== expected.sessionId || record.sourcePath !== expected.sourcePath)
  )
    return false;
  if (hasSensitiveSource(record)) return false;
  // 旧资料库的下载附件只有去掉前导点的文件名，无法区分 .env 和 env。
  if (!record.sourcePath && record.sensitiveSource === undefined)
    return !isSensitivePath(`.${record.fileName}`);
  return true;
}

/** 仅核对来源。旧附件可能只有 sourcePath，跨会话派发还会产生多层副本。 */
export function canShareAssetSource(
  dataDir: DataDirInput,
  filePath: string,
  expected?: AttachmentOrigin,
): boolean {
  const root = resolveV2DirectoryContract(dataDir).assets;
  const assets = canonicalExistingPath(root) ?? root;
  const seen = new Set<string>();
  let current: string | undefined = filePath;
  while (current) {
    const actual = canonicalExistingPath(current) ?? current;
    if (!isPathInside(assets, actual)) return !expected || seen.size > 0;
    // 资产目录中的副本只接受可验证的注册记录，不把丢失元数据的副本当普通文件。
    if (seen.has(actual)) return false;
    seen.add(actual);
    const record = readRegisteredAsset(dataDir, actual);
    if (!record || !canShareRecord(record, seen.size === 1 ? expected : undefined)) return false;
    current = record.sourcePath;
  }
  return true;
}

function listRegisteredV2Assets(dataDir: DataDirInput): LocalRuntimeAssetRecord[] {
  const contract = resolveV2DirectoryContract(dataDir);
  return listAssetSidecars(contract.assets).flatMap((sidecarPath) => {
    const [record] = readAssetSidecar(sidecarPath);
    if (!record) return [];
    const filePath = path.join(contract.root, record.relativePath);
    if (!isRegisteredV2AssetPath(dataDir, filePath, record.assetId)) return [];
    try {
      return [{ ...record, absolutePath: realpathSync(filePath) }];
    } catch {
      return [];
    }
  });
}

/** Lists the asset files registered by the given Sessions, for read grants. */
export interface SessionAssetPathIndex {
  /**
   * Lexical paths (`<dataDir>/v2/assets/...`) of valid assets whose sidecar
   * names one of `sessionIds`. Never realpaths: the permission layer
   * canonicalizes each grant itself and rejects one reached through a symlink.
   */
  listSessionAssetPaths(sessionIds: readonly string[]): Promise<readonly string[]>;
}

interface AssetDirectoryEntry {
  readonly sessionId: string;
  readonly filePath: string;
}

interface AssetDirectorySnapshot {
  readonly mtimeMs: number;
  readonly entries: readonly AssetDirectoryEntry[];
}

const SESSION_ASSET_INDEX_REFRESH_MS = 1_000;

/**
 * Per-Session view of the shared v2 asset store, cheap enough for every
 * permission check. The store is one dated tree shared by all Sessions, and
 * each asset's sidecar names the Session that registered it.
 *
 * All file-system work is asynchronous, so even the cold first scan of a large
 * store never blocks the runtime's event loop; concurrent callers share one
 * in-flight scan. A directory is re-read only when its mtime changes (adding
 * or removing an asset changes it), and the tree is re-walked at most once per
 * refresh interval.
 */
export function createSessionAssetPathIndex(
  dataDir: DataDirInput,
  options: { readonly nowMs?: () => number; readonly refreshIntervalMs?: number } = {},
): SessionAssetPathIndex {
  const nowMs = options.nowMs ?? Date.now;
  const refreshIntervalMs = options.refreshIntervalMs ?? SESSION_ASSET_INDEX_REFRESH_MS;
  let directories = new Map<string, AssetDirectorySnapshot>();
  let refreshedAtMs: number | undefined;
  let inFlight: Promise<void> | undefined;

  const scan = async (): Promise<void> => {
    const contract = resolveV2DirectoryContract(dataDir);
    const assetsRoot = await undefinedOnFsError(realpath(contract.assets));
    const next = new Map<string, AssetDirectorySnapshot>();
    if (assetsRoot) {
      for (const { directory, mtimeMs } of await listAssetDirectories(contract.assets)) {
        const previous = directories.get(directory);
        next.set(
          directory,
          previous?.mtimeMs === mtimeMs
            ? previous
            : {
                mtimeMs,
                entries: await readAssetDirectoryEntries(contract.root, assetsRoot, directory),
              },
        );
      }
    }
    directories = next;
  };

  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight;
    const now = nowMs();
    if (refreshedAtMs !== undefined && now - refreshedAtMs < refreshIntervalMs) {
      return Promise.resolve();
    }
    refreshedAtMs = now;
    inFlight = (async () => {
      try {
        await scan();
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };

  return {
    async listSessionAssetPaths(sessionIds) {
      const wanted = new Set(sessionIds.map((id) => id.trim()).filter(Boolean));
      if (wanted.size === 0) return [];
      await refresh();
      const paths: string[] = [];
      for (const { entries } of directories.values()) {
        for (const entry of entries) {
          if (wanted.has(entry.sessionId)) paths.push(entry.filePath);
        }
      }
      return paths;
    },
  };
}

/** Resolves to `undefined` when the file-system call rejects. */
async function undefinedOnFsError<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch {
    return undefined;
  }
}

/** Real (non-symlink) directories under the asset root, with their mtimes. */
async function listAssetDirectories(
  root: string,
): Promise<{ directory: string; mtimeMs: number }[]> {
  const found: { directory: string; mtimeMs: number }[] = [];
  const visit = async (directory: string): Promise<void> => {
    const info = await undefinedOnFsError(lstat(directory));
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
    found.push({ directory, mtimeMs: info.mtimeMs });
    const names = (await undefinedOnFsError(readdir(directory))) ?? [];
    for (const name of names) {
      // Asset files and sidecars carry an extension; dated directories do not.
      if (!name.includes('.')) await visit(path.join(directory, name));
    }
  };
  await visit(root);
  return found;
}

/**
 * Valid Session-owned assets in one directory. Each sidecar is read once; the
 * asset must sit next to it, be a regular file of the recorded size, and
 * resolve inside the canonical asset root.
 */
async function readAssetDirectoryEntries(
  v2Root: string,
  assetsRoot: string,
  directory: string,
): Promise<AssetDirectoryEntry[]> {
  const names = (await undefinedOnFsError(readdir(directory))) ?? [];
  const entries: AssetDirectoryEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.asset.json')) continue;
    const entry = await readAssetDirectoryEntry(v2Root, assetsRoot, path.join(directory, name));
    if (entry) entries.push(entry);
  }
  return entries;
}

async function readAssetDirectoryEntry(
  v2Root: string,
  assetsRoot: string,
  sidecarPath: string,
): Promise<AssetDirectoryEntry | undefined> {
  try {
    const sidecarInfo = await lstat(sidecarPath);
    if (sidecarInfo.isSymbolicLink() || !sidecarInfo.isFile()) return undefined;
    const parsed = JSON.parse(await readFile(sidecarPath, 'utf-8')) as unknown;
    if (!isLocalRuntimeAssetRecord(parsed) || !parsed.sessionId) return undefined;
    const filePath = path.join(v2Root, parsed.relativePath);
    if (`${filePath}.asset.json` !== sidecarPath) return undefined;
    const fileInfo = await stat(filePath);
    if (!fileInfo.isFile() || fileInfo.size !== parsed.bytes) return undefined;
    if (!isPathInside(assetsRoot, await realpath(filePath))) return undefined;
    return { sessionId: parsed.sessionId, filePath };
  } catch {
    return undefined;
  }
}

function isSameAssetSource(record: LocalRuntimeAssetRecord, canonicalSource: string): boolean {
  if (record.absolutePath === canonicalSource) return true;
  if (!record.sourcePath) return false;
  try {
    return realpathSync(record.sourcePath) === canonicalSource;
  } catch {
    return false;
  }
}

function expandHomePath(sourcePath: string): string {
  return sourcePath.startsWith('~/') ? path.resolve(homedir(), sourcePath.slice(2)) : sourcePath;
}

function canonicalExistingPath(sourcePath: string): string | undefined {
  try {
    return realpathSync(expandHomePath(sourcePath));
  } catch {
    return undefined;
  }
}

async function readAssetSource(input: RegisterLocalAssetInput): Promise<{
  buffer: Buffer;
  mimeType: string;
}> {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_LOCAL_ASSET_BYTES;
  if (input.dataUrl) {
    const decoded = decodeDataUrl(input.dataUrl, maxBytes);
    if (decoded === 'too_large') throw new Error('asset_too_large');
    if (!decoded) throw new Error('invalid_asset_data_url');
    return decoded;
  }
  if (input.sourceUrl) {
    return readRemoteAssetSource({
      url: input.sourceUrl,
      maxBytes,
      ...(input.remoteAssetTransport ? { transport: input.remoteAssetTransport } : {}),
    });
  }
  throw new Error('asset_source_required');
}

function readAssetSourceSync(input: RegisterLocalAssetInput): {
  buffer: Buffer;
  mimeType: string;
} {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_LOCAL_ASSET_BYTES;
  if (input.dataUrl) {
    const decoded = decodeDataUrl(input.dataUrl, maxBytes);
    if (decoded === 'too_large') throw new Error('asset_too_large');
    if (!decoded) throw new Error('invalid_asset_data_url');
    return decoded;
  }
  if (input.sourceUrl) throw new Error('asset_remote_source_requires_async_registration');
  if (!input.sourcePath) throw new Error('asset_source_required');
  const info = statSync(input.sourcePath);
  if (!info.isFile()) throw new Error('asset_source_not_file');
  if (info.size > maxBytes) throw new Error('asset_too_large');
  return {
    buffer: readFileSync(input.sourcePath),
    mimeType: input.mimeType ?? mimeFromPath(input.sourcePath),
  };
}

function decodeDataUrl(
  dataUrl: string,
  maxBytes: number,
): { mimeType: string; buffer: Buffer } | 'too_large' | null {
  if (!dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const meta = dataUrl.slice('data:'.length, comma);
  const body = dataUrl.slice(comma + 1);
  const [rawMime = '', ...rawParams] = meta.split(';');
  const mimeType = (rawMime || 'application/octet-stream').toLowerCase();
  const isBase64 = rawParams.some((param) => param.toLowerCase() === 'base64');
  const estimatedBytes = isBase64 ? Math.floor(body.replace(/=+$/, '').length * 0.75) : body.length;
  if (estimatedBytes > maxBytes) return 'too_large';
  try {
    const buffer = isBase64 ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body));
    if (buffer.byteLength > maxBytes) return 'too_large';
    return {
      mimeType,
      buffer,
    };
  } catch {
    return null;
  }
}

const ASSET_MIME_BY_EXTENSION = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.pdf', 'application/pdf'],
  ['.json', 'application/json'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
  ['.txt', 'text/plain'],
]);

function mimeFromPath(filePath: string): string {
  return (
    ASSET_MIME_BY_EXTENSION.get(path.extname(filePath).toLowerCase()) ?? 'application/octet-stream'
  );
}

async function safeRm(filePath: string): Promise<void> {
  try {
    await rm(filePath, { force: true });
  } catch {
    // Best effort cleanup after a failed asset materialization.
  }
}

function safeRmSync(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best effort cleanup after a failed asset materialization.
  }
}

function listAssetSidecars(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const filePath = path.join(dir, name);
      let info;
      try {
        info = lstatSync(filePath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        visit(filePath);
        continue;
      }
      if (info.isFile() && name.endsWith('.asset.json')) files.push(filePath);
    }
  };
  visit(root);
  return files;
}

function readAssetSidecar(filePath: string): LocalRuntimeAssetRecord[] {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    return isLocalRuntimeAssetRecord(parsed) ? [parsed] : [];
  } catch {
    return [];
  }
}

function isLocalRuntimeAssetRecord(value: unknown): value is LocalRuntimeAssetRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<LocalRuntimeAssetRecord>;
  return (
    record.schemaVersion === 1 &&
    [record.assetId, record.fileName, record.mimeType, record.sha256, record.relativePath].every(
      (field) => typeof field === 'string',
    ) &&
    typeof record.bytes === 'number' &&
    typeof record.createdAtMs === 'number'
  );
}

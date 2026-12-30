import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  decodeSessionDeliverableCanvasReference,
  getCanvasAssetRelativePath,
} from '@mavis/shared/asset-markup';
import { CANVAS_HTML_FILE_LIMIT, exceedsCanvasHtmlFileLimit } from '@mavis/shared/canvas-agent';
import { supportsCanvasImageAnnotation, isHtmlFilePath } from '@mavis/shared/media-asset-meta';

import { and, eq } from 'drizzle-orm';

import type { AppDb } from '../../infra/db/client.js';
import {
  canvasAssetReferences,
  canvasDocuments,
  canvasOperations,
} from '../../infra/db/schema/canvas.js';
import {
  applyCanvasLayerMutation,
  cloneCanvasElement,
  cloneCanvasLayer,
  removeCanvasItem,
  requireFileNode,
  requireUnusedCanvasId,
  updateCanvasLayout,
  validateCanvasHierarchy,
  validateCanvasLayerMutation,
  validateCanvasLayout,
  type CanvasDraft,
} from './canvas-elements.js';
import {
  CanvasServiceError,
  type CanvasAssetResolution,
  type CanvasApplyResultV1,
  type CanvasDocumentV1,
  type CanvasElementV1,
  type CanvasFileTargetV1,
  type CanvasFileNodeV1,
  type CanvasImageAnnotationV1,
  type CanvasLayoutV1,
  type CanvasMutationV1,
  type CanvasOperationV1,
  type PreparedCanvasFileV1,
  type ProcessedCanvasImageV1,
  type CanvasImageToolProducer,
  type CanvasImageToolResult,
  type CanvasService,
  type CanvasServiceOptions,
} from './contracts.js';
import {
  canvasImageBackgroundOutputName,
  canvasImageEnhanceOutputName,
  canvasImageEnhanceResultMimeType,
  requireSupportedCanvasImage,
  type CanvasImageToolKind,
} from './image-tools.js';

interface ResolvedCanvasContext {
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly canvasId: string;
}

interface StoredCanvasDocumentRow {
  readonly documentJson: string;
}

interface StoredCanvasOperationRow {
  readonly fingerprint: string;
  readonly appliedChangeSeq: number;
}

type NonFileCanvasMutation = Exclude<CanvasMutationV1, { readonly kind: 'add_file' }>;

interface PreparedAddFileMutation {
  readonly kind: 'add_file';
  readonly nodeId: string;
  readonly relativePath: string;
  readonly layout: CanvasLayoutV1;
  readonly asset?: CanvasAssetResolution;
}

type PreparedCanvasMutation = NonFileCanvasMutation | PreparedAddFileMutation;

/** Asset projections a read checks at once; a document can hold hundreds of them. */
const PROJECTION_BATCH = 16;

interface PreparedCanvasOperation extends Omit<CanvasOperationV1, 'mutations'> {
  readonly mutations: readonly PreparedCanvasMutation[];
}

export class LocalCanvasService implements CanvasService {
  private readonly nowMs: () => number;
  private readonly sessionQueues = new Map<string, Promise<void>>();

  constructor(private readonly options: CanvasServiceOptions) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  async read(input: { readonly sessionId: string }): Promise<CanvasDocumentV1> {
    const context = await this.resolveContext(input.sessionId);
    await ignoreFailure(this.sessionQueues.get(context.sessionId));
    const document = readDocument(this.options.db, context) ?? emptyDocument(context, this.nowMs());
    syncAssetReferencesIfNeeded(this.options.db, document);
    await ensureAssetProjections(context, document, this.options.assets);
    return document;
  }

  async prepareFiles(input: {
    readonly sessionId: string;
    readonly targets: readonly CanvasFileTargetV1[];
  }): Promise<readonly PreparedCanvasFileV1[]> {
    if (input.targets.length === 0 || input.targets.length > 100) {
      throw new CanvasServiceError('INVALID_OPERATION', 'Canvas file target count is invalid');
    }
    const context = await this.resolveContext(input.sessionId);
    return this.enqueue(context.sessionId, async () => {
      const prepared: PreparedCanvasFileV1[] = [];
      const existing = input.targets.some((t) => 'existingOnly' in t && t.existingOnly)
        ? (readDocument(this.options.db, context)?.nodes ?? [])
        : [];
      for (const target of input.targets) {
        if ('existingOnly' in target && target.existingOnly) {
          requireCanvasFileTargetId(target.id);
          if (!existing.length) continue;
          const assetId = await this.options.assets.findExisting?.({
            sessionId: context.sessionId,
            path: target.sourcePath,
            kind: target.kind,
          });
          const node = assetId && existing.find((n) => n.file.assetId === assetId);
          if (node) prepared.push({ id: target.id, ...node.file });
          continue;
        }
        prepared.push(await prepareCanvasFile(context, target, this.options.assets));
      }
      return prepared;
    });
  }

  async apply(input: {
    readonly sessionId: string;
    readonly operation: CanvasOperationV1;
  }): Promise<CanvasApplyResultV1> {
    validateOperation(input.operation);
    const context = await this.resolveContext(input.sessionId);
    return this.enqueue(context.sessionId, async () => {
      const fingerprint = operationFingerprint(input.operation);
      try {
        const duplicate = applyResultFromReceipt(
          this.options.db,
          context,
          input.operation.operationId,
          fingerprint,
        );
        if (duplicate) return duplicate;
      } catch (error) {
        if (error instanceof CanvasServiceError) throw error;
        throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas operation could not be read', {
          cause: errorMessage(error),
        });
      }
      const operation = await validateFileReferences(context, input.operation, this.options.assets);
      return this.applySerialized(context, operation, fingerprint);
    });
  }

  async removeImageBackground(input: CanvasImageToolCall): Promise<ProcessedCanvasImageV1> {
    return this.runImageTool(input, {
      tool: 'removeBackground',
      generatedBy: 'canvas-remove-background',
      saveFailedMessage: 'Background removal result could not be saved',
      output: ({ node }) => ({
        fileName: canvasImageBackgroundOutputName(node),
        mimeType: 'image/png',
      }),
    });
  }

  async enhanceImage(input: CanvasImageToolCall): Promise<ProcessedCanvasImageV1> {
    return this.runImageTool(input, {
      tool: 'enhance',
      generatedBy: 'canvas-enhance-image',
      saveFailedMessage: 'Enhanced image could not be saved',
      output: ({ node, mimeType: sourceMimeType }, result) => {
        const mimeType = canvasImageEnhanceResultMimeType(result.mimeType, sourceMimeType);
        return { fileName: canvasImageEnhanceOutputName(node, mimeType), mimeType };
      },
    });
  }

  /**
   * Shared flow of the Canvas cloud image tools: resolve the node's file under the Session
   * queue, run the slow cloud call outside it (asset bytes are immutable, so a concurrent
   * remove_node cannot corrupt it), then register the result as a new Session asset back
   * under the queue. The original node and file stay untouched.
   */
  private async runImageTool(
    input: CanvasImageToolCall,
    spec: CanvasImageToolSpec,
  ): Promise<ProcessedCanvasImageV1> {
    const context = await this.resolveContext(input.sessionId);
    const source = await this.enqueue(context.sessionId, () =>
      resolveImageSource(context, this.options, input.nodeId, spec.tool),
    );
    const workDir = await mkdtemp(join(tmpdir(), 'mavis-canvas-image-'));
    try {
      const outputPath = join(workDir, 'result');
      const result = await this.options.imageTools[spec.tool]({
        sourcePath: source.path,
        fileName: source.fileName,
        mimeType: source.mimeType,
        outputPath,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const output = spec.output(source, result);
      const file = await this.enqueue(context.sessionId, async () => {
        let asset: CanvasAssetResolution;
        try {
          asset = await this.options.assets.importGenerated({
            sessionId: context.sessionId,
            path: outputPath,
            fileName: output.fileName,
            mimeType: output.mimeType,
            generatedBy: spec.generatedBy,
          });
        } catch (error) {
          throw new CanvasServiceError('PERSISTENCE_FAILED', spec.saveFailedMessage, {
            cause: errorMessage(error),
          });
        }
        return materializePreparedCanvasFile(
          context.workspaceDir,
          asset.assetId,
          asset.assetId,
          asset,
        );
      });
      return {
        file,
        ...(result.width !== undefined ? { width: result.width } : {}),
        ...(result.height !== undefined ? { height: result.height } : {}),
      };
    } finally {
      try {
        await rm(workDir, { recursive: true, force: true });
      } catch {
        // Temp cleanup is best-effort; the OS reclaims tmpdir on its own.
      }
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.enqueue(sessionId, () => {
      try {
        this.options.db.transaction(
          (transaction) => {
            const db = transaction as AppDb;
            db.delete(canvasAssetReferences)
              .where(eq(canvasAssetReferences.sessionId, sessionId))
              .run();
            db.delete(canvasOperations).where(eq(canvasOperations.sessionId, sessionId)).run();
            db.delete(canvasDocuments).where(eq(canvasDocuments.sessionId, sessionId)).run();
          },
          { behavior: 'immediate' },
        );
      } catch (error) {
        throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas could not be deleted', {
          cause: errorMessage(error),
        });
      }
    });
  }

  private async resolveContext(sessionId: string): Promise<ResolvedCanvasContext> {
    const session = await this.options.sessions.get(sessionId);
    if (!session) throw new CanvasServiceError('SESSION_NOT_FOUND', 'Session not found');
    const configuredWorkspace = session.workspaceDir.trim();
    if (!configuredWorkspace) {
      throw new CanvasServiceError('WORKSPACE_UNAVAILABLE', 'Session workspace is unavailable');
    }
    let workspaceDir: string;
    try {
      workspaceDir = await realpath(resolve(configuredWorkspace));
    } catch (error) {
      throw new CanvasServiceError('WORKSPACE_UNAVAILABLE', 'Session workspace is unavailable', {
        cause: errorMessage(error),
      });
    }
    return {
      sessionId,
      workspaceDir,
      canvasId: `canvas_${createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`,
    };
  }

  private async applySerialized(
    context: ResolvedCanvasContext,
    operation: PreparedCanvasOperation,
    fingerprint = operationFingerprint(operation),
  ): Promise<CanvasApplyResultV1> {
    try {
      const transactionResult = this.options.db.transaction(
        (transaction) => {
          const db = transaction as AppDb;
          const duplicate = applyResultFromReceipt(db, context, operation.operationId, fingerprint);
          if (duplicate) return duplicate;

          const current = readDocument(db, context) ?? emptyDocument(context, this.nowMs());
          const document = applyMutations(current, operation, this.nowMs());
          const applyResult: CanvasApplyResultV1 = {
            operationId: operation.operationId,
            document,
          };
          writeDocument(db, document);
          if (operationChangesAssetReferences(operation)) writeAssetReferences(db, document);
          db.insert(canvasOperations)
            .values({
              sessionId: context.sessionId,
              operationId: operation.operationId,
              fingerprint,
              appliedChangeSeq: document.changeSeq,
              createdAtMs: document.updatedAtMs,
            })
            .run();
          return applyResult;
        },
        { behavior: 'immediate' },
      );
      return transactionResult;
    } catch (error) {
      if (error instanceof CanvasServiceError) throw error;
      throw new CanvasServiceError('PERSISTENCE_FAILED', 'Canvas operation could not be saved', {
        cause: errorMessage(error),
      });
    }
  }

  private async enqueue<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
    const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const current = runAfter(previous, operation);
    const completion = ignoreFailure(current);
    this.sessionQueues.set(sessionId, completion);
    try {
      return await current;
    } finally {
      if (this.sessionQueues.get(sessionId) === completion) this.sessionQueues.delete(sessionId);
    }
  }
}

interface CanvasImageToolCall {
  readonly sessionId: string;
  readonly nodeId: string;
  readonly signal?: AbortSignal;
}

interface CanvasImageSource {
  readonly node: CanvasFileNodeV1;
  readonly path: string;
  readonly fileName: string;
  readonly mimeType: string;
}

interface CanvasImageToolSpec {
  readonly tool: CanvasImageToolKind;
  readonly generatedBy: CanvasImageToolProducer;
  readonly saveFailedMessage: string;
  /** Names the registered result; may depend on the format the cloud tool reports. */
  readonly output: (
    source: CanvasImageSource,
    result: CanvasImageToolResult,
  ) => { readonly fileName: string; readonly mimeType: string };
}

async function resolveImageSource(
  context: ResolvedCanvasContext,
  { db, assets }: Pick<CanvasServiceOptions, 'db' | 'assets'>,
  nodeId: string,
  tool: CanvasImageToolKind,
): Promise<CanvasImageSource> {
  const node = readDocument(db, context)?.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) throw new CanvasServiceError('NODE_NOT_FOUND', 'Canvas node not found');
  let path: string;
  if (node.file.assetId) {
    const asset = await assets.resolve({
      sessionId: context.sessionId,
      assetId: node.file.assetId,
    });
    if (!asset) throw invalidFileReference(node.file.assetId);
    path = await resolveCanonicalFile(asset.absolutePath, node.file.assetId);
  } else {
    const reference = node.file.relativePath;
    path = await resolveCanonicalFile(resolve(context.workspaceDir, reference), reference);
    if (!workspaceRelativePath(context.workspaceDir, path)) throw invalidFileReference(reference);
  }
  const mimeType = requireSupportedCanvasImage(tool, node, (await stat(path)).size);
  return {
    node,
    path,
    fileName: node.file.fileName ?? basename(node.file.relativePath),
    mimeType,
  };
}

async function prepareCanvasFile(
  context: ResolvedCanvasContext,
  target: CanvasFileTargetV1,
  assets: CanvasServiceOptions['assets'],
): Promise<PreparedCanvasFileV1> {
  requireCanvasFileTargetId(target.id);
  if (target.kind === 'workspace') {
    return prepareWorkspaceCanvasFile(context.workspaceDir, target);
  }

  const asset = await resolveCanvasFileAsset(context.sessionId, target, assets);
  const sourceIdentity = getCanvasFileTargetIdentity(target);
  if (!asset) throw invalidFileReference(sourceIdentity);
  return materializePreparedCanvasFile(context.workspaceDir, target.id, sourceIdentity, asset);
}

function requireCanvasFileTargetId(value: string): void {
  if (!value.trim()) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas file target id is required');
  }
}

async function prepareWorkspaceCanvasFile(
  workspaceDir: string,
  target: Extract<CanvasFileTargetV1, { readonly kind: 'workspace' }>,
): Promise<PreparedCanvasFileV1> {
  const prepared = await validateWorkspaceFileReference(workspaceDir, {
    kind: 'add_file',
    nodeId: target.id,
    relativePath: target.relativePath,
    layout: { x: 0, y: 0, width: 1, height: 1, zIndex: 0 },
  });
  return { id: target.id, relativePath: prepared.relativePath };
}

async function resolveCanvasFileAsset(
  sessionId: string,
  target: Exclude<CanvasFileTargetV1, { readonly kind: 'workspace' }>,
  assets: CanvasServiceOptions['assets'],
): Promise<CanvasAssetResolution | undefined> {
  switch (target.kind) {
    case 'asset':
      return assets.resolve({ sessionId, assetId: target.assetId });
    case 'session_deliverable':
      return assets.importDeliverable({ sessionId, path: target.sourcePath });
    case 'external_file':
      return assets.importExternal({ sessionId, path: target.sourcePath });
  }
}

function getCanvasFileTargetIdentity(
  target: Exclude<CanvasFileTargetV1, { readonly kind: 'workspace' }>,
): string {
  return target.kind === 'asset' ? target.assetId : target.sourcePath;
}

async function materializePreparedCanvasFile(
  workspaceDir: string,
  id: string,
  sourceIdentity: string,
  asset: CanvasAssetResolution,
): Promise<PreparedCanvasFileV1> {
  try {
    const relativePath = await materializeCanvasAsset(workspaceDir, asset, sourceIdentity);
    return {
      id,
      relativePath,
      assetId: asset.assetId,
      fileName: asset.fileName,
      mimeType: asset.mimeType,
      sizeBytes: asset.bytes,
      sha256: asset.sha256,
    };
  } catch (error) {
    if (error instanceof CanvasServiceError) throw error;
    throw invalidFileReference(sourceIdentity);
  }
}

function operationChangesAssetReferences(operation: PreparedCanvasOperation): boolean {
  return operation.mutations.some(
    (mutation) => mutation.kind === 'add_file' || mutation.kind === 'remove_node',
  );
}

async function validateFileReferences(
  context: ResolvedCanvasContext,
  operation: CanvasOperationV1,
  assets: CanvasServiceOptions['assets'],
): Promise<PreparedCanvasOperation> {
  const assetIds = new Set(
    operation.mutations.flatMap((mutation) =>
      mutation.kind === 'add_file' && 'assetId' in mutation && mutation.assetId
        ? [mutation.assetId]
        : [],
    ),
  );
  const resolved =
    assetIds.size > 0
      ? await assets.resolveMany({ sessionId: context.sessionId, assetIds: [...assetIds] })
      : new Map<string, CanvasAssetResolution>();
  const mutations = await Promise.all(
    operation.mutations.map((mutation) =>
      validateFileReference(context, mutation, assets, resolved),
    ),
  );
  return { ...operation, mutations };
}

async function validateFileReference(
  context: ResolvedCanvasContext,
  mutation: CanvasMutationV1,
  assets: CanvasServiceOptions['assets'],
  resolved: ReadonlyMap<string, CanvasAssetResolution>,
): Promise<PreparedCanvasMutation> {
  if (mutation.kind !== 'add_file') return mutation;
  if ('assetId' in mutation && mutation.assetId) {
    const asset = resolved.get(mutation.assetId);
    if (!asset) throw invalidFileReference(mutation.assetId);
    return prepareAssetMutation(context, mutation, asset, mutation.assetId);
  }
  const requestPath = mutation.relativePath;
  if (requestPath === undefined) throw invalidFileReference(requestPath);
  const deliverablePath = decodeSessionDeliverableCanvasReference(requestPath);
  if (deliverablePath) {
    const asset = await assets.importDeliverable({
      sessionId: context.sessionId,
      path: deliverablePath,
    });
    if (!asset) throw invalidFileReference(requestPath);
    return prepareAssetMutation(context, mutation, asset, requestPath);
  }
  return validateWorkspaceFileReference(context.workspaceDir, mutation);
}

async function prepareAssetMutation(
  context: ResolvedCanvasContext,
  mutation: Extract<CanvasMutationV1, { readonly kind: 'add_file' }>,
  asset: CanvasAssetResolution,
  reference: string,
): Promise<PreparedAddFileMutation> {
  return {
    kind: 'add_file',
    nodeId: mutation.nodeId,
    layout: mutation.layout,
    relativePath: await materializeCanvasAsset(context.workspaceDir, asset, reference),
    asset,
  };
}

async function validateWorkspaceFileReference(
  workspaceDir: string,
  mutation: Extract<CanvasMutationV1, { readonly kind: 'add_file' }>,
): Promise<PreparedAddFileMutation> {
  const requestPath = mutation.relativePath;
  if (requestPath === undefined || isAbsolute(requestPath)) throw invalidFileReference(requestPath);
  if (requestPath.trim().length === 0) throw invalidFileReference(requestPath);
  const canonicalFile = await resolveCanonicalFile(resolve(workspaceDir, requestPath), requestPath);
  const relativePath = workspaceRelativePath(workspaceDir, canonicalFile);
  if (!relativePath) throw invalidFileReference(requestPath);
  return { kind: 'add_file', nodeId: mutation.nodeId, layout: mutation.layout, relativePath };
}

async function materializeCanvasAsset(
  workspaceDir: string,
  asset: CanvasAssetResolution,
  reference: string,
): Promise<string> {
  const canonicalSource = await resolveCanonicalFile(asset.absolutePath, reference);
  const relativePath = getCanvasAssetRelativePath(asset.assetId, asset.fileName);
  try {
    return await materializeAssetProjection(workspaceDir, canonicalSource, {
      relativePath,
      expectedBytes: asset.bytes,
      reference,
    });
  } catch (error) {
    if (error instanceof CanvasServiceError) throw error;
    throw invalidFileReference(reference);
  }
}

async function resolveCanonicalFile(path: string, reference: string): Promise<string> {
  try {
    const canonicalFile = await realpath(path);
    if (!(await stat(canonicalFile)).isFile()) throw invalidFileReference(reference);
    return canonicalFile;
  } catch (error) {
    if (error instanceof CanvasServiceError) throw error;
    throw invalidFileReference(reference);
  }
}

async function materializeAssetProjection(
  workspaceDir: string,
  canonicalSource: string,
  options: {
    readonly relativePath: string;
    readonly expectedBytes: number;
    readonly reference: string;
  },
): Promise<string> {
  const { expectedBytes, reference, relativePath } = options;
  const targetPath = resolve(workspaceDir, relativePath);
  const targetDirectory = dirname(targetPath);
  await mkdir(targetDirectory, { recursive: true });
  const canonicalTargetDirectory = await realpath(targetDirectory);
  if (!isWithinWorkspace(workspaceDir, canonicalTargetDirectory)) {
    throw invalidFileReference(reference);
  }
  const canonicalTargetPath = resolve(canonicalTargetDirectory, basename(targetPath));
  const existingRelativePath = await existingAssetProjection(
    workspaceDir,
    canonicalTargetPath,
    expectedBytes,
  );
  if (existingRelativePath) return existingRelativePath;
  const tempPath = resolve(canonicalTargetDirectory, `.${randomUUID()}.canvas-import`);
  try {
    await replaceProjectedFile(canonicalSource, tempPath, canonicalTargetPath);
  } finally {
    await removeFileIfPresent(tempPath);
  }
  const materializedRelativePath = workspaceRelativePath(
    workspaceDir,
    await realpath(canonicalTargetPath),
  );
  if (!materializedRelativePath) throw invalidFileReference(reference);
  return materializedRelativePath;
}

async function existingAssetProjection(
  workspaceDir: string,
  targetPath: string,
  expectedBytes: number,
): Promise<string | undefined> {
  try {
    const info = await lstat(targetPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== expectedBytes) return undefined;
    return workspaceRelativePath(workspaceDir, await realpath(targetPath));
  } catch {
    return undefined;
  }
}

async function replaceProjectedFile(
  sourcePath: string,
  tempPath: string,
  targetPath: string,
): Promise<void> {
  // COPYFILE_FICLONE keeps the workspace projection on copy-on-write storage
  // where supported, without sharing a mutable inode with the immutable asset.
  await copyFile(sourcePath, tempPath, constants.COPYFILE_FICLONE);
  try {
    await rename(tempPath, targetPath);
  } catch {
    await rm(targetPath, { force: true });
    await rename(tempPath, targetPath);
  }
}

async function ensureAssetProjections(
  context: ResolvedCanvasContext,
  document: CanvasDocumentV1,
  assets: CanvasServiceOptions['assets'],
): Promise<void> {
  const assetIds = [
    ...new Set(document.nodes.flatMap((node) => (node.file.assetId ? [node.file.assetId] : []))),
  ];
  if (assetIds.length === 0) return;
  const resolved = await assets.resolveMany({ sessionId: context.sessionId, assetIds });
  const projections = assetIds.map((assetId) => {
    const asset = resolved.get(assetId);
    if (!asset) throw invalidFileReference(assetId);
    return { assetId, asset };
  });
  for (let start = 0; start < projections.length; start += PROJECTION_BATCH) {
    await Promise.all(
      projections
        .slice(start, start + PROJECTION_BATCH)
        .map(({ assetId, asset }) => materializeCanvasAsset(context.workspaceDir, asset, assetId)),
    );
  }
}

async function removeFileIfPresent(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // Best-effort cleanup for a temporary import path.
  }
}

function workspaceRelativePath(workspaceDir: string, candidate: string): string | undefined {
  const relativePath = relative(workspaceDir, candidate);
  if (!relativePath) return undefined;
  if (isAbsolute(relativePath)) return undefined;
  if (relativePath === '..') return undefined;
  if (relativePath.startsWith(`..${sep}`)) return undefined;
  return relativePath.split(sep).join('/');
}

function isWithinWorkspace(workspaceDir: string, candidate: string): boolean {
  const relativePath = relative(workspaceDir, candidate);
  if (isAbsolute(relativePath)) return false;
  if (relativePath === '..') return false;
  return !relativePath.startsWith(`..${sep}`);
}

function applyMutations(
  current: CanvasDocumentV1,
  { mutations, htmlFileLimit }: PreparedCanvasOperation,
  updatedAtMs: number,
): CanvasDocumentV1 {
  const draft: CanvasDraft = {
    nodes: current.nodes.map(cloneNode),
    elements: current.elements.map(cloneCanvasElement),
  };
  for (const mutation of mutations) applyMutation(draft, mutation);
  if (
    htmlFileLimit !== undefined &&
    mutations.some(
      (mutation) => mutation.kind === 'add_file' && isHtmlFilePath(mutation.relativePath),
    ) &&
    exceedsCanvasHtmlFileLimit(
      current.nodes.map((node) => node.file),
      draft.nodes.map((node) => node.file),
      htmlFileLimit,
    )
  ) {
    throw new CanvasServiceError(
      'CANVAS_HTML_FILE_LIMIT',
      `This canvas supports up to ${htmlFileLimit} HTML files.`,
    );
  }
  // Replacing an asset removes and re-adds the same node in one operation. Array order
  // breaks zIndex ties, so keep existing nodes in place and append only genuinely new ids.
  if (
    mutations.some((mutation) => mutation.kind === 'remove_node') &&
    mutations.some((mutation) => mutation.kind === 'add_file')
  ) {
    const order = new Map(current.nodes.map(({ id }, index) => [id, index]));
    draft.nodes.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
  }
  // Membership is checked once on the final state: UI history diffs remove, update and
  // add related layers in that order inside one operation.
  validateCanvasHierarchy(draft);
  return {
    ...current,
    changeSeq: current.changeSeq + 1,
    nodes: draft.nodes,
    elements: draft.elements,
    updatedAtMs,
  };
}

function applyMutation(draft: CanvasDraft, mutation: PreparedCanvasMutation): void {
  switch (mutation.kind) {
    case 'add_file':
      requireUnusedCanvasId(draft, mutation.nodeId);
      draft.nodes.push(addedFileNode(mutation));
      return;
    case 'update_layout':
      updateCanvasLayout(draft, mutation.nodeId, mutation.layout);
      return;
    case 'remove_node':
      removeCanvasItem(draft, mutation.nodeId);
      return;
    case 'add_annotation':
    case 'update_annotation':
    case 'remove_annotation': {
      const node = requireFileNode(draft, mutation.nodeId, mutation.kind);
      draft.nodes[node.index] = annotatedNode(node.item, mutation);
      return;
    }
    default:
      applyCanvasLayerMutation(draft, mutation);
  }
}

function addedFileNode(mutation: PreparedAddFileMutation): CanvasFileNodeV1 {
  return {
    id: mutation.nodeId,
    type: 'file_ref',
    file: mutation.asset
      ? {
          relativePath: mutation.relativePath,
          assetId: mutation.asset.assetId,
          fileName: mutation.asset.fileName,
          mimeType: mutation.asset.mimeType,
          sizeBytes: mutation.asset.bytes,
          sha256: mutation.asset.sha256,
        }
      : { relativePath: mutation.relativePath },
    layout: { ...mutation.layout },
    annotations: [],
  };
}

function annotatedNode(
  node: CanvasFileNodeV1,
  mutation: Extract<
    PreparedCanvasMutation,
    { readonly kind: 'add_annotation' | 'update_annotation' | 'remove_annotation' }
  >,
): CanvasFileNodeV1 {
  switch (mutation.kind) {
    case 'add_annotation':
      return appendAnnotation(node, mutation.annotation);
    case 'update_annotation':
      return updateAnnotation(node, mutation.annotation);
    case 'remove_annotation':
      return removeAnnotation(node, mutation.annotationId);
  }
}

function removeAnnotation(node: CanvasFileNodeV1, annotationId: string): CanvasFileNodeV1 {
  if (!node.annotations.some((annotation) => annotation.id === annotationId)) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation does not exist');
  }
  return {
    ...node,
    annotations: node.annotations.filter((annotation) => annotation.id !== annotationId),
  };
}

function appendAnnotation(
  node: CanvasFileNodeV1,
  annotation: CanvasImageAnnotationV1,
): CanvasFileNodeV1 {
  if (!supportsCanvasImageAnnotation(node.file.fileName ?? node.file.relativePath)) {
    throw new CanvasServiceError(
      'INVALID_OPERATION',
      'Canvas annotations are supported only for JPEG or PNG image nodes',
    );
  }
  const identityExists = node.annotations.some(
    (candidate) => candidate.id === annotation.id || candidate.number === annotation.number,
  );
  if (identityExists) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation identity is invalid');
  }
  return {
    ...node,
    annotations: [...node.annotations, cloneAnnotation(annotation)],
  };
}

function updateAnnotation(
  node: CanvasFileNodeV1,
  annotation: CanvasImageAnnotationV1,
): CanvasFileNodeV1 {
  const annotationIndex = node.annotations.findIndex((candidate) => candidate.id === annotation.id);
  if (annotationIndex < 0) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation does not exist');
  }
  const numberConflict = node.annotations.some(
    (candidate, index) => index !== annotationIndex && candidate.number === annotation.number,
  );
  if (numberConflict) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation identity is invalid');
  }
  const annotations = node.annotations.map((candidate, index) =>
    index === annotationIndex ? cloneAnnotation(annotation) : candidate,
  );
  return { ...node, annotations };
}

function validateOperation(operation: CanvasOperationV1): void {
  if (
    operation.schemaVersion !== 1 ||
    (operation.htmlFileLimit !== undefined &&
      (!Number.isSafeInteger(operation.htmlFileLimit) ||
        operation.htmlFileLimit < CANVAS_HTML_FILE_LIMIT)) ||
    operation.operationId.trim().length === 0 ||
    operation.mutations.length === 0
  ) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas operation is invalid');
  }
  for (const mutation of operation.mutations) {
    validateMutation(mutation);
  }
}

function validateMutation(mutation: CanvasMutationV1): void {
  if (mutation.nodeId.trim().length === 0) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas mutation node identity is invalid');
  }
  switch (mutation.kind) {
    case 'add_file':
      validateAddFileIdentity(mutation);
      validateCanvasLayout(mutation.layout, false);
      return;
    case 'update_layout':
      // The target decides on apply whether an empty size is valid (lines, pens, groups).
      validateCanvasLayout(mutation.layout, true);
      return;
    case 'add_annotation':
    case 'update_annotation':
      validateAnnotation(mutation.annotation);
      return;
    case 'remove_annotation':
      if (mutation.annotationId.trim().length === 0) {
        throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation identity is invalid');
      }
      return;
    case 'remove_node':
      return;
    default:
      validateCanvasLayerMutation(mutation);
  }
}

function validateAddFileIdentity(
  mutation: Extract<CanvasMutationV1, { readonly kind: 'add_file' }>,
): void {
  const hasRelativePath =
    'relativePath' in mutation &&
    typeof mutation.relativePath === 'string' &&
    mutation.relativePath.trim().length > 0;
  const hasAssetId =
    'assetId' in mutation &&
    typeof mutation.assetId === 'string' &&
    mutation.assetId.trim().length > 0;
  if (hasRelativePath === hasAssetId) {
    throw new CanvasServiceError(
      'INVALID_OPERATION',
      'Canvas add_file requires exactly one file identity',
    );
  }
}

function validateAnnotation(annotation: CanvasImageAnnotationV1): void {
  if (!isValidAnnotationMetadata(annotation) || !isValidNormalizedRect(annotation.normalizedRect)) {
    throw new CanvasServiceError('INVALID_OPERATION', 'Canvas annotation is invalid');
  }
}

function isValidAnnotationMetadata(annotation: CanvasImageAnnotationV1): boolean {
  return (
    annotation.id.trim().length > 0 &&
    Number.isSafeInteger(annotation.number) &&
    annotation.number > 0 &&
    (annotation.action === 'comment' || annotation.action === 'erase') &&
    annotation.comment.trim().length > 0 &&
    Number.isSafeInteger(annotation.createdAtMs) &&
    annotation.createdAtMs >= 0
  );
}

function isValidNormalizedRect(rect: CanvasImageAnnotationV1['normalizedRect']): boolean {
  return (
    [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x + rect.width <= 1 &&
    rect.y + rect.height <= 1
  );
}

function readDocument(db: AppDb, context: ResolvedCanvasContext): CanvasDocumentV1 | undefined {
  const row = db
    .select({ documentJson: canvasDocuments.documentJson })
    .from(canvasDocuments)
    .where(eq(canvasDocuments.sessionId, context.sessionId))
    .get() as StoredCanvasDocumentRow | undefined;
  return row ? parseDocument(row.documentJson, context) : undefined;
}

function readOperation(
  db: AppDb,
  sessionId: string,
  operationId: string,
): StoredCanvasOperationRow | undefined {
  return db
    .select({
      fingerprint: canvasOperations.fingerprint,
      appliedChangeSeq: canvasOperations.appliedChangeSeq,
    })
    .from(canvasOperations)
    .where(
      and(eq(canvasOperations.sessionId, sessionId), eq(canvasOperations.operationId, operationId)),
    )
    .get() as StoredCanvasOperationRow | undefined;
}

function applyResultFromReceipt(
  db: AppDb,
  context: ResolvedCanvasContext,
  operationId: string,
  fingerprint: string,
): CanvasApplyResultV1 | undefined {
  const receipt = readOperation(db, context.sessionId, operationId);
  if (!receipt) return undefined;
  if (receipt.fingerprint !== fingerprint) {
    throw new CanvasServiceError(
      'OPERATION_ID_REUSED',
      'operationId was already used for a different operation',
    );
  }
  const document = readDocument(db, context);
  if (
    !document ||
    !Number.isSafeInteger(receipt.appliedChangeSeq) ||
    receipt.appliedChangeSeq <= 0 ||
    document.changeSeq < receipt.appliedChangeSeq
  ) {
    throw new CanvasServiceError(
      'PERSISTENCE_FAILED',
      'Canvas operation receipt is inconsistent with the current document',
      {
        operationId,
        appliedChangeSeq: receipt.appliedChangeSeq,
        currentChangeSeq: document?.changeSeq,
      },
    );
  }
  return { operationId, document };
}

function writeDocument(db: AppDb, document: CanvasDocumentV1): void {
  db.insert(canvasDocuments)
    .values({
      sessionId: document.sessionId,
      canvasId: document.canvasId,
      documentJson: JSON.stringify(document),
      changeSeq: document.changeSeq,
      updatedAtMs: document.updatedAtMs,
    })
    .onConflictDoUpdate({
      target: canvasDocuments.sessionId,
      set: {
        documentJson: JSON.stringify(document),
        changeSeq: document.changeSeq,
        updatedAtMs: document.updatedAtMs,
      },
    })
    .run();
}

function syncAssetReferencesIfNeeded(db: AppDb, document: CanvasDocumentV1): void {
  const expected = document.nodes.flatMap((node) =>
    node.file.assetId ? [{ nodeId: node.id, assetId: node.file.assetId }] : [],
  );
  const current = db
    .select({ nodeId: canvasAssetReferences.nodeId, assetId: canvasAssetReferences.assetId })
    .from(canvasAssetReferences)
    .where(eq(canvasAssetReferences.sessionId, document.sessionId))
    .all();
  if (
    current.length === expected.length &&
    current.every((row) =>
      expected.some(
        (candidate) => candidate.nodeId === row.nodeId && candidate.assetId === row.assetId,
      ),
    )
  ) {
    return;
  }
  db.transaction((transaction) => writeAssetReferences(transaction as AppDb, document), {
    behavior: 'immediate',
  });
}

function writeAssetReferences(db: AppDb, document: CanvasDocumentV1): void {
  db.delete(canvasAssetReferences)
    .where(eq(canvasAssetReferences.sessionId, document.sessionId))
    .run();
  const references = document.nodes.flatMap((node) =>
    node.file.assetId
      ? [
          {
            sessionId: document.sessionId,
            nodeId: node.id,
            assetId: node.file.assetId,
            createdAtMs: document.updatedAtMs,
          },
        ]
      : [],
  );
  if (references.length > 0) db.insert(canvasAssetReferences).values(references).run();
}

function emptyDocument(context: ResolvedCanvasContext, updatedAtMs: number): CanvasDocumentV1 {
  return {
    schemaVersion: 1,
    canvasId: context.canvasId,
    sessionId: context.sessionId,
    changeSeq: 0,
    nodes: [],
    elements: [],
    updatedAtMs,
  };
}

/** Documents written before editable elements existed have no element list. */
type StoredCanvasDocumentV1 = Omit<CanvasDocumentV1, 'elements'> & {
  readonly elements?: readonly CanvasElementV1[];
};

function parseDocument(raw: string, context: ResolvedCanvasContext): CanvasDocumentV1 {
  const document = JSON.parse(raw) as StoredCanvasDocumentV1;
  if (!isStoredDocument(document, context)) {
    throw new Error('Stored Canvas document is invalid');
  }
  return {
    ...document,
    nodes: document.nodes.map((node) => ({
      ...node,
      annotations: Array.isArray(node.annotations) ? node.annotations.map(cloneAnnotation) : [],
    })),
    elements: (document.elements ?? []).map(cloneCanvasElement),
  };
}

function isStoredDocument(
  document: StoredCanvasDocumentV1,
  context: ResolvedCanvasContext,
): boolean {
  return (
    document.schemaVersion === 1 &&
    document.canvasId === context.canvasId &&
    document.sessionId === context.sessionId &&
    Number.isSafeInteger(document.changeSeq) &&
    Array.isArray(document.nodes) &&
    (document.elements === undefined || Array.isArray(document.elements))
  );
}

function operationFingerprint(operation: CanvasOperationV1): string {
  // Keep the pre-limit receipt format across SSH upgrades. The admission policy is not an edit.
  const { schemaVersion, operationId, mutations } = operation;
  return createHash('sha256')
    .update(JSON.stringify({ schemaVersion, operationId, mutations }))
    .digest('hex');
}

function cloneNode(node: CanvasFileNodeV1): CanvasFileNodeV1 {
  return {
    ...node,
    file: { ...node.file },
    layout: { ...node.layout },
    annotations: node.annotations.map(cloneAnnotation),
    ...(node.layer ? { layer: cloneCanvasLayer(node.layer) } : {}),
  };
}

function cloneAnnotation(annotation: CanvasImageAnnotationV1): CanvasImageAnnotationV1 {
  return {
    ...annotation,
    normalizedRect: { ...annotation.normalizedRect },
  };
}

function invalidFileReference(relativePath: string | undefined): CanvasServiceError {
  return new CanvasServiceError(
    'INVALID_FILE_REFERENCE',
    'File reference is outside the workspace or unavailable',
    {
      relativePath: relativePath ?? '',
    },
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runAfter<T>(
  previous: Promise<unknown>,
  operation: () => Promise<T> | T,
): Promise<T> {
  await ignoreFailure(previous);
  return operation();
}

async function ignoreFailure(promise: Promise<unknown> | undefined): Promise<void> {
  try {
    await promise;
  } catch {
    // One failed operation must not poison later operations in the same Session Canvas.
  }
}

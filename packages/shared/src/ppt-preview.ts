/** Generator-neutral, complete-PPTX publication contract. */
export const PPT_PREVIEW_SCHEMA = 'minimax.ppt-preview' as const;
export const PPT_PREVIEW_LIMITS = Object.freeze({
  maxSourceBytes: 64 * 1024 * 1024,
  maxPages: 200,
  maxVersions: 100,
  maxQueuedVersions: 8,
});
export type PptGenerationState = 'generating' | 'validating' | 'completed' | 'failed' | 'cancelled';
export type PptPreparationState =
  | 'accepted'
  | 'importing'
  | 'preparing'
  | 'ready'
  | 'error'
  | 'superseded';
export interface PptPreviewPage {
  pageId: string;
  sourceSlide: number;
  title?: string;
  contentState: 'draft' | 'ready';
}
export interface PptPreviewSnapshot {
  snapshotId: string;
  versionId: string;
  generationId: string;
  acceptedRevision: number;
  contentHash: string;
  sizeBytes: number;
  pages: PptPreviewPage[];
  renderState: PptPreparationState;
  createdAtMs: number;
  error?: { code: string; message: string };
  sourcePath: string;
}
export interface PptPreviewGeneration {
  generationId: string;
  previousGenerationId?: string;
  owner: 'explicit' | 'observed';
  state: PptGenerationState;
  acceptedRevision: number;
  phase?: string;
  message?: string;
  expectedPages?: number;
  snapshots: PptPreviewSnapshot[];
  finalSnapshotId?: string;
  sourcePaths?: string[];
  origin?: PptPreviewOrigin;
  finalFile?: { path: string; contentHash: string };
}
/** Supplied by the executing host, never accepted from model request fields. */
export interface PptPreviewOrigin {
  turnId: string;
  assistantMessageId?: string;
  toolCallId?: string;
}
export interface PptPreviewArtifact {
  artifactId: string;
  sessionId: string;
  artifactKey: string;
  title: string;
  aspectRatio: number;
  generation: PptPreviewGeneration;
  generations: PptPreviewGeneration[];
  createdAtMs: number;
  updatedAtMs: number;
  eventCursor: number;
}
export type PptPreviewAction =
  | 'capabilities'
  | 'start'
  | 'publish'
  | 'progress'
  | 'status'
  | 'complete'
  | 'cancel'
  | 'list'
  | 'events';
export interface PptPreviewRequest {
  schema: string;
  action: PptPreviewAction;
  requestId?: string;
  artifactKey?: string;
  title?: string;
  aspectRatio?: number;
  expectedPages?: number;
  artifactId?: string;
  generationId?: string;
  previousGenerationId?: string;
  fromSnapshotId?: string;
  adoptArtifactId?: string;
  expectedGenerationId?: string;
  expectedRevision?: number;
  baseRevision?: number;
  pptx?: string;
  pages?: PptPreviewPage[];
  phase?: string;
  message?: string;
  snapshotId?: string;
  queryRequestId?: string;
  eventCursor?: number;
}
export class PptPreviewError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'PptPreviewError';
  }
}
const actions = new Set<PptPreviewAction>([
  'capabilities',
  'start',
  'publish',
  'progress',
  'status',
  'complete',
  'cancel',
  'list',
  'events',
]);
const keys = new Set([
  'schema',
  'action',
  'requestId',
  'artifactKey',
  'title',
  'aspectRatio',
  'expectedPages',
  'artifactId',
  'generationId',
  'previousGenerationId',
  'fromSnapshotId',
  'adoptArtifactId',
  'expectedGenerationId',
  'expectedRevision',
  'baseRevision',
  'pptx',
  'pages',
  'phase',
  'message',
  'snapshotId',
  'queryRequestId',
  'eventCursor',
]);
function fail(field: string, message: string): never {
  throw new PptPreviewError('INVALID_REQUEST', message, field);
}
export function decodePptPreviewRequest(value: unknown): PptPreviewRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('request', 'Expected an object');
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!keys.has(key)) fail(key, 'Unknown request field');
  if (!actions.has(v.action as PptPreviewAction)) fail('action', 'Unknown preview action');
  if (v.schema !== `${PPT_PREVIEW_SCHEMA}.${v.action}.v1`)
    throw new PptPreviewError('PROTOCOL_MISMATCH', 'Unsupported PPT preview schema', 'schema');
  for (const key of [
    'requestId',
    'artifactKey',
    'title',
    'artifactId',
    'generationId',
    'previousGenerationId',
    'fromSnapshotId',
    'adoptArtifactId',
    'expectedGenerationId',
    'pptx',
    'phase',
    'message',
    'snapshotId',
    'queryRequestId',
  ]) {
    if (
      v[key] !== undefined &&
      (typeof v[key] !== 'string' || !(v[key] as string).trim() || (v[key] as string).length > 4096)
    )
      fail(key, 'Expected a nonempty bounded string');
  }
  for (const key of ['expectedPages', 'expectedRevision', 'baseRevision', 'eventCursor']) {
    if (v[key] !== undefined && (!Number.isSafeInteger(v[key]) || Number(v[key]) < 0))
      fail(key, 'Expected a nonnegative integer');
  }
  if (
    v.aspectRatio !== undefined &&
    (typeof v.aspectRatio !== 'number' ||
      !Number.isFinite(v.aspectRatio) ||
      v.aspectRatio < 0.25 ||
      v.aspectRatio > 4)
  )
    fail('aspectRatio', 'Invalid aspect ratio');
  if (Number(v.expectedPages ?? 0) > PPT_PREVIEW_LIMITS.maxPages)
    throw new PptPreviewError('LIMIT_EXCEEDED', 'Too many pages', 'expectedPages');
  if (
    ['start', 'publish', 'progress', 'complete', 'cancel'].includes(String(v.action)) &&
    !v.requestId
  )
    fail('requestId', 'Write requests require requestId');
  if (
    ['publish', 'progress', 'complete', 'cancel'].includes(String(v.action)) &&
    (!v.artifactId || !v.generationId)
  )
    fail('artifactId', 'artifactId and generationId are required');
  if (v.action === 'start') {
    const modes = [
      Boolean(v.artifactKey),
      Boolean(v.artifactId),
      Boolean(v.adoptArtifactId),
    ].filter(Boolean).length;
    if (modes !== 1) fail('artifactKey', 'Choose initial creation, revision or adoption');
    if (v.artifactId && !v.previousGenerationId)
      fail('previousGenerationId', 'Revision requires previousGenerationId');
    if (v.adoptArtifactId && (!v.expectedGenerationId || v.expectedRevision === undefined))
      fail('expectedRevision', 'Adoption requires expected generation and revision');
  }
  if (v.action === 'publish') {
    if (!v.pptx || v.baseRevision === undefined)
      fail('pptx', 'publish requires pptx and baseRevision');
    if (!Array.isArray(v.pages) || !v.pages.length || v.pages.length > PPT_PREVIEW_LIMITS.maxPages)
      fail('pages', 'Expected a bounded complete page manifest');
    const ids = new Set<string>();
    const slides = new Set<number>();
    for (const [i, p] of v.pages.entries()) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) fail(`pages.${i}`, 'Invalid page');
      for (const k of Object.keys(p))
        if (!['pageId', 'sourceSlide', 'title', 'contentState'].includes(k))
          fail(`pages.${i}.${k}`, 'Unknown page field');
      if (
        typeof p.pageId !== 'string' ||
        !p.pageId.trim() ||
        p.pageId.length > 256 ||
        !Number.isSafeInteger(p.sourceSlide) ||
        p.sourceSlide < 1 ||
        !['draft', 'ready'].includes(p.contentState) ||
        (p.title !== undefined && (typeof p.title !== 'string' || p.title.length > 1024))
      )
        fail(`pages.${i}`, 'Invalid page metadata');
      if (ids.has(p.pageId) || slides.has(p.sourceSlide))
        throw new PptPreviewError(
          'PAGE_MAP_INVALID',
          'Duplicate page identity or source slide',
          `pages.${i}`,
        );
      ids.add(p.pageId);
      slides.add(p.sourceSlide);
    }
  }
  if (v.action === 'complete' && (!v.snapshotId || v.expectedRevision === undefined))
    fail('snapshotId', 'complete requires snapshotId and expectedRevision');
  return structuredClone(v) as unknown as PptPreviewRequest;
}

export interface PptPreviewPreparationInput {
  sessionId: string;
  artifactId: string;
  snapshot: PptPreviewSnapshot;
}
export interface PptPreviewRenderRequest {
  requestId: string;
  sourceId: string;
  contentHash: string;
  pages: PptPreviewPage[];
}
export interface PptPreviewQueries {
  /** Process-local only. Never expose message history through the renderer bridge. */
  hasUserFileReference?(sessionId: string, filePath: string): Promise<boolean>;
  listArtifacts(sessionId: string): Promise<PptPreviewArtifact[]>;
  proposeEdits?(
    input: import('./pptx-editing.js').PptxModelProposalInputV1,
    signal?: AbortSignal,
  ): Promise<string>;
}

export interface PptPreviewRendererAPI extends Omit<PptPreviewQueries, 'hasUserFileReference'> {
  ready(): Promise<void>;
  onPrepare(callback: (input: PptPreviewRenderRequest) => void): () => void;
  onCancel(callback: (requestId: string) => void): () => void;
  reply(result: { requestId: string; slideCount?: number; error?: string }): void;
  openVersion(input: {
    sessionId: string;
    artifactId: string;
    snapshotId: string;
  }): Promise<import('./document-preview.js').PreviewSourceV1>;
}

export interface PptPreviewRenderHost {
  prepare(input: PptPreviewPreparationInput, signal?: AbortSignal): Promise<{ slideCount: number }>;
}

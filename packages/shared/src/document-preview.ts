import type { DesktopRuntimeId } from './desktop-runtime.js';
import type { PptxEditingAPI, PptxEditingHostAPI } from './pptx-editing.js';

/** Versioned contracts shared by document preview hosts and renderers. */

import { PPTX_PREVIEW_LIMITS_V1 } from './pptx-preview-limits.generated.js';
import { normalizePptxErrorTraceV1 } from './pptx-telemetry.js';
import type {
  PptxCoreCreateSessionInputV1,
  PptxCoreSessionCapabilityV1,
  PptxCoreSessionDescriptorV1,
  PptxCorePortFrameV1,
} from './pptx-rendering.js';

export {
  isPptxStoredMediaEntryV1,
  PPTX_PREVIEW_LIMITS_SCHEMA_V1,
  PPTX_PREVIEW_LIMITS_VERSION_V1,
  PPTX_PREVIEW_LIMITS_V1,
} from './pptx-preview-limits.generated.js';

/** Product-owned identity for the renderer that exposes PPTX as selectable DOM. */
export const PPTX_DOM_BACKEND_ID_V1 = 'pptx-dom' as const;
export const PPTX_CORE_BACKEND_ID_V1 = 'pptx-core' as const;
/** Product contract version; it is intentionally independent of vendor package versions. */
export const PPTX_DOM_BACKEND_VERSION_V1 = 'pptx-dom.v1' as const;

/**
 * Canonical origin for every renderer-facing preview capability.  Keeping the
 * origin in the shared contract avoids the store, Electron protocol handler,
 * PDF.js presenter, and validators silently drifting to different hosts.
 */
export const PREVIEW_ARTIFACT_PROTOCOL_NAME_V1 = 'mavis-preview' as const;
export const PREVIEW_ARTIFACT_SCHEME_V1 = `${PREVIEW_ARTIFACT_PROTOCOL_NAME_V1}:` as const;
export const PREVIEW_ARTIFACT_HOST_V1 = 'preview' as const;
export const PREVIEW_ARTIFACT_ORIGIN_V1 =
  `${PREVIEW_ARTIFACT_SCHEME_V1}//${PREVIEW_ARTIFACT_HOST_V1}` as const;
export const PREVIEW_ARTIFACT_RESOURCE_URL_V1 =
  /^mavis-preview:\/\/preview\/artifact\/[a-f0-9]{32}\/(?!\.{1,2}$)[A-Za-z0-9._~-]+$/u;
const PREVIEW_ARTIFACT_ID_V1 = /^[a-f0-9]{32}$/u;
const PREVIEW_ARTIFACT_RESOURCE_ID_V1 = /^[A-Za-z0-9_-]{1,128}$/u;

/** Build the only URL form that may cross the main/renderer preview boundary. */
export function buildPreviewArtifactResourceUrlV1(previewId: string, resourceId: string): string {
  if (!PREVIEW_ARTIFACT_ID_V1.test(previewId)) throw new TypeError('invalid preview id');
  if (!PREVIEW_ARTIFACT_RESOURCE_ID_V1.test(resourceId))
    throw new TypeError('invalid preview resource id');
  return `${PREVIEW_ARTIFACT_ORIGIN_V1}/artifact/${previewId}/${resourceId}`;
}

export function isPreviewArtifactResourceUrlV1(value: unknown): value is string {
  return typeof value === 'string' && PREVIEW_ARTIFACT_RESOURCE_URL_V1.test(value);
}

/** Public operations CDNs shared by Desktop native PPT staging and renderer fallback routing. */
export const PREVIEW_CDN_HOSTS_V1 = Object.freeze([
  'cdn.hailuoai.com',
  'cdn.hailuoai.video',
  'agent-cdn.minimax.io',
  'file.cdn.minimax.io',
  'filecdn.minimax.chat',
] as const);

const PREVIEW_CDN_HOST_SET_V1 = new Set<string>(PREVIEW_CDN_HOSTS_V1);

export function isAllowedPreviewCdnUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      PREVIEW_CDN_HOST_SET_V1.has(url.hostname)
    );
  } catch {
    return false;
  }
}

const SAFE_PREVIEW_DIAGNOSTICS: Readonly<Record<PreviewErrorCodeV1, string>> = {
  invalid_request: 'Invalid document preview request',
  invalid_source_archive: 'The document archive is invalid',
  unsupported_package_feature: 'The document uses an unsupported package feature',
  resource_limit_exceeded: 'The document exceeds the preview resource limit',
  source_not_found: 'The document preview source is unavailable',
  source_outside_workspace: 'The document preview source is outside the workspace',
  source_too_large: 'The document is too large to preview',
  backend_unavailable: 'The document preview backend is unavailable',
  component_unavailable: 'The optional preview component is unavailable',
  component_verification_failed: 'The optional preview component could not be verified',
  cancelled: 'Document preview was cancelled',
  timeout: 'Document preview timed out',
  render_failed: 'The document could not be rendered',
  transform_failed: 'The document could not be transformed',
  artifact_invalid: 'The generated preview artifact is invalid',
  source_mutated: 'The document changed while it was being previewed',
  internal: 'Document preview failed',
};

/**
 * Renderer-facing diagnostics are deliberately boring.  Native process
 * stderr, local paths, URLs, and stack text remain main-process diagnostics;
 * they must never cross the IPC boundary as a user-visible message.
 */
export function safePreviewDiagnosticV1(code: PreviewErrorCodeV1, message: unknown): string {
  // `message` is intentionally ignored. It remains available to the main
  // process logger, while the renderer receives one stable diagnostic per
  // error code and cannot use this boundary as a data-exfiltration sink.
  void message;
  return SAFE_PREVIEW_DIAGNOSTICS[code] ?? SAFE_PREVIEW_DIAGNOSTICS.internal;
}

export type PreviewArtifactKindV1 =
  | 'html-document.v1'
  | 'pdf.v1'
  | 'paged-raster.v1'
  | 'workbook-grid.v1';

export type PreviewBackendIdV1 =
  | 'docx-preview'
  | 'sheetjs-grid'
  | typeof PPTX_DOM_BACKEND_ID_V1
  | typeof PPTX_CORE_BACKEND_ID_V1
  | 'libreoffice-native'
  | 'quicklook-raster'
  | 'quicklook-html';

export type PreviewFallbackTargetIdV1 = PreviewBackendIdV1 | 'system-open';

/**
 * Renderer/adaptor diagnostics are main-process observability only.  Every
 * outward PPTX failure uses this product-owned diagnostic rather than trying
 * to recognize implementation names or versions in arbitrary error text.
 */
export function sanitizePptxRendererMessageV1(message: unknown): string {
  void message;
  return 'PPTX DOM renderer failed';
}

export type PreviewCapabilityV1 =
  | 'region-selection'
  | 'semantic-elements'
  | 'text-selection'
  | 'search'
  | 'high-fidelity-static';

export interface PreviewSourceV1 {
  schema: 'mavis.preview_source.v1';
  sourceId: string;
  /**
   * Product-owned immutable deck revision identity. It is derived in main
   * from a safe source authority and the content digest; it is never a path.
   */
  lineageId?: `lineage.v1.${string}`;
  /** Opaque stable authority scope used only to identify a stale revision. */
  lineageScopeId?: `lineage_scope.v1.${string}`;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAtMs: number;
  contentSha256: `sha256:${string}`;
}

export interface PreviewRequestV1 {
  schema: 'mavis.preview_request.v1';
  requestId: string;
  sourceId: string;
  intent: 'view' | 'high-fidelity';
  requiredCapabilities: PreviewCapabilityV1[];
  preferredArtifactKinds: PreviewArtifactKindV1[];
  policy: {
    allowComponentDownload: boolean;
    timeoutMs: number;
    maxInputBytes: number;
    maxArtifactBytes: number;
  };
}

export interface PreviewSelectionV1 {
  schema: 'mavis.preview_selection.v1';
  pageIndex: number;
  normalizedRect: { x: number; y: number; width: number; height: number };
  text: string;
  semanticRef?: {
    scheme: typeof PPTX_DOM_BACKEND_VERSION_V1 | 'mavis-ppt-map.v1';
    nodeId: string;
    nodeType?: string;
  };
}

export interface PptxSelectionResolutionRequestV1 {
  schema: 'mavis.pptx_selection_resolution_request.v1';
  sourceId: string;
  contentSha256: `sha256:${string}`;
  sourceGeneration: number;
  slide: {
    index: number;
    number: number;
    width: number;
    height: number;
  };
  selection: {
    slideRect: { x: number; y: number; width: number; height: number };
    text: string;
  };
  instruction: string;
}

export type PptxElementMapLookupOutcomeV1 =
  | 'not-applicable'
  | 'missing'
  | 'too-large'
  | 'unsupported-schema'
  | 'invalid'
  | 'slide-missing'
  | 'no-match'
  | 'resolved';

export interface PptxSelectionResolutionV1 {
  schema: 'mavis.pptx_selection_resolution.v1';
  sourceId: string;
  contentSha256: `sha256:${string}`;
  sourceGeneration: number;
  slideIndex: number;
  elementMapLookup: {
    attempted: boolean;
    outcome: PptxElementMapLookupOutcomeV1;
    schema?: string;
    slideFound?: boolean;
  };
  resolvedElement?: {
    source: 'mavis-ppt-map';
    elementId: string;
    confidence: 'high' | 'medium' | 'low';
    score: number;
    matchReasons: string[];
    slideNumber: number;
    slideId?: string;
    slideTitle?: string;
    kind: string;
    role?: string;
    text?: string;
    rectIn?: { x: number; y: number; w: number; h: number };
    normalizedRect?: { x: number; y: number; w: number; h: number };
    pptShapeId?: string | number;
    sourceRef?: { file?: string; method?: string };
    selectionRectIn?: { x: number; y: number; w: number; h: number };
    normalizedSelectionRect?: { x: number; y: number; w: number; h: number };
  };
}

export type PreviewErrorCodeV1 =
  | 'invalid_request'
  | 'invalid_source_archive'
  | 'unsupported_package_feature'
  | 'resource_limit_exceeded'
  | 'source_not_found'
  | 'source_outside_workspace'
  | 'source_too_large'
  | 'backend_unavailable'
  | 'component_unavailable'
  | 'component_verification_failed'
  | 'cancelled'
  | 'timeout'
  | 'render_failed'
  | 'transform_failed'
  | 'artifact_invalid'
  | 'source_mutated'
  | 'internal';

/** Producer-owned snake_case sub-reason; it can never carry a path, message or document text. */
export const PREVIEW_ERROR_DETAIL_V1 = /^[a-z][a-z0-9_]{0,63}$/u;

export interface PreviewErrorV1 {
  schema: 'mavis.preview_error.v1';
  code: PreviewErrorCodeV1;
  message: string;
  retryable: boolean;
  backendId?: PreviewBackendIdV1;
  /** Observability-only refinement of `code`; consumers must not branch product behavior on it. */
  detail?: string;
  /** Observability-only sanitized frames (`PPTX_ERROR_TRACE_FRAME_V1`) of an unexpected exception. */
  trace?: readonly string[];
}

export interface PreviewFallbackTraceEntryV1 {
  backendId: PreviewFallbackTargetIdV1;
  outcome: 'skipped' | 'unavailable' | 'failed' | 'cancelled';
  reasonCode: PreviewErrorCodeV1;
  message: string;
  elapsedMs: number;
}

export interface PreviewResourceV1 {
  resourceId: string;
  name: string;
  mediaType: string;
  url: string;
  sizeBytes: number;
}

export interface PreviewReadSourceValueV1 {
  bytes: Uint8Array;
  removedExternalRelationshipCount: number;
  rejectedEmbeddedResourceCount: number;
  pptxPreflight?: PreviewPptxPreflightMetadataV1;
  /** Present when this read replaced a staged source for a session-bound caller. */
  systemOpenClaim?: Extract<PreviewSystemOpenClaimV1, { kind: 'source' }>;
}

/** Sanitized-source staging metadata; document bytes never cross this boundary. */
export interface PreviewStageSourceValueV1 {
  removedExternalRelationshipCount: number;
  rejectedEmbeddedResourceCount: number;
  pptxPreflight?: PreviewPptxPreflightMetadataV1;
  /** Main-issued current source capability; never synthesized by renderer code. */
  systemOpenClaim?: Extract<PreviewSystemOpenClaimV1, { kind: 'source' }>;
}

export type PreviewPptxPreflightFeatureKindV1 =
  | 'animation'
  | 'speaker-notes'
  | 'ole'
  | 'emf-wmf'
  | 'external-relationship'
  | 'embedded-font'
  | 'formula'
  | 'unknown-graphic-frame';

export interface PreviewPptxPreflightMetadataV1 {
  features: Array<{
    kind: PreviewPptxPreflightFeatureKindV1;
    count: number;
    severity: 'info' | 'fallback';
  }>;
  warnings: string[];
  requiresFidelityFallback: boolean;
  externalRelationshipCount: number;
}

export interface PreviewArtifactManifestV1 {
  schema: 'mavis.preview_artifact.v1';
  previewId: string;
  sourceId: string;
  backendId: PreviewBackendIdV1;
  backendVersion: string;
  kind: PreviewArtifactKindV1;
  pageCount?: number;
  slideCount?: number;
  resources: PreviewResourceV1[];
  selectionSidecar?: PreviewSelectionV1[];
  warnings: string[];
  fallbackTrace: PreviewFallbackTraceEntryV1[];
  createdAtMs: number;
}

/**
 * A preview may finish without an in-process artifact when the only safe
 * option is to hand the source to the operating system.  Keeping this as a
 * discriminated outcome prevents terminal `system-open` from being confused
 * with an artifact manifest (and therefore from creating fake resource URLs).
 */
export type PreviewOutcomeV1 =
  | { kind: 'artifact'; artifact: PreviewArtifactManifestV1 }
  | {
      kind: 'external-open';
      sourceId: string;
      backendId: 'system-open';
      fallbackTrace: PreviewFallbackTraceEntryV1[];
    };

export interface PreviewBackendStatusV1 {
  backendId: PreviewBackendIdV1;
  availability: 'available' | 'installable' | 'unavailable';
  version?: string;
  reason?: string;
  platform: string;
  arch: string;
}

export interface PreviewProgressEventV1 {
  schema: 'mavis.preview_progress.v1';
  requestId: string;
  stage: 'queued' | 'preflight' | 'installing' | 'transforming' | 'ready' | 'failed' | 'cancelled';
  progress?: number;
  backendId?: PreviewBackendIdV1;
}

export interface PreviewAssetOpenSourceInputV1 {
  selectedFileToken?: never;
  assetId: string;
  sessionId: string;
  /** Non-authoritative display/compatibility hint; ignored for asset selection. */
  workspaceDir?: string;
  /** Non-authoritative display/compatibility hint; ignored for asset selection. */
  filePath?: string;
  fileName?: string;
  mimeType?: string;
}

export interface PreviewWorkspaceOpenSourceInputV1 {
  /** Explicit file owner; Main validates the project and workspace together. */
  runtimeId?: DesktopRuntimeId;
  selectedFileToken?: never;
  assetId?: never;
  workspaceDir: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  /**
   * Main-owned session identity used to resolve the workspace authority.
   * This is a lookup key only; the renderer's value is never trusted as a
   * filesystem path or as proof of ownership.
   */
  sessionId?: string;
  /**
   * Optional file-producing child/task session when previewed inside a parent or
   * coordinator panel (`sessionId`). Cross-session claims never grant whole-directory
   * authority and still enforce single-file delivery + cloud `nodeId` exclusion.
   */
  ownerSessionId?: string;
}

export interface PreviewSelectedOpenSourceInputV1 {
  selectedFileToken: string;
  assetId?: never;
  sessionId?: never;
  workspaceDir?: never;
  filePath?: never;
  fileName?: never;
  mimeType?: never;
}

/**
 * A Space (cloud drive) file with no local copy. Main downloads it into a private
 * temporary directory with the Desktop session and opens it read-only; the renderer
 * never submits the file bytes or a path.
 */
export interface PreviewSpaceOpenSourceInputV1 {
  driveNodeId: string;
  /** Lets `cancel({ requestId })` stop the download when the preview closes before it opens. */
  openRequestId?: string;
  selectedFileToken?: never;
  assetId?: never;
  sessionId?: never;
  workspaceDir?: never;
  filePath?: never;
  fileName?: never;
  mimeType?: never;
}

/** Public CDN presentation. Main downloads an exact temporary file and opens it read-only. */
export interface PreviewCdnOpenSourceInputV1 {
  cdnUrl: string;
  openRequestId?: string;
}

/** Presence-discriminated renderer source authority; selected claims are path-free. */
export type PreviewOpenSourceInputV1 =
  | PreviewAssetOpenSourceInputV1
  | PreviewWorkspaceOpenSourceInputV1
  | PreviewSelectedOpenSourceInputV1
  | PreviewSpaceOpenSourceInputV1
  | PreviewCdnOpenSourceInputV1
  | { savedFileToken: string };

/**
 * Path-free authority submitted only from an explicit renderer user gesture.
 * Main rebinds either claim to the real IPC sender before resolving a path.
 */
export type PreviewSystemOpenClaimV1 =
  | {
      kind: 'source';
      sourceId: string;
      sessionId: string;
      contentSha256: `sha256:${string}`;
      generation: number;
      nonce: string;
    }
  | {
      kind: 'asset';
      assetId: string;
      sessionId: string;
    };

/** Result returned after a successful system-open handoff. */
export interface PreviewSystemOpenResultV1 {
  /** Fresh one-shot source capability for an explicit Reopen gesture. */
  systemOpenClaim?: Extract<PreviewSystemOpenClaimV1, { kind: 'source' }>;
}

export type PreviewResultV1<T> = { ok: true; value: T } | { ok: false; error: PreviewErrorV1 };

export interface PreviewClipboardWritePayloadV1 {
  text: string;
  html?: string;
  /** Renderer estimate used for early rejection; main recomputes the authoritative byte size. */
  declaredTotalBytes: number;
}

export type PreviewClipboardWriteResultV1 =
  | { ok: true; writeMs: number }
  | {
      ok: false;
      code: 'invalid_payload' | 'payload_too_large' | 'untrusted_sender' | 'write_failed';
    };

export type PreviewClipboardReadFilesResultV1 =
  | { ok: true; paths: string[] }
  | { ok: false; code: 'untrusted_sender' | 'read_failed' };

export interface PreviewClipboardAPI {
  readFiles?(): Promise<PreviewClipboardReadFilesResultV1>;
  writeFiles?(
    sessionId: string,
    relativePaths: readonly string[],
  ): Promise<PreviewClipboardWriteResultV1>;
  write(payload: PreviewClipboardWritePayloadV1): Promise<PreviewClipboardWriteResultV1>;
}

export interface DocumentPreviewAPI {
  readonly pptxEditing?: PptxEditingAPI;
  /** Available only to the application-owned hidden core host; main verifies its sender. */
  readonly pptxEditingHost?: PptxEditingHostAPI;
  /** Explicit manual notes save; overwrites only the already-authorized source. */
  savePptxNotes?(input: PptxNotesSaveRequestV1): Promise<PreviewResultV1<PptxNotesSaveResultV1>>;
  openSource(input: PreviewOpenSourceInputV1): Promise<PreviewResultV1<PreviewSourceV1>>;
  /** Open an explicitly allowlisted legacy presentation source (PPT/KEY/PPTX). */
  openLegacySource(input: PreviewOpenSourceInputV1): Promise<PreviewResultV1<PreviewSourceV1>>;
  stageSource(input: {
    sourceId: string;
    maxBytes: number;
  }): Promise<PreviewResultV1<PreviewStageSourceValueV1>>;
  /** Stage a main-owned opaque copy for the native/QuickLook legacy adapter. */
  stageLegacySource(input: {
    sourceId: string;
    maxBytes: number;
  }): Promise<PreviewResultV1<PreviewStageSourceValueV1>>;
  readSource(input: {
    sourceId: string;
    maxBytes: number;
  }): Promise<PreviewResultV1<PreviewReadSourceValueV1>>;
  /** Resolve optional authored element-map evidence under main-owned source authority. */
  resolvePptxSelection(
    input: PptxSelectionResolutionRequestV1,
  ): Promise<PreviewResultV1<PptxSelectionResolutionV1>>;
  /** Create a sender/source-bound original-byte session for Safe OPC. */
  createPptxCoreSession(
    input: PptxCoreCreateSessionInputV1,
  ): Promise<PreviewResultV1<PptxCoreSessionDescriptorV1>>;
  /** Bind one transferred MessagePort; source bytes never return from invoke(). */
  bindPptxCoreSession(input: PptxCoreSessionCapabilityV1): Promise<PreviewResultV1<null>>;
  cancelPptxCoreSession(input: PptxCoreSessionCapabilityV1): Promise<PreviewResultV1<null>>;
  postPptxCorePortMessage(frame: PptxCorePortFrameV1): boolean;
  onPptxCorePortMessage(callback: (frame: PptxCorePortFrameV1) => void): () => void;
  openInSystem(
    claim: PreviewSystemOpenClaimV1,
  ): Promise<PreviewResultV1<PreviewSystemOpenResultV1>>;
  /** Explicit toolbar action on the original attachment, resolved by main. */
  openAssetInApp?(input: {
    assetId: string;
    sessionId: string;
    appId?: string;
  }): Promise<PreviewResultV1<null>>;
  prepare(request: PreviewRequestV1): Promise<PreviewResultV1<PreviewArtifactManifestV1>>;
  cancel(input: { requestId: string }): Promise<PreviewResultV1<null>>;
  release(input: { sourceId?: string; previewId?: string }): Promise<PreviewResultV1<null>>;
  getBackendStatuses(): Promise<PreviewResultV1<PreviewBackendStatusV1[]>>;
  captureRendererRegion(rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<PreviewResultV1<{ dataUrl: string }>>;
  onProgress(callback: (event: PreviewProgressEventV1) => void): () => void;
}

export interface PptxNotesEditV1 {
  readonly slideIndex: number;
  readonly text: string;
}

export interface PptxNotesSaveRequestV1 {
  readonly sourceId: string;
  readonly contentSha256: `sha256:${string}`;
  readonly sourceGeneration: number;
  readonly edits: readonly PptxNotesEditV1[];
}

/** Main-owned file identity after a successful notes-only write. */
export interface PptxNotesSaveResultV1 extends PreviewSourceV1 {
  readonly sourceGeneration: number;
}

const ARTIFACT_KINDS = new Set<PreviewArtifactKindV1>([
  'html-document.v1',
  'pdf.v1',
  'paged-raster.v1',
  'workbook-grid.v1',
]);
const BACKENDS = new Set<PreviewBackendIdV1>([
  'docx-preview',
  'sheetjs-grid',
  PPTX_DOM_BACKEND_ID_V1,
  PPTX_CORE_BACKEND_ID_V1,
  'libreoffice-native',
  'quicklook-raster',
  'quicklook-html',
]);

/**
 * Decode a renderer-provided backend id into the stable product contract.
 */
export function normalizePreviewBackendIdV1(value: unknown): PreviewBackendIdV1 | undefined {
  return typeof value === 'string' && BACKENDS.has(value as PreviewBackendIdV1)
    ? (value as PreviewBackendIdV1)
    : undefined;
}

function isPreviewBackendInputIdV1(value: unknown): boolean {
  return normalizePreviewBackendIdV1(value) !== undefined;
}

function isPreviewBackendIdV1(value: unknown): value is PreviewBackendIdV1 {
  return typeof value === 'string' && BACKENDS.has(value as PreviewBackendIdV1);
}

function isPreviewFallbackTargetIdV1(value: unknown): value is PreviewFallbackTargetIdV1 {
  return typeof value === 'string' && FALLBACK_TARGETS.has(value as PreviewFallbackTargetIdV1);
}
const CAPABILITIES = new Set<PreviewCapabilityV1>([
  'region-selection',
  'semantic-elements',
  'text-selection',
  'search',
  'high-fidelity-static',
]);
const ERROR_CODES = new Set<PreviewErrorCodeV1>([
  'invalid_request',
  'invalid_source_archive',
  'unsupported_package_feature',
  'resource_limit_exceeded',
  'source_not_found',
  'source_outside_workspace',
  'source_too_large',
  'backend_unavailable',
  'component_unavailable',
  'component_verification_failed',
  'cancelled',
  'timeout',
  'render_failed',
  'transform_failed',
  'artifact_invalid',
  'source_mutated',
  'internal',
]);
const FALLBACK_TARGETS = new Set<PreviewFallbackTargetIdV1>([...BACKENDS, 'system-open']);
const PROGRESS_STAGES = new Set<PreviewProgressEventV1['stage']>([
  'queued',
  'preflight',
  'installing',
  'transforming',
  'ready',
  'failed',
  'cancelled',
]);
const PPTX_FEATURE_SEVERITIES: Readonly<
  Record<PreviewPptxPreflightFeatureKindV1, 'info' | 'fallback'>
> = Object.freeze({
  animation: 'info',
  'speaker-notes': 'info',
  ole: 'fallback',
  'emf-wmf': 'fallback',
  'external-relationship': 'info',
  'embedded-font': 'info',
  formula: 'fallback',
  'unknown-graphic-frame': 'fallback',
});
const PPTX_FEATURE_KINDS = new Set<PreviewPptxPreflightFeatureKindV1>(
  Object.keys(PPTX_FEATURE_SEVERITIES) as PreviewPptxPreflightFeatureKindV1[],
);
const SHA256 = /^sha256:[a-f0-9]{64}$/u;
// URL-looking strings are allowed in public diagnostics, but local paths and
// data payloads are not. The scanner below first recognizes a strict HTTP or
// versioned preview URL authority, then validates the whole token before
// masking it. In particular, a raw backslash or a punctuation-delimited local
// path makes the candidate invalid, so the normal path scanners can still see
// and reject the payload. This is deliberately implemented with string/RegExp
// primitives only: this module is shared by browser and native hosts.
const HTTP_URL_AUTHORITY =
  /https?:\/\/(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::\d{1,5})?/giu;
const MAVIS_PREVIEW_URL_AUTHORITY =
  /mavis-preview:\/\/preview\/artifact\/[a-f0-9]{32}\/(?!\.{1,2}(?:[/?#]|$))[A-Za-z0-9._~-]+/giu;
const WINDOWS_OR_UNC_PATH = /(?:^|[^\p{L}\p{N}])(?:[A-Za-z]:[\\/]|\\\\)/u;
const UNIX_ABSOLUTE_PATH = /(?:^|[^\p{L}\p{N}])\/(?!\/)/u;
function hasNetworkPath(value: string): boolean {
  for (let i = 0; i + 2 < value.length; i += 1) {
    if (value.charCodeAt(i) !== 47 || value.charCodeAt(i + 1) !== 47) continue;
    let j = i + 2;
    while (j < value.length && value.charCodeAt(j) === 47) j += 1;
    if (j < value.length && !/\s/u.test(value[j]!)) return true;
    i = j - 1;
  }
  return false;
}
const LOCAL_DATA_URI = /(?:^|[^\p{L}\p{N}])(?:file|data):/iu;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,255}$/u;

type UrlCandidate = {
  start: number;
  authorityEnd: number;
  end: number;
};

function isAlphaNumeric(value: string | undefined): boolean {
  return value !== undefined && /[\p{L}\p{N}]/u.test(value);
}

function isTokenTerminator(value: string | undefined): boolean {
  return value === undefined || /\s|[<>"'`]/u.test(value);
}

function hasNestedSchemeBefore(value: string, index: number): boolean {
  return /(?:https?|mavis-preview):$/iu.test(value.slice(0, index));
}

function isAllowedQueryNetworkMarker(value: string, index: number): boolean {
  const before = value.slice(0, index);
  if (!/[?#]/u.test(before) || !/[?&#=]$/u.test(before)) return false;
  return /^server(?:[&#=]|$)/iu.test(value.slice(index + 2));
}

function hasDelimitedUnixPath(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '/') continue;
    const next = value[index + 1];
    if (next === '/') {
      // A nested URL's structural `//` and the exact `//server` query marker
      // are not local paths. Every other raw double slash fails closed.
      if (hasNestedSchemeBefore(value, index) || isAllowedQueryNetworkMarker(value, index)) {
        index += 1;
        continue;
      }
      return true;
    }
    if (index === 0) continue; // the URL's ordinary leading path slash
    const previous = value[index - 1];
    if (!isAlphaNumeric(previous)) return true;
  }
  return false;
}

function hasForbiddenDataMarker(value: string): boolean {
  const marker = /(?:file|data):/giu;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(value)) !== null) {
    if (match[0].toLowerCase() === 'file:') return true;
    const index = match.index;
    const before = value.slice(0, index);
    // `data:` is allowed as a URL path/query marker, but not as a
    // punctuation-delimited payload outside the query/fragment.
    if (/[?#]/u.test(before)) continue;
    if (value[index - 1] === '/') continue;
    if (!isAlphaNumeric(value[index - 1])) return true;
  }
  return false;
}

function hasForbiddenBase64Marker(value: string): boolean {
  const marker = /base64,/giu;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(value)) !== null) {
    const index = match.index;
    const before = value.slice(0, index);
    if (/[?#]/u.test(before)) continue;
    if (value[index - 1] === '/') continue;
    if (!isAlphaNumeric(value[index - 1])) return true;
  }
  return false;
}

function candidateEnd(value: string, start: number): number {
  let end = start;
  while (!isTokenTerminator(value[end])) end += 1;
  return end;
}

function candidateIsSafe(value: string, candidate: UrlCandidate): boolean {
  const token = value.slice(candidate.start, candidate.end);
  if (token.includes('\\')) return false;
  const rest = value.slice(candidate.authorityEnd, candidate.end);
  if (WINDOWS_OR_UNC_PATH.test(rest)) return false;
  if (hasForbiddenDataMarker(rest)) return false;
  if (hasForbiddenBase64Marker(rest)) return false;
  if (hasDelimitedUnixPath(rest)) return false;
  return true;
}

function collectUrlCandidates(value: string, pattern: RegExp): UrlCandidate[] {
  const candidates: UrlCandidate[] = [];
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    const start = match.index;
    const authorityEnd = start + match[0].length;
    candidates.push({ start, authorityEnd, end: candidateEnd(value, authorityEnd) });
  }
  return candidates;
}

function fail(message: string): never {
  throw new Error(message);
}
function object(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function exactKeys(value: Record<string, unknown>, name: string, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    if (typeof key !== 'string' || !allowedKeys.has(key))
      fail(`${name} contains a forbidden field`);
  }
}
function boundedString(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) fail(`${name} must be a bounded string`);
  return value;
}
function maskAllowedUrlSpans(value: string): string {
  const candidates = [
    ...collectUrlCandidates(value, HTTP_URL_AUTHORITY),
    ...collectUrlCandidates(value, MAVIS_PREVIEW_URL_AUTHORITY),
  ].filter((candidate) => candidateIsSafe(value, candidate));
  if (candidates.length === 0) return value;

  const masked = value.split('');
  for (const candidate of candidates) {
    for (let index = candidate.start; index < candidate.end; index += 1) masked[index] = ' ';
  }
  return masked.join('');
}
function string(value: unknown, name: string, max = 1024): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max)
    fail(`${name} must be a non-empty string`);
  const scanValue = maskAllowedUrlSpans(value);
  if (
    WINDOWS_OR_UNC_PATH.test(scanValue) ||
    UNIX_ABSOLUTE_PATH.test(scanValue) ||
    hasNetworkPath(scanValue) ||
    LOCAL_DATA_URI.test(scanValue) ||
    /base64,/iu.test(scanValue) ||
    scanValue.includes('<')
  )
    fail(`${name} contains a forbidden path, data, or XML value`);
  return value;
}
function opaque(value: unknown, name: string, max = 256): string {
  const result = string(value, name, max);
  if (!OPAQUE_ID.test(result)) fail(`${name} must be opaque`);
  return result;
}
function fileName(value: unknown, name: string): string {
  const result = string(value, name, 256);
  if (/[\\/]/u.test(result)) fail(`${name} must be a file name`);
  return result;
}
function integer(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    fail(`${name} must be a non-negative integer`);
  return value;
}
function array(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max)
    fail(`${name} must be an array of at most ${max} items`);
  return value;
}

function finiteRange(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    fail(`${name} must be between ${min} and ${max}`);
  return value;
}

export function assertPreviewSourceV1(value: unknown): asserts value is PreviewSourceV1 {
  const v = object(value, 'source');
  if (v.schema !== 'mavis.preview_source.v1') fail('source schema must be mavis.preview_source.v1');
  opaque(v.sourceId, 'sourceId');
  if (
    v.lineageId !== undefined &&
    (typeof v.lineageId !== 'string' || !/^lineage\.v1\.[a-f0-9]{64}$/u.test(v.lineageId))
  ) {
    fail('lineageId must be a product-owned immutable lineage digest');
  }
  if (
    v.lineageScopeId !== undefined &&
    (typeof v.lineageScopeId !== 'string' ||
      !/^lineage_scope\.v1\.[a-f0-9]{64}$/u.test(v.lineageScopeId))
  ) {
    fail('lineageScopeId must be a product-owned lineage scope digest');
  }
  fileName(v.fileName, 'fileName');
  string(v.mimeType, 'mimeType', 256);
  integer(v.sizeBytes, 'sizeBytes', PPTX_PREVIEW_LIMITS_V1.maxInputBytes);
  integer(v.modifiedAtMs, 'modifiedAtMs');
  if (typeof v.contentSha256 !== 'string' || !SHA256.test(v.contentSha256))
    fail('contentSha256 must be a SHA-256 digest');
}

export function assertPreviewSystemOpenClaimV1(
  value: unknown,
): asserts value is PreviewSystemOpenClaimV1 {
  const v = object(value, 'systemOpenClaim');
  const allowedKeys =
    v.kind === 'source'
      ? new Set(['kind', 'sourceId', 'sessionId', 'contentSha256', 'generation', 'nonce'])
      : v.kind === 'asset'
        ? new Set(['kind', 'assetId', 'sessionId'])
        : null;
  if (!allowedKeys) fail('invalid system-open claim kind');
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== 'string' || !allowedKeys.has(key))
      fail('system-open claim contains a forbidden field');
  }
  opaque(v.sessionId, 'systemOpenClaim.sessionId');
  if (v.kind === 'source') {
    opaque(v.sourceId, 'systemOpenClaim.sourceId');
    if (typeof v.contentSha256 !== 'string' || !SHA256.test(v.contentSha256))
      fail('systemOpenClaim.contentSha256 must be a SHA-256 digest');
    const generation = integer(v.generation, 'systemOpenClaim.generation');
    if (generation < 0) fail('systemOpenClaim.generation must be non-negative');
    opaque(v.nonce, 'systemOpenClaim.nonce');
    return;
  }
  opaque(v.assetId, 'systemOpenClaim.assetId');
}

export function assertPreviewErrorV1(value: unknown): asserts value is PreviewErrorV1 {
  const v = object(value, 'error');
  if (v.schema !== 'mavis.preview_error.v1') fail('error schema must be mavis.preview_error.v1');
  if (typeof v.code !== 'string' || !ERROR_CODES.has(v.code as PreviewErrorCodeV1))
    fail('invalid error code');
  string(v.message, 'message');
  if (typeof v.retryable !== 'boolean') fail('retryable must be boolean');
  if (v.backendId !== undefined && !isPreviewBackendIdV1(v.backendId))
    fail('invalid error backendId');
  if (
    v.detail !== undefined &&
    (typeof v.detail !== 'string' || !PREVIEW_ERROR_DETAIL_V1.test(v.detail))
  )
    fail('invalid error detail');
  if (
    v.trace !== undefined &&
    (!Array.isArray(v.trace) || normalizePptxErrorTraceV1(v.trace)?.length !== v.trace.length)
  )
    fail('invalid error trace');
}

export function assertPreviewProgressEventV1(
  value: unknown,
): asserts value is PreviewProgressEventV1 {
  const v = object(value, 'progress');
  if (v.schema !== 'mavis.preview_progress.v1')
    fail('progress schema must be mavis.preview_progress.v1');
  opaque(v.requestId, 'requestId');
  if (
    typeof v.stage !== 'string' ||
    !PROGRESS_STAGES.has(v.stage as PreviewProgressEventV1['stage'])
  )
    fail('invalid progress stage');
  if (v.progress !== undefined) finiteRange(v.progress, 'progress', 0, 1);
  if (v.backendId !== undefined && !isPreviewBackendIdV1(v.backendId))
    fail('invalid progress backendId');
}

export function assertPreviewPptxPreflightMetadataV1(
  value: unknown,
): asserts value is PreviewPptxPreflightMetadataV1 {
  const v = object(value, 'pptxPreflight');
  const features = array(v.features, 'pptxPreflight.features', PPTX_FEATURE_KINDS.size);
  const kinds = new Set<PreviewPptxPreflightFeatureKindV1>();
  let hasFallback = false;
  let externalRelationshipCount = 0;
  for (const feature of features) {
    const item = object(feature, 'pptxPreflight.feature');
    if (
      typeof item.kind !== 'string' ||
      !PPTX_FEATURE_KINDS.has(item.kind as PreviewPptxPreflightFeatureKindV1)
    ) {
      fail('pptxPreflight feature kind is invalid');
    }
    const kind = item.kind as PreviewPptxPreflightFeatureKindV1;
    if (kinds.has(kind)) fail('pptxPreflight feature kind is duplicate');
    kinds.add(kind);
    const expectedSeverity = PPTX_FEATURE_SEVERITIES[kind];
    if (item.severity !== expectedSeverity)
      fail(`pptxPreflight feature severity for ${kind} must be ${expectedSeverity}`);
    const count = integer(item.count, 'pptxPreflight feature count');
    if (count === 0) fail('pptxPreflight feature count must be positive');
    if (expectedSeverity === 'fallback') hasFallback = true;
    if (kind === 'external-relationship') externalRelationshipCount = count;
  }
  for (const warning of array(v.warnings, 'pptxPreflight.warnings', 64))
    string(warning, 'pptxPreflight.warning');
  if (typeof v.requiresFidelityFallback !== 'boolean')
    fail('pptxPreflight requiresFidelityFallback must be boolean');
  if (v.requiresFidelityFallback !== hasFallback)
    fail('pptxPreflight fallback decision is inconsistent with feature severity');
  const declaredExternalCount = integer(
    v.externalRelationshipCount,
    'pptxPreflight.externalRelationshipCount',
  );
  if (declaredExternalCount !== externalRelationshipCount)
    fail('pptxPreflight externalRelationshipCount is inconsistent with features');
}

function assertPreviewSourceCounters(value: Record<string, unknown>, name: string): void {
  const removed = integer(
    value.removedExternalRelationshipCount,
    `${name}.removedExternalRelationshipCount`,
  );
  integer(value.rejectedEmbeddedResourceCount, `${name}.rejectedEmbeddedResourceCount`);
  if (value.pptxPreflight !== undefined) {
    assertPreviewPptxPreflightMetadataV1(value.pptxPreflight);
    if (value.pptxPreflight.externalRelationshipCount !== removed)
      fail(`${name}.pptxPreflight externalRelationshipCount must match removed relationships`);
  }
}

export function assertPreviewReadSourceValueV1(
  value: unknown,
): asserts value is PreviewReadSourceValueV1 {
  const v = object(value, 'readSource');
  if (!(v.bytes instanceof Uint8Array)) fail('readSource.bytes must be a Uint8Array');
  if (v.bytes.byteLength > PPTX_PREVIEW_LIMITS_V1.maxArtifactBytes)
    fail('readSource.bytes exceeds the preview artifact budget');
  assertPreviewSourceCounters(v, 'readSource');
  if (v.systemOpenClaim !== undefined) {
    assertPreviewSystemOpenClaimV1(v.systemOpenClaim);
    if (v.systemOpenClaim.kind !== 'source')
      fail('readSource.systemOpenClaim must be a source claim');
  }
}

export function assertPreviewStageSourceValueV1(
  value: unknown,
): asserts value is PreviewStageSourceValueV1 {
  const v = object(value, 'stageSource');
  const allowedKeys = new Set([
    'removedExternalRelationshipCount',
    'rejectedEmbeddedResourceCount',
    'pptxPreflight',
    'systemOpenClaim',
  ]);
  for (const key of Reflect.ownKeys(v)) {
    if (!Object.prototype.propertyIsEnumerable.call(v, key)) continue;
    if (typeof key === 'symbol') fail('stageSource enumerable symbol key is forbidden');
    if (!allowedKeys.has(key)) fail(`stageSource.${key} is forbidden at the metadata boundary`);
  }
  assertPreviewSourceCounters(v, 'stageSource');
  if (v.systemOpenClaim !== undefined) {
    assertPreviewSystemOpenClaimV1(v.systemOpenClaim);
    if (v.systemOpenClaim.kind !== 'source')
      fail('stageSource.systemOpenClaim must be a source claim');
  }
}

export function assertPreviewRequestV1(value: unknown): asserts value is PreviewRequestV1 {
  const v = object(value, 'request');
  if (v.schema !== 'mavis.preview_request.v1')
    fail('request schema must be mavis.preview_request.v1');
  opaque(v.requestId, 'requestId');
  opaque(v.sourceId, 'sourceId');
  if (v.intent !== 'view' && v.intent !== 'high-fidelity') fail('invalid intent');
  for (const capability of array(v.requiredCapabilities, 'requiredCapabilities', 32))
    if (typeof capability !== 'string' || !CAPABILITIES.has(capability as PreviewCapabilityV1))
      fail('invalid preview capability');
  for (const kind of array(v.preferredArtifactKinds, 'preferredArtifactKinds', 16))
    if (typeof kind !== 'string' || !ARTIFACT_KINDS.has(kind as PreviewArtifactKindV1))
      fail('invalid artifact kind');
  const policy = object(v.policy, 'policy');
  if (typeof policy.allowComponentDownload !== 'boolean')
    fail('allowComponentDownload must be boolean');
  integer(policy.timeoutMs, 'timeoutMs', PPTX_PREVIEW_LIMITS_V1.nativeConversionTimeoutMs);
  integer(policy.maxInputBytes, 'maxInputBytes', PPTX_PREVIEW_LIMITS_V1.maxInputBytes);
  integer(policy.maxArtifactBytes, 'maxArtifactBytes', PPTX_PREVIEW_LIMITS_V1.maxArtifactBytes);
}

function assertSelection(value: unknown): void {
  const v = object(value, 'selection');
  if (v.schema !== 'mavis.preview_selection.v1') fail('invalid selection schema');
  integer(v.pageIndex, 'selection.pageIndex');
  const rect = object(v.normalizedRect, 'selection.normalizedRect');
  for (const key of ['x', 'y', 'width', 'height']) {
    if (
      typeof rect[key] !== 'number' ||
      !Number.isFinite(rect[key]) ||
      rect[key] < 0 ||
      rect[key] > 1
    )
      fail('selection rectangle must be normalized');
  }
  if (
    (rect.x as number) + (rect.width as number) > 1 ||
    (rect.y as number) + (rect.height as number) > 1
  )
    fail('selection rectangle exceeds page');
  string(v.text, 'selection.text');
  if (v.semanticRef !== undefined) {
    const ref = object(v.semanticRef, 'selection.semanticRef');
    if (ref.scheme !== PPTX_DOM_BACKEND_VERSION_V1 && ref.scheme !== 'mavis-ppt-map.v1')
      fail('invalid semantic reference scheme');
    string(ref.nodeId, 'selection.nodeId');
    if (ref.nodeType !== undefined) string(ref.nodeType, 'selection.nodeType');
  }
}

export function assertPreviewArtifactManifestV1(
  value: unknown,
): asserts value is PreviewArtifactManifestV1 {
  const v = object(value, 'manifest');
  if (v.schema !== 'mavis.preview_artifact.v1')
    fail('manifest schema must be mavis.preview_artifact.v1');
  const previewId = opaque(v.previewId, 'previewId');
  if (!PREVIEW_ARTIFACT_ID_V1.test(previewId)) fail('previewId must be a 128-bit capability id');
  opaque(v.sourceId, 'sourceId');
  if (!isPreviewBackendIdV1(v.backendId)) fail('invalid backendId');
  string(v.backendVersion, 'backendVersion');
  if (typeof v.kind !== 'string' || !ARTIFACT_KINDS.has(v.kind as PreviewArtifactKindV1))
    fail('invalid artifact kind');
  if (v.pageCount !== undefined) integer(v.pageCount, 'pageCount');
  if (v.slideCount !== undefined) integer(v.slideCount, 'slideCount');
  const resources = array(v.resources, 'resources', 128);
  if ((v.kind === 'pdf.v1' || v.kind === 'paged-raster.v1') && resources.length === 0)
    fail(`${v.kind} requires an opaque preview resource URL`);
  let totalResourceBytes = 0;
  const resourceIds = new Set<string>();
  for (const resource of resources) {
    const r = object(resource, 'resource');
    const resourceId = opaque(r.resourceId, 'resource.resourceId', 256);
    if (!PREVIEW_ARTIFACT_RESOURCE_ID_V1.test(resourceId))
      fail('resource.resourceId must be an opaque path segment');
    if (resourceIds.has(resourceId)) fail('resource.resourceId must be unique');
    resourceIds.add(resourceId);
    fileName(r.name, 'resource.name');
    string(r.mediaType, 'resource.mediaType', 256);
    if (
      !isPreviewArtifactResourceUrlV1(r.url) ||
      r.url !== buildPreviewArtifactResourceUrlV1(previewId, resourceId)
    )
      fail('invalid opaque preview resource URL');
    const sizeBytes = integer(
      r.sizeBytes,
      'resource.sizeBytes',
      PPTX_PREVIEW_LIMITS_V1.maxArtifactBytes,
    );
    totalResourceBytes += sizeBytes;
    if (totalResourceBytes > PPTX_PREVIEW_LIMITS_V1.maxArtifactBytes)
      fail('resources exceed max artifact bytes');
  }
  if (v.selectionSidecar !== undefined) {
    for (const selection of array(v.selectionSidecar, 'selectionSidecar', 4096))
      assertSelection(selection);
  }
  for (const warning of array(v.warnings, 'warnings', 64)) string(warning, 'warning');
  for (const trace of array(v.fallbackTrace, 'fallbackTrace', 16)) {
    const t = object(trace, 'fallbackTrace');
    if (!isPreviewFallbackTargetIdV1(t.backendId)) fail('invalid fallback backendId');
    if (
      t.outcome !== 'skipped' &&
      t.outcome !== 'unavailable' &&
      t.outcome !== 'failed' &&
      t.outcome !== 'cancelled'
    )
      fail('invalid fallback outcome');
    if (typeof t.reasonCode !== 'string' || !ERROR_CODES.has(t.reasonCode as PreviewErrorCodeV1))
      fail('invalid fallback reasonCode');
    string(t.message, 'fallbackTrace.message');
    integer(t.elapsedMs, 'fallbackTrace.elapsedMs');
  }
  integer(v.createdAtMs, 'createdAtMs');
}

function canonicalBackendId(value: unknown, field: string): PreviewBackendIdV1 {
  const backendId = normalizePreviewBackendIdV1(value);
  if (!backendId) fail(`invalid ${field}`);
  return backendId;
}

function canonicalFallbackTargetId(value: unknown): PreviewFallbackTargetIdV1 {
  if (value === 'system-open') return value;
  return canonicalBackendId(value, 'fallback backendId');
}

function canonicalPreviewErrorCode(value: unknown, field: string): PreviewErrorCodeV1 {
  if (typeof value !== 'string' || !ERROR_CODES.has(value as PreviewErrorCodeV1)) {
    fail(`invalid ${field}`);
  }
  return value as PreviewErrorCodeV1;
}

function canonicalPreviewDiagnostic(
  value: unknown,
  field: string,
  code: PreviewErrorCodeV1,
  backendId: PreviewFallbackTargetIdV1 | undefined,
): string {
  const message = string(value, field);
  return backendId === PPTX_DOM_BACKEND_ID_V1
    ? sanitizePptxRendererMessageV1(message)
    : safePreviewDiagnosticV1(code, message);
}

/** Decode selection input into the strict product-owned output contract. */
export function decodePreviewSelectionV1(value: unknown): PreviewSelectionV1 {
  const v = object(value, 'selection');
  const rect = object(v.normalizedRect, 'selection.normalizedRect');
  const semanticRef =
    v.semanticRef === undefined
      ? undefined
      : (() => {
          const ref = object(v.semanticRef, 'selection.semanticRef');
          return {
            scheme: ref.scheme,
            nodeId: ref.nodeId,
            ...(ref.nodeType === undefined ? {} : { nodeType: ref.nodeType }),
          };
        })();
  const decoded = {
    schema: v.schema,
    pageIndex: v.pageIndex,
    normalizedRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    text: v.text,
    ...(semanticRef === undefined ? {} : { semanticRef }),
  };
  assertSelection(decoded);
  return decoded as PreviewSelectionV1;
}

function decodePptxSelectionRect(
  value: unknown,
  name: string,
  requirePositiveSize: boolean,
): { x: number; y: number; width: number; height: number } {
  const rect = object(value, name);
  exactKeys(rect, name, ['x', 'y', 'width', 'height']);
  const x = finiteRange(rect.x, `${name}.x`, 0, Number.MAX_SAFE_INTEGER);
  const y = finiteRange(rect.y, `${name}.y`, 0, Number.MAX_SAFE_INTEGER);
  const width = finiteRange(rect.width, `${name}.width`, 0, Number.MAX_SAFE_INTEGER);
  const height = finiteRange(rect.height, `${name}.height`, 0, Number.MAX_SAFE_INTEGER);
  if (requirePositiveSize && (width === 0 || height === 0)) fail(`${name} must have positive size`);
  return { x, y, width, height };
}

function decodePptxMapRect(
  value: unknown,
  name: string,
  normalized: boolean,
): { x: number; y: number; w: number; h: number } {
  const rect = object(value, name);
  exactKeys(rect, name, ['x', 'y', 'w', 'h']);
  const max = normalized ? 1 : Number.MAX_SAFE_INTEGER;
  const x = finiteRange(rect.x, `${name}.x`, 0, max);
  const y = finiteRange(rect.y, `${name}.y`, 0, max);
  const w = finiteRange(rect.w, `${name}.w`, 0, max);
  const h = finiteRange(rect.h, `${name}.h`, 0, max);
  if (normalized && (x + w > 1 || y + h > 1)) fail(`${name} exceeds slide bounds`);
  return { x, y, w, h };
}

function decodePptxLocatorSourceRef(value: unknown): { file?: string; method?: string } {
  const ref = object(value, 'resolvedElement.sourceRef');
  exactKeys(ref, 'resolvedElement.sourceRef', ['file', 'method']);
  const decoded: { file?: string; method?: string } = {};
  if (ref.file !== undefined) {
    const file = boundedString(ref.file, 'resolvedElement.sourceRef.file', 512);
    const normalized = file.replaceAll('\\', '/');
    if (
      !normalized ||
      normalized.startsWith('/') ||
      /^[A-Za-z]:\//u.test(normalized) ||
      normalized.split('/').some((segment) => !segment || segment === '.' || segment === '..') ||
      /(?:^|[^A-Za-z])(?:https?|file|data):/iu.test(normalized)
    ) {
      fail('resolvedElement.sourceRef.file must be a safe relative locator');
    }
    decoded.file = normalized;
  }
  if (ref.method !== undefined) {
    const method = boundedString(ref.method, 'resolvedElement.sourceRef.method', 128);
    if (!/^[A-Za-z_$][A-Za-z0-9_$.-]*$/u.test(method))
      fail('resolvedElement.sourceRef.method must be an identifier');
    decoded.method = method;
  }
  if (!decoded.file && !decoded.method)
    fail('resolvedElement.sourceRef must contain locator evidence');
  return decoded;
}

export function decodePptxSelectionResolutionRequestV1(
  value: unknown,
): PptxSelectionResolutionRequestV1 {
  const request = object(value, 'pptxSelectionResolutionRequest');
  exactKeys(request, 'pptxSelectionResolutionRequest', [
    'schema',
    'sourceId',
    'contentSha256',
    'sourceGeneration',
    'slide',
    'selection',
    'instruction',
  ]);
  if (request.schema !== 'mavis.pptx_selection_resolution_request.v1')
    fail('invalid PPTX selection resolution request schema');
  const sourceId = opaque(request.sourceId, 'pptxSelectionResolutionRequest.sourceId');
  if (typeof request.contentSha256 !== 'string' || !SHA256.test(request.contentSha256))
    fail('pptxSelectionResolutionRequest.contentSha256 must be a SHA-256 digest');
  const sourceGeneration = integer(
    request.sourceGeneration,
    'pptxSelectionResolutionRequest.sourceGeneration',
  );
  const slide = object(request.slide, 'pptxSelectionResolutionRequest.slide');
  exactKeys(slide, 'pptxSelectionResolutionRequest.slide', ['index', 'number', 'width', 'height']);
  const index = integer(slide.index, 'pptxSelectionResolutionRequest.slide.index');
  const number = integer(slide.number, 'pptxSelectionResolutionRequest.slide.number');
  if (number === 0) fail('pptxSelectionResolutionRequest.slide.number must be positive');
  const width = finiteRange(
    slide.width,
    'pptxSelectionResolutionRequest.slide.width',
    Number.MIN_VALUE,
    Number.MAX_SAFE_INTEGER,
  );
  const height = finiteRange(
    slide.height,
    'pptxSelectionResolutionRequest.slide.height',
    Number.MIN_VALUE,
    Number.MAX_SAFE_INTEGER,
  );
  const selection = object(request.selection, 'pptxSelectionResolutionRequest.selection');
  exactKeys(selection, 'pptxSelectionResolutionRequest.selection', ['slideRect', 'text']);
  const slideRect = decodePptxSelectionRect(
    selection.slideRect,
    'pptxSelectionResolutionRequest.selection.slideRect',
    true,
  );
  if (slideRect.x + slideRect.width > width || slideRect.y + slideRect.height > height)
    fail('pptxSelectionResolutionRequest selection exceeds slide bounds');
  return {
    schema: request.schema,
    sourceId,
    contentSha256: request.contentSha256 as `sha256:${string}`,
    sourceGeneration,
    slide: { index, number, width, height },
    selection: {
      slideRect,
      text: boundedString(selection.text, 'pptxSelectionResolutionRequest.selection.text', 20_000),
    },
    instruction: boundedString(
      request.instruction,
      'pptxSelectionResolutionRequest.instruction',
      20_000,
    ),
  };
}

const PPTX_ELEMENT_MAP_LOOKUP_OUTCOMES = new Set<PptxElementMapLookupOutcomeV1>([
  'not-applicable',
  'missing',
  'too-large',
  'unsupported-schema',
  'invalid',
  'slide-missing',
  'no-match',
  'resolved',
]);

export function decodePptxSelectionResolutionV1(value: unknown): PptxSelectionResolutionV1 {
  const resolution = object(value, 'pptxSelectionResolution');
  exactKeys(resolution, 'pptxSelectionResolution', [
    'schema',
    'sourceId',
    'contentSha256',
    'sourceGeneration',
    'slideIndex',
    'elementMapLookup',
    'resolvedElement',
  ]);
  if (resolution.schema !== 'mavis.pptx_selection_resolution.v1')
    fail('invalid PPTX selection resolution schema');
  const sourceId = opaque(resolution.sourceId, 'pptxSelectionResolution.sourceId');
  if (typeof resolution.contentSha256 !== 'string' || !SHA256.test(resolution.contentSha256))
    fail('pptxSelectionResolution.contentSha256 must be a SHA-256 digest');
  const sourceGeneration = integer(
    resolution.sourceGeneration,
    'pptxSelectionResolution.sourceGeneration',
  );
  const slideIndex = integer(resolution.slideIndex, 'pptxSelectionResolution.slideIndex');
  const lookup = object(resolution.elementMapLookup, 'pptxSelectionResolution.elementMapLookup');
  exactKeys(lookup, 'pptxSelectionResolution.elementMapLookup', [
    'attempted',
    'outcome',
    'schema',
    'slideFound',
  ]);
  if (typeof lookup.attempted !== 'boolean') fail('elementMapLookup.attempted must be boolean');
  if (
    typeof lookup.outcome !== 'string' ||
    !PPTX_ELEMENT_MAP_LOOKUP_OUTCOMES.has(lookup.outcome as PptxElementMapLookupOutcomeV1)
  ) {
    fail('elementMapLookup.outcome is invalid');
  }
  const elementMapLookup: PptxSelectionResolutionV1['elementMapLookup'] = {
    attempted: lookup.attempted,
    outcome: lookup.outcome as PptxElementMapLookupOutcomeV1,
    ...(lookup.schema === undefined
      ? {}
      : { schema: string(lookup.schema, 'elementMapLookup.schema', 128) }),
    ...(lookup.slideFound === undefined
      ? {}
      : typeof lookup.slideFound === 'boolean'
        ? { slideFound: lookup.slideFound }
        : fail('elementMapLookup.slideFound must be boolean')),
  };
  if (resolution.resolvedElement === undefined) {
    if (elementMapLookup.outcome === 'resolved') fail('resolved lookup requires an element');
    return {
      schema: resolution.schema,
      sourceId,
      contentSha256: resolution.contentSha256 as `sha256:${string}`,
      sourceGeneration,
      slideIndex,
      elementMapLookup,
    };
  }
  if (elementMapLookup.outcome !== 'resolved') fail('resolved element requires resolved lookup');
  const element = object(resolution.resolvedElement, 'pptxSelectionResolution.resolvedElement');
  exactKeys(element, 'pptxSelectionResolution.resolvedElement', [
    'source',
    'elementId',
    'confidence',
    'score',
    'matchReasons',
    'slideNumber',
    'slideId',
    'slideTitle',
    'kind',
    'role',
    'text',
    'rectIn',
    'normalizedRect',
    'pptShapeId',
    'sourceRef',
    'selectionRectIn',
    'normalizedSelectionRect',
  ]);
  if (element.source !== 'mavis-ppt-map') fail('resolvedElement.source is invalid');
  if (
    element.confidence !== 'high' &&
    element.confidence !== 'medium' &&
    element.confidence !== 'low'
  )
    fail('resolvedElement.confidence is invalid');
  const matchReasons = array(element.matchReasons, 'resolvedElement.matchReasons', 16).map(
    (reason) => string(reason, 'resolvedElement.matchReason', 128),
  );
  const pptShapeId = element.pptShapeId;
  if (
    pptShapeId !== undefined &&
    !(
      (typeof pptShapeId === 'string' && pptShapeId.length > 0 && pptShapeId.length <= 128) ||
      (typeof pptShapeId === 'number' && Number.isSafeInteger(pptShapeId) && pptShapeId >= 0)
    )
  ) {
    fail('resolvedElement.pptShapeId is invalid');
  }
  const resolvedElement: NonNullable<PptxSelectionResolutionV1['resolvedElement']> = {
    source: 'mavis-ppt-map',
    elementId: opaque(element.elementId, 'resolvedElement.elementId', 512),
    confidence: element.confidence,
    score: finiteRange(element.score, 'resolvedElement.score', 0, 1),
    matchReasons,
    slideNumber: integer(element.slideNumber, 'resolvedElement.slideNumber'),
    kind: string(element.kind, 'resolvedElement.kind', 128),
    ...(element.slideId === undefined
      ? {}
      : { slideId: opaque(element.slideId, 'resolvedElement.slideId', 256) }),
    ...(element.slideTitle === undefined
      ? {}
      : { slideTitle: boundedString(element.slideTitle, 'resolvedElement.slideTitle', 512) }),
    ...(element.role === undefined
      ? {}
      : { role: string(element.role, 'resolvedElement.role', 128) }),
    ...(element.text === undefined
      ? {}
      : { text: boundedString(element.text, 'resolvedElement.text', 2_000) }),
    ...(element.rectIn === undefined
      ? {}
      : { rectIn: decodePptxMapRect(element.rectIn, 'resolvedElement.rectIn', false) }),
    ...(element.normalizedRect === undefined
      ? {}
      : {
          normalizedRect: decodePptxMapRect(
            element.normalizedRect,
            'resolvedElement.normalizedRect',
            true,
          ),
        }),
    ...(pptShapeId === undefined ? {} : { pptShapeId: pptShapeId as string | number }),
    ...(element.sourceRef === undefined
      ? {}
      : { sourceRef: decodePptxLocatorSourceRef(element.sourceRef) }),
    ...(element.selectionRectIn === undefined
      ? {}
      : {
          selectionRectIn: decodePptxMapRect(
            element.selectionRectIn,
            'resolvedElement.selectionRectIn',
            false,
          ),
        }),
    ...(element.normalizedSelectionRect === undefined
      ? {}
      : {
          normalizedSelectionRect: decodePptxMapRect(
            element.normalizedSelectionRect,
            'resolvedElement.normalizedSelectionRect',
            true,
          ),
        }),
  };
  return {
    schema: resolution.schema,
    sourceId,
    contentSha256: resolution.contentSha256 as `sha256:${string}`,
    sourceGeneration,
    slideIndex,
    elementMapLookup,
    resolvedElement,
  };
}

/** Decode renderer errors without allowing dependency identity in output types. */
export function decodePreviewErrorV1(value: unknown): PreviewErrorV1 {
  const v = object(value, 'error');
  const code = canonicalPreviewErrorCode(v.code, 'error code');
  const backendId =
    v.backendId === undefined ? undefined : canonicalBackendId(v.backendId, 'error backendId');
  const trace = normalizePptxErrorTraceV1(v.trace);
  const decoded = {
    schema: v.schema,
    code,
    message: canonicalPreviewDiagnostic(v.message, 'message', code, backendId),
    retryable: v.retryable,
    ...(backendId === undefined ? {} : { backendId }),
    ...(typeof v.detail === 'string' && PREVIEW_ERROR_DETAIL_V1.test(v.detail)
      ? { detail: v.detail }
      : {}),
    ...(trace ? { trace } : {}),
  };
  assertPreviewErrorV1(decoded);
  return decoded;
}

/** Decode progress input into a fresh canonical event. */
export function decodePreviewProgressEventV1(value: unknown): PreviewProgressEventV1 {
  const v = object(value, 'progress');
  const decoded = {
    schema: v.schema,
    requestId: v.requestId,
    stage: v.stage,
    ...(v.progress === undefined ? {} : { progress: v.progress }),
    ...(v.backendId === undefined
      ? {}
      : { backendId: canonicalBackendId(v.backendId, 'progress backendId') }),
  };
  assertPreviewProgressEventV1(decoded);
  return decoded;
}

/** Decode one fallback entry; the returned object is always canonical. */
export function decodePreviewFallbackTraceEntryV1(value: unknown): PreviewFallbackTraceEntryV1 {
  const v = object(value, 'fallbackTrace');
  const backendId = canonicalFallbackTargetId(v.backendId);
  const reasonCode = canonicalPreviewErrorCode(v.reasonCode, 'fallback reasonCode');
  const decoded = {
    backendId,
    outcome: v.outcome,
    reasonCode,
    message: canonicalPreviewDiagnostic(v.message, 'fallbackTrace.message', reasonCode, backendId),
    elapsedMs: v.elapsedMs,
  };
  if (
    decoded.outcome !== 'skipped' &&
    decoded.outcome !== 'unavailable' &&
    decoded.outcome !== 'failed' &&
    decoded.outcome !== 'cancelled'
  )
    fail('invalid fallback outcome');
  string(decoded.message, 'fallbackTrace.message');
  integer(decoded.elapsedMs, 'fallbackTrace.elapsedMs');
  return decoded as PreviewFallbackTraceEntryV1;
}

/** Decode a persisted/in-flight manifest into a deep canonical clone. */
export function decodePreviewArtifactManifestV1(value: unknown): PreviewArtifactManifestV1 {
  const v = object(value, 'manifest');
  const backendId = canonicalBackendId(v.backendId, 'backendId');
  const decoded = {
    schema: v.schema,
    previewId: v.previewId,
    sourceId: v.sourceId,
    backendId,
    backendVersion: v.backendVersion,
    kind: v.kind,
    ...(v.pageCount === undefined ? {} : { pageCount: v.pageCount }),
    ...(v.slideCount === undefined ? {} : { slideCount: v.slideCount }),
    resources: array(v.resources, 'resources', 128).map((resource) => {
      const item = object(resource, 'resource');
      return {
        resourceId: item.resourceId,
        name: item.name,
        mediaType: item.mediaType,
        url: item.url,
        sizeBytes: item.sizeBytes,
      };
    }),
    ...(v.selectionSidecar === undefined
      ? {}
      : {
          selectionSidecar: array(v.selectionSidecar, 'selectionSidecar', 4096).map(
            decodePreviewSelectionV1,
          ),
        }),
    warnings: array(v.warnings, 'warnings', 64).map((warning) => string(warning, 'warning')),
    fallbackTrace: array(v.fallbackTrace, 'fallbackTrace', 16).map(
      decodePreviewFallbackTraceEntryV1,
    ),
    createdAtMs: v.createdAtMs,
  };
  assertPreviewArtifactManifestV1(decoded);
  return decoded;
}

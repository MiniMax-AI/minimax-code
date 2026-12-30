import {
  type PptxDiagnosticCodeV1,
  type PptxDiagnosticDispositionV1,
  type PptxDiagnosticPromotionImpactV1,
  type PptxDiagnosticScopeV1,
  type PptxDiagnosticSeverityV1,
  type PptxDiagnosticStageV1,
} from './pptx-diagnostic-policy.generated.js';
import {
  PPTX_PREVIEW_LIMITS_V1,
  PPTX_PREVIEW_LIMITS_VERSION_V1,
} from './pptx-preview-limits.generated.js';
import type { PptxNodeProfileV1 } from './pptx-telemetry.js';

export {
  PPTX_DIAGNOSTIC_POLICY_BY_CODE_V1,
  PPTX_DIAGNOSTIC_POLICY_SCHEMA_V1,
  PPTX_DIAGNOSTIC_POLICY_V1,
  PPTX_DIAGNOSTIC_POLICY_VERSION_V1,
} from './pptx-diagnostic-policy.generated.js';
export type {
  PptxDiagnosticCodeV1,
  PptxDiagnosticDispositionV1,
  PptxDiagnosticPolicyEntryV1,
  PptxDiagnosticPromotionImpactV1,
  PptxDiagnosticScopeV1,
  PptxDiagnosticSeverityV1,
  PptxDiagnosticStageV1,
} from './pptx-diagnostic-policy.generated.js';
export {
  PPTX_PREVIEW_LIMITS_V1,
  PPTX_PREVIEW_LIMITS_VERSION_V1,
} from './pptx-preview-limits.generated.js';

export const PPTX_CORE_SESSION_SCHEMA_V1 = 'mavis.pptx_core_session.v1' as const;
export const PPTX_CORE_STREAM_SCHEMA_V1 = 'mavis.pptx_core_source_stream.v1' as const;
export const PPTX_CORE_RENDERER_PORT_EVENT_V1 = 'mavis:pptx-core-port:v1' as const;
export const SAFE_PACKAGE_HANDLE_SCHEMA_V1 = 'mavis.safe_package_handle.v1' as const;
export const PPTX_DECK_SUMMARY_SCHEMA_V1 = 'mavis.pptx_deck_summary.v1' as const;
export const PPTX_SLIDE_RENDER_SCHEMA_V1 = 'mavis.pptx_slide_render.v1' as const;
export const PPTX_DIAGNOSTIC_REPORT_SCHEMA_V1 = 'mavis.pptx_diagnostic_report.v1' as const;
export const PPTX_SLIDE_NOTES_SCHEMA_V1 = 'mavis.pptx_slide_notes_read_model.v1' as const;
export const PPTX_TEXT_SEARCH_SCHEMA_V1 = 'mavis.pptx_text_search_result.v1' as const;
export const PPTX_SLIDE_SELECTION_MODEL_SCHEMA_V1 = 'mavis.pptx_slide_selection_model.v1' as const;
export const PPTX_SLIDE_SELECTION_MODEL_SCHEMA_V2 = 'mavis.pptx_slide_selection_model.v2' as const;
export const PPTX_SELECTION_RESOURCE_SCHEMA_V1 = 'mavis.pptx_selection_resource.v1' as const;
export const PPTX_RENDER_RESOURCE_SCHEMA_V1 = 'mavis.pptx_render_resource.v1' as const;
export const PPTX_SLIDE_ANIMATION_SCHEMA_V1 = 'mavis.pptx_slide_animation.v1' as const;
export const PPTX_ANIMATION_EVALUATION_SCHEMA_V1 =
  'mavis.pptx_animation_evaluation_wire.v1' as const;
export const PPTX_TRANSITION_EVALUATION_SCHEMA_V1 = 'mavis.pptx_transition_evaluation.v1' as const;
export const PPTX_CORE_STREAM_CHUNK_BYTES_V1 = 4 * 1024 * 1024;
export const PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1 = 2;

/** Complete ECMA-376 ST_PresetPatternVal inventory accepted by the core and painter. */
export const PPTX_PATTERN_PRESETS_V1 = Object.freeze([
  'pct5',
  'pct10',
  'pct20',
  'pct25',
  'pct30',
  'pct40',
  'pct50',
  'pct60',
  'pct70',
  'pct75',
  'pct80',
  'pct90',
  'horz',
  'vert',
  'ltHorz',
  'ltVert',
  'dkHorz',
  'dkVert',
  'narHorz',
  'narVert',
  'dashHorz',
  'dashVert',
  'cross',
  'dnDiag',
  'upDiag',
  'ltDnDiag',
  'ltUpDiag',
  'dkDnDiag',
  'dkUpDiag',
  'wdDnDiag',
  'wdUpDiag',
  'dashDnDiag',
  'dashUpDiag',
  'diagCross',
  'smCheck',
  'lgCheck',
  'smGrid',
  'lgGrid',
  'dotGrid',
  'smConfetti',
  'lgConfetti',
  'horzBrick',
  'diagBrick',
  'solidDmnd',
  'openDmnd',
  'dotDmnd',
  'plaid',
  'sphere',
  'weave',
  'divot',
  'shingle',
  'wave',
  'trellis',
  'zigZag',
] as const);

export type PptxPatternPresetV1 = (typeof PPTX_PATTERN_PRESETS_V1)[number];

export type PptxPreviewLimitsV1 = typeof PPTX_PREVIEW_LIMITS_V1;

export interface PptxCoreCreateSessionInputV1 {
  schema: typeof PPTX_CORE_SESSION_SCHEMA_V1;
  requestId: string;
  sourceId: string;
}

export interface PptxCoreSessionDescriptorV1 {
  schema: typeof PPTX_CORE_SESSION_SCHEMA_V1;
  coreSessionId: string;
  sourceId: string;
  sourceGeneration: number;
  sourceSha256: `sha256:${string}`;
  sourceSizeBytes: number;
  nonce: string;
  limitsVersion: typeof PPTX_PREVIEW_LIMITS_VERSION_V1;
}

export interface PptxCoreSessionCapabilityV1 {
  schema: typeof PPTX_CORE_SESSION_SCHEMA_V1;
  coreSessionId: string;
  nonce: string;
}

export interface PptxCorePortFrameV1 {
  capability: PptxCoreSessionCapabilityV1;
  message: unknown;
}

interface PptxCoreStreamMessageBaseV1 {
  schema: typeof PPTX_CORE_STREAM_SCHEMA_V1;
  coreSessionId: string;
  nonce: string;
  sequence: number;
}

export interface PptxCoreStreamHelloV1 extends PptxCoreStreamMessageBaseV1 {
  kind: 'hello';
  sequence: 0;
  sourceGeneration: number;
  sourceSha256: `sha256:${string}`;
  sourceSizeBytes: number;
  chunkBytes: typeof PPTX_CORE_STREAM_CHUNK_BYTES_V1;
  maxUnacknowledged: typeof PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1;
  limitsVersion: typeof PPTX_PREVIEW_LIMITS_VERSION_V1;
}

export interface PptxCoreStreamChunkV1 extends PptxCoreStreamMessageBaseV1 {
  kind: 'chunk';
  offset: number;
  bytes: ArrayBuffer;
}

export interface PptxCoreStreamAckV1 extends PptxCoreStreamMessageBaseV1 {
  kind: 'ack';
}

export interface PptxCoreStreamEndV1 extends PptxCoreStreamMessageBaseV1 {
  kind: 'end';
  totalBytes: number;
  sourceSha256: `sha256:${string}`;
}

export interface PptxCoreStreamAbortV1 extends PptxCoreStreamMessageBaseV1 {
  kind: 'abort';
  reason: 'cancelled' | 'invalid_protocol' | 'source_mutated' | 'source_unavailable';
}

export type PptxCoreStreamMainMessageV1 =
  | PptxCoreStreamHelloV1
  | PptxCoreStreamChunkV1
  | PptxCoreStreamEndV1
  | PptxCoreStreamAbortV1;
export type PptxCoreStreamWorkerMessageV1 = PptxCoreStreamAckV1 | PptxCoreStreamAbortV1;

export interface SafePackageEntryV1 {
  partUri: string;
  compressionMethod: 0 | 8;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  category: 'xml' | 'relationship' | 'media' | 'binary';
  state: 'indexed' | 'materializing' | 'ready' | 'terminal';
}

export interface SafePackageHandleV1 {
  schema: typeof SAFE_PACKAGE_HANDLE_SCHEMA_V1;
  packageId: string;
  sourceSha256: `sha256:${string}`;
  limitsVersion: typeof PPTX_PREVIEW_LIMITS_VERSION_V1;
  entries: readonly SafePackageEntryV1[];
  contentTypesEntry: '[Content_Types].xml';
  rootRelationshipsEntry: '_rels/.rels';
  state: 'indexed' | 'materializing' | 'ready' | 'released';
}

export interface PptxDeckSummaryCoverageV1 {
  readonly sourceParts: number;
  readonly reachableSourceObjects: number;
  readonly modeledNodes: number;
  readonly requiredNodes: number;
  readonly requiredUnknownNodes: number;
  readonly preservedUnknownNodes: number;
  readonly recoverableUnknownNodes: number;
  readonly omittedVisibleNodes: number;
  readonly slideTerminalCount: number;
  readonly unclassifiedObjects: number;
  readonly unclassifiedDiagnostics: number;
  readonly unresolvedRequiredReferences: number;
  readonly nodesWithoutSourceAnchor: number;
}

export interface PptxDeckSlideSummaryV1 {
  readonly nodeId: string;
  readonly authoredSlideId: number;
  readonly hidden: boolean;
  readonly title: string | null;
  /** Includes source-presence markers `animation` / `transition`, not playback fidelity guarantees. */
  readonly capabilities: readonly string[];
  readonly diagnosticCodes: readonly string[];
  readonly layoutCapability:
    | 'pending'
    | 'supported'
    | 'supported-static-approximation'
    | 'unsupported-terminal';
  readonly layoutCanonicalHash: `layout:v1:${string}` | null;
  readonly layoutDiagnosticCodes: readonly string[];
}

export interface PptxDeckSummaryV1 {
  readonly schema: typeof PPTX_DECK_SUMMARY_SCHEMA_V1;
  readonly documentId: string;
  readonly revision: string;
  readonly sourceSha256: `sha256:${string}`;
  readonly canonicalHash: string;
  readonly slideSize: Readonly<{ width: number; height: number }>;
  readonly slideCount: number;
  readonly slides: readonly PptxDeckSlideSummaryV1[];
  readonly capabilities: readonly string[];
  readonly diagnosticCodes: readonly string[];
  readonly coverage: PptxDeckSummaryCoverageV1;
}

export const PPTX_RENDER_WIRE_LIMITS_V1 = Object.freeze({
  maxNodes: 10_000,
  maxWireBytes: 16 * 1024 * 1024,
  maxPathCommands: 100_000,
  maxGlyphs: 100_000,
  maxResources: 2_048,
  maxGradientStops: 64,
  maxClipDepth: 32,
  maxResourceBytes: 64 * 1024 * 1024,
});

export interface PptxRenderResourceRefV1 {
  readonly resourceId: string;
  readonly kind: 'image' | 'vector-image' | 'font' | 'glyph-path' | 'media-poster' | 'media';
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: `sha256:${string}` | null;
  readonly crc32: `crc32:${string}`;
  readonly sourceNodeIds: readonly string[];
  readonly failureDisposition: 'omit-node' | 'static-approximation' | 'slide-terminal';
}

/** Authored click actions only; URLs never cause fetches during import/render. */
export type PptxHyperlinkV1 = Readonly<{ label: string }> &
  (
    | Readonly<{ kind: 'external'; url: string }>
    | Readonly<{ kind: 'slide'; slideIndex: number }>
    | Readonly<{ kind: 'relative-slide'; jump: 'first' | 'last' | 'next' | 'previous' }>
  );

export function isSafePptxHyperlinkUrlV1(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    /[\u0000-\u0020\u007f]/u.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export interface PptxRenderTreeWireV1 {
  readonly schema: 'mavis.pptx_render_tree.v1';
  readonly contractVersion: 'pptx-render.v1';
  readonly slideId: string;
  readonly widthEmu: number;
  readonly heightEmu: number;
  readonly rootNodeId: string;
  readonly nodes: readonly Readonly<Record<string, unknown>>[];
  readonly resources: readonly PptxRenderResourceRefV1[];
  readonly diagnostics: readonly Readonly<{
    code: PptxDiagnosticCodeV1;
    stage: PptxDiagnosticStageV1;
    severity: PptxDiagnosticSeverityV1;
    disposition: PptxDiagnosticDispositionV1;
    promotionImpact: PptxDiagnosticPromotionImpactV1;
    sourceNodeId: string | null;
    reason: string;
    /** Only on `render.font-substituted`; `requested` is authored text and must not be exported. */
    font?: Readonly<{ requested: string; script: string; resolvedFontId: string }>;
    /** Source-model shape kind such as `autoShape`, present even when the node was omitted. */
    sourceNodeKind?: string;
    /** Structural fingerprint of the source node; vocabulary-checked, telemetry only. */
    sourceNodeProfile?: PptxNodeProfileV1;
    /** Sanitized frames of the exception a recovery diagnostic swallowed. */
    errorTrace?: readonly string[];
  }>[];
  readonly capability: 'supported' | 'supported-static-approximation' | 'unsupported-terminal';
  readonly canonicalHash: `render:v1:${string}`;
}

/** Optional worker-response metadata; never part of RenderTree or its canonical hash. */
export interface PptxSlideTelemetryV1 {
  readonly diagnostics: PptxRenderTreeWireV1['diagnostics'];
  readonly diagnosticCount: number;
  readonly truncated: boolean;
}

export interface PptxSlideRenderV1 {
  readonly schema: typeof PPTX_SLIDE_RENDER_SCHEMA_V1;
  readonly documentId: string;
  readonly revision: string;
  readonly sourceSha256: `sha256:${string}`;
  readonly slideIndex: number;
  readonly layoutHash: `layout:v1:${string}`;
  readonly tree: PptxRenderTreeWireV1;
}

export type PptxSlideRenderOutcomeV1 =
  | Readonly<{ kind: 'rendered'; page: PptxSlideRenderV1 }>
  | Readonly<{
      kind: 'slide-terminal';
      slideIndex: number;
      diagnosticCodes: readonly PptxDiagnosticCodeV1[];
      /** Code-owned reason and source shape kind per terminal cause; absent from older runtimes. */
      diagnosticReasons?: readonly PptxSlideTerminalReasonV1[];
      /** Sanitized frames when the stage threw instead of reporting a diagnostic. */
      errorTrace?: readonly string[];
    }>;

export interface PptxSlideTerminalReasonV1 {
  readonly code: PptxDiagnosticCodeV1;
  readonly reason: string;
  readonly nodeKind: string;
  readonly nodeProfile?: PptxNodeProfileV1;
  readonly count: number;
}

export interface PptxStageSummaryV1 {
  readonly stage: PptxDiagnosticStageV1;
  readonly status: 'clean' | 'observed' | 'degraded' | 'terminal';
  readonly diagnosticCount: number;
  readonly occurrenceCount: number;
  readonly slideCount: number;
}

export interface PptxStageDiagnosticV1 {
  readonly code: PptxDiagnosticCodeV1;
  readonly stage: PptxDiagnosticStageV1;
  readonly severity: PptxDiagnosticSeverityV1;
  readonly scope: PptxDiagnosticScopeV1;
  readonly disposition: PptxDiagnosticDispositionV1;
  readonly promotionImpact: PptxDiagnosticPromotionImpactV1;
  readonly slideIndex: number | null;
  readonly sourceNodeId: string | null;
  readonly occurrenceCount: number;
  readonly reason: string | null;
}

export interface PptxDiagnosticReportV1 {
  readonly schema: typeof PPTX_DIAGNOSTIC_REPORT_SCHEMA_V1;
  readonly sourceSha256: `sha256:${string}`;
  readonly revision: string;
  readonly availability: 'ready' | 'partial' | 'deck-terminal';
  readonly fidelity: 'exact' | 'approximated' | 'content-missing' | 'unknown';
  readonly stageSummaries: readonly PptxStageSummaryV1[];
  readonly diagnostics: readonly PptxStageDiagnosticV1[];
  readonly truncated: boolean;
}

export interface PptxRenderResourceV1 {
  readonly schema: typeof PPTX_RENDER_RESOURCE_SCHEMA_V1;
  readonly revision: string;
  readonly renderHash: `render:v1:${string}`;
  readonly resourceId: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: `sha256:${string}`;
  readonly bytes: ArrayBuffer;
}

export interface PptxNotesSourceAnchorV1 {
  readonly partUri: string;
  readonly elementOrdinal: number;
  readonly xmlPath: readonly number[];
  readonly namespaceUri: string;
  readonly localName: string;
  readonly sdkTypeId: string | null;
}

export interface PptxNotesParagraphV1 {
  readonly sourceParagraphIndex: number;
  readonly plainText: string;
  readonly hardBreakOffsets: readonly number[];
  readonly languageHint: string | null;
  readonly directionHint: 'ltr' | 'rtl' | 'auto';
  readonly sourceAnchor: PptxNotesSourceAnchorV1;
}

export interface PptxNotesDiagnosticV1 {
  readonly code: string;
  readonly reason: string;
  readonly anchorKind: 'slide' | 'relationship' | 'notes-slide' | 'body-placeholder' | 'paragraph';
  readonly count: number;
}

export interface PptxSlideNotesV1 {
  readonly schema: typeof PPTX_SLIDE_NOTES_SCHEMA_V1;
  readonly revision: string;
  readonly slideId: string;
  readonly state: 'available' | 'empty' | 'unsupported';
  readonly plainText: string;
  readonly paragraphs: readonly PptxNotesParagraphV1[];
  readonly sourceAnchor: PptxNotesSourceAnchorV1 | null;
  readonly diagnostics: readonly PptxNotesDiagnosticV1[];
}

export type PptxTextSearchSourceKindV1 =
  | 'shape-text'
  | 'table-cell'
  | 'chart-text'
  | 'smartart-text'
  | 'formula-text';

export interface PptxTextSearchMatchV1 {
  readonly slideId: string;
  readonly slideIndex: number;
  readonly sourceNodeId: string;
  readonly sourceKind: PptxTextSearchSourceKindV1;
  readonly text: string;
  readonly matchStart: number;
  readonly matchLength: number;
}

export interface PptxTextSearchResultV1 {
  readonly schema: typeof PPTX_TEXT_SEARCH_SCHEMA_V1;
  readonly revision: string;
  readonly query: string;
  readonly matchCount: number;
  readonly truncated: boolean;
  readonly matches: readonly PptxTextSearchMatchV1[];
}

export interface PptxSlideSelectionNodeV1 {
  readonly nodeId: string;
  readonly nodeType: 'shape' | 'picture' | 'table' | 'group' | 'chart';
  readonly bounds: Readonly<{ x: number; y: number; width: number; height: number }>;
  readonly rotation60000: number;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly text: string | null;
  readonly sourceAnchor: PptxNotesSourceAnchorV1;
  readonly resource: Readonly<{
    resourceId: string;
    partUri: string;
    mediaType: string;
    crop: Readonly<{ top: number; right: number; bottom: number; left: number }>;
  }> | null;
}

export interface PptxSlideSelectionModelV1 {
  readonly schema: typeof PPTX_SLIDE_SELECTION_MODEL_SCHEMA_V1;
  readonly revision: string;
  readonly slideId: string;
  readonly slideIndex: number;
  readonly widthEmu: number;
  readonly heightEmu: number;
  readonly nodes: readonly PptxSlideSelectionNodeV1[];
}

export interface PptxSlideSelectionTableCellV2 {
  readonly row: number;
  readonly column: number;
  readonly rowSpan: number;
  readonly columnSpan: number;
  readonly bounds: Readonly<{ x: number; y: number; width: number; height: number }>;
  readonly text: string | null;
}

export type PptxSlideSelectionPictureResourceV2 =
  | Readonly<{
      state: 'embedded';
      resourceId: string;
      partUri: string;
      mediaType: string;
      crop: Readonly<{ top: number; right: number; bottom: number; left: number }>;
    }>
  | Readonly<{
      state: 'unavailable';
      reason: 'external' | 'missing' | 'unsupported';
      crop: Readonly<{ top: number; right: number; bottom: number; left: number }>;
    }>;

export interface PptxSlideSelectionNodeV2 {
  readonly nodeId: string;
  readonly nodeType: 'shape' | 'picture' | 'table' | 'group' | 'chart';
  readonly paintOrder: number;
  readonly bounds: Readonly<{ x: number; y: number; width: number; height: number }>;
  readonly rotation60000: number;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly text: string | null;
  readonly sourceAnchor: PptxNotesSourceAnchorV1;
  readonly tableCells: readonly PptxSlideSelectionTableCellV2[];
  readonly resource: PptxSlideSelectionPictureResourceV2 | null;
}

export interface PptxSlideSelectionModelV2 {
  readonly schema: typeof PPTX_SLIDE_SELECTION_MODEL_SCHEMA_V2;
  readonly revision: string;
  readonly slideId: string;
  readonly slideIndex: number;
  readonly widthEmu: number;
  readonly heightEmu: number;
  readonly nodes: readonly PptxSlideSelectionNodeV2[];
}

export interface PptxSelectionResourceV1 {
  readonly schema: typeof PPTX_SELECTION_RESOURCE_SCHEMA_V1;
  readonly revision: string;
  readonly resourceId: string;
  readonly partUri: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: `sha256:${string}`;
  readonly bytes: ArrayBuffer;
}

export interface PptxAnimationDiagnosticV1 {
  readonly code: 'PPTX-S06-EFFECT-UNSUPPORTED-STATIC' | 'PPTX-S06-ANIMATION-TERMINAL';
  readonly outcome: 'approximated' | 'terminal';
  readonly reason: string;
  readonly detail: string;
  readonly sourceTimingIds: readonly number[];
  readonly authored: Readonly<{
    kind: string;
    presetClass: string | null;
    presetId: string | null;
    filter: string | null;
    subtype: string | null;
    target: Readonly<{
      kind: string | null;
      authoredShapeId: number | null;
      relationshipId: string | null;
      nodeId: string | null;
    }>;
    trigger: Readonly<{
      kind: string;
      clickIndex: number | null;
      referenceStepId: string | null;
      targetNodeId: string | null;
      mediaNodeId: string | null;
      bookmark: string | null;
      event: string | null;
    }>;
    durationMs: number | null;
    delayMs: number | null;
    ooxmlAnchor: PptxNotesSourceAnchorV1;
  }>;
  readonly fallback: Readonly<{
    kernelId: string;
    easing: 'authored' | 'linear';
  }> | null;
}

export interface PptxSlideAnimationV1 {
  readonly schema: typeof PPTX_SLIDE_ANIMATION_SCHEMA_V1;
  readonly revision: string;
  readonly sourceSha256: `sha256:${string}`;
  readonly slideIndex: number;
  readonly programHash: `animation:v1:${string}`;
  readonly geometryBasisHash: string;
  readonly capability: 'exact' | 'approximated' | 'terminal';
  readonly clickStepCount: number;
  readonly automaticStepCount: number;
  readonly interactiveStepCount?: number;
  readonly mediaStepCount?: number;
  readonly advanceAfterMs: number | null;
  readonly diagnosticCodes: readonly string[];
  readonly diagnostics: readonly PptxAnimationDiagnosticV1[];
}

export type PptxPlaybackEventWireV1 = Readonly<{
  kind: string;
  logicalAtMs: number;
  sequence: number;
  targetNodeId?: string;
  mediaNodeId?: string;
  bookmark?: string;
  state?: string;
  targetMs?: number;
  transitionProgramHash?: string;
}>;

export interface PptxPlaybackEventLogWireV1 {
  readonly schema: 'mavis.pptx_playback_event_log.v1';
  readonly slideEnteredAtMs: 0;
  readonly events: readonly PptxPlaybackEventWireV1[];
}

export interface PptxPlaybackOverridesWireV2 {
  readonly schema: 'mavis.pptx_playback_overrides.v2';
  readonly baseRenderHash: `render:v1:${string}`;
  readonly logicalTimeMs: number;
  readonly nodeProperties: readonly Readonly<{
    nodeId: string;
    subNodeKey?: string;
    property:
      | 'visibility'
      | 'opacity100000'
      | 'transform'
      | 'fill'
      | 'stroke'
      | 'textPaint'
      | 'textLayout'
      | 'textScale100000'
      | 'strokeEnabled'
      | 'fillEnabled';
    value: unknown;
    provenanceId: string;
  }>[];
  readonly masks: readonly Readonly<Record<string, unknown>>[];
  readonly filters: readonly Readonly<Record<string, unknown>>[];
  readonly transforms3d: readonly Readonly<Record<string, unknown>>[];
  readonly mediaCommands: readonly Readonly<Record<string, unknown>>[];
  readonly provenance: readonly Readonly<Record<string, unknown>>[];
}

export interface PptxAnimationEvaluationWireV1 {
  readonly schema: typeof PPTX_ANIMATION_EVALUATION_SCHEMA_V1;
  readonly revision: string;
  readonly slideIndex: number;
  readonly programHash: `animation:v1:${string}`;
  readonly clickIndex: number;
  readonly isComplete: boolean;
  readonly nextEventDeadlineMs: number | null;
  readonly evaluationHash: `animation-evaluation:v1:${string}`;
  readonly overrides: PptxPlaybackOverridesWireV2;
}

export interface PptxTransitionEvaluationV1 {
  readonly schema: typeof PPTX_TRANSITION_EVALUATION_SCHEMA_V1;
  readonly revision: string;
  readonly fromSlideIndex: number;
  readonly toSlideIndex: number;
  readonly programHash: `transition:v1:${string}`;
  readonly frame: Readonly<Record<string, unknown>>;
}

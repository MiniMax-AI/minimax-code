/** Structured data read, edited and exported by optional desktop canvas bindings.
 * Children of a frame use frame-relative coordinates in the tool contract.
 * The editor translates these to the absolute coordinates stored in the local document.
 */

import { isHtmlFilePath } from './media-asset-meta.js';

export const CANVAS_HTML_FILE_LIMIT = 8;
/** Only clients that can recover from a limit error send a per-write ceiling. */
export const CANVAS_HTML_FILE_LIMIT_HEADER = 'X-MCode-Canvas-HTML-Limit';

type CanvasFilePath = { readonly relativePath: string };

export function countCanvasHtmlFiles(files: readonly CanvasFilePath[]): number {
  return files.reduce((count, file) => count + Number(isHtmlFilePath(file.relativePath)), 0);
}

/** Older documents can exceed the limit. Only reject edits that increase the excess. */
export function exceedsCanvasHtmlFileLimit(
  before: readonly CanvasFilePath[],
  after: readonly CanvasFilePath[],
  limit = CANVAS_HTML_FILE_LIMIT,
): boolean {
  if (after.length <= limit) return false;
  const count = countCanvasHtmlFiles(after);
  return count > limit && count > countCanvasHtmlFiles(before);
}

/** Tool names. */
export const CANVAS_AGENT_TOOL_NAMES = {
  read: 'canvas_read',
  edit: 'canvas_edit',
  export: 'canvas_export',
} as const;

export type CanvasAgentToolName =
  (typeof CANVAS_AGENT_TOOL_NAMES)[keyof typeof CANVAS_AGENT_TOOL_NAMES];

export const CANVAS_HTML_VIEWPORT = {
  minWidth: 320,
  maxWidth: 3840,
  minHeight: 200,
  maxHeight: 4096,
} as const;

export const CANVAS_AGENT_LIMITS = {
  maxEffectSize: 10_000,
  /** Atomic document edits in a batch. */
  maxOperations: 200,
  maxUpdateTargets: 400,
  /** Frames listed by one `canvas_read`; more set `truncated`. */
  maxReadFrames: 100,
  /** Layers listed by one `canvas_read`; more set `truncated`. */
  maxReadLayers: 400,
  defaultReadLimit: 50,
  /** Characters of plain text per text layer in summary reads. */
  maxReadTextChars: 120,
  maxReadNameChars: 80,
  /** Selected and visible layers carried in the per-turn canvas context. */
  maxTurnContextItems: 10,
  /** Longest edge of a `canvas_read` preview image. */
  maxPreviewEdgePx: 1600,
  /** Frames one `canvas_read` reads, and previews, through `frameIds`. */
  maxPreviewFrames: 6,
  /** Layers exported by one `canvas_export`. */
  maxExportItems: 20,
  /** Longest edge of an exported PNG (matches the existing frame export cap). */
  maxExportEdgePx: 4096,
  /** Base64 characters of one image in a response. */
  maxImageBase64Chars: 16 * 1024 * 1024,
  /** Base64 characters of all images in one response. */
  maxResponseBase64Chars: 48 * 1024 * 1024,
} as const;

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

export const CANVAS_AGENT_LAYER_TYPES = [
  'frame',
  'group',
  'text',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'pen',
  'file',
] as const;

export type CanvasAgentLayerType = (typeof CANVAS_AGENT_LAYER_TYPES)[number];

/** Layer kinds that can be created on the canvas. */
export const CANVAS_AGENT_CREATE_TYPES = [
  'frame',
  'text',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'pen',
] as const;

export type CanvasAgentCreateType = (typeof CANVAS_AGENT_CREATE_TYPES)[number];

/** Font ids accepted for `fontFamily` besides a raw CSS font stack. */
export const CANVAS_AGENT_FONT_IDS = [
  'system',
  'helvetica',
  'georgia',
  'songti',
  'menlo',
  'cjk-sans',
  'humanist',
  'book-serif',
] as const;

export type CanvasAgentFrameSizePreset = 'poster' | 'social' | 'slide' | 'phone';

export interface CanvasAgentPoint {
  readonly x: number;
  readonly y: number;
}

/** Drop shadow following a layer's visible pixels; `blur` is a CSS blur radius in px. */
export interface CanvasAgentShadow {
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly color: string;
}

/** Two-color gradient; `angle` (linear only) uses CSS degrees, 90 = left to right, default 180. */
export interface CanvasAgentGradient {
  readonly kind: 'linear' | 'radial';
  readonly from: string;
  readonly to: string;
  readonly angle?: number;
}

export const CANVAS_AGENT_STROKE_STYLES = ['solid', 'dashed', 'dotted'] as const;
export const CANVAS_AGENT_LINE_ROUTINGS = ['straight', 'elbow', 'curved'] as const;
export const CANVAS_AGENT_ELBOW_AXES = ['h', 'v'] as const;

export type CanvasAgentStrokeStyle = (typeof CANVAS_AGENT_STROKE_STYLES)[number];
export type CanvasAgentLineRouting = (typeof CANVAS_AGENT_LINE_ROUTINGS)[number];
export type CanvasAgentElbowAxis = (typeof CANVAS_AGENT_ELBOW_AXES)[number];

export function isCanvasStrokeStyle(value: unknown): value is CanvasAgentStrokeStyle {
  return CANVAS_AGENT_STROKE_STYLES.some((style) => style === value);
}

export function isCanvasLineRouting(value: unknown): value is CanvasAgentLineRouting {
  return CANVAS_AGENT_LINE_ROUTINGS.some((routing) => routing === value);
}

export function isCanvasElbowAxis(value: unknown): value is CanvasAgentElbowAxis {
  return CANVAS_AGENT_ELBOW_AXES.some((axis) => axis === value);
}

/**
 * Same style keys as the selection toolbar. Colors are hex: `#RRGGBB`, or `#RRGGBBAA` with
 * alpha.
 */
export interface CanvasAgentStyle {
  /** Shape fill (`null` removes it). */
  readonly fill?: string | null;
  /** Shape, line, arrow and pen stroke (`null` removes a shape stroke). */
  readonly stroke?: string | null;
  readonly strokeWidth?: number;
  /** Stroke dash pattern for shapes, lines, and arrows (default `solid`). */
  readonly strokeStyle?: CanvasAgentStrokeStyle;
  readonly cornerRadius?: number;
  /** Text color. */
  readonly color?: string;
  /** A font id from {@link CANVAS_AGENT_FONT_IDS} or a CSS font stack. */
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly fontWeight?: number;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly align?: 'left' | 'center' | 'right';
  readonly lineHeight?: number;
  readonly letterSpacing?: number;
  /** 0..1 */
  readonly opacity?: number;
  /** Degrees. */
  readonly rotation?: number;
  /** Drop shadow on any layer except groups (`null` removes it). */
  readonly shadow?: CanvasAgentShadow | null;
  /** Layer blur radius in px (0 removes it). */
  readonly blur?: number;
  /** Rect, ellipse or frame: gradient replacing the fill or background (`null` removes it). */
  readonly gradient?: CanvasAgentGradient | null;
}

/** Placement relative to another layer, resolved with measured sizes. */
export interface CanvasAgentPosition {
  /** Place flush next to this layer (id or batch ref): deterministic. */
  readonly nextTo?: string;
  /** Find the nearest free spot next to this layer (id or batch ref): never covers other layers. */
  readonly freeNear?: string;
  /** Default `right`. */
  readonly side?: 'right' | 'left' | 'below' | 'above';
  /** Default 24. */
  readonly gap?: number;
  /** Cross-axis alignment with the reference layer (`nextTo` only). Default `start`. */
  readonly align?: 'start' | 'center' | 'end';
}

/** Text width fits one line with auto. Text height follows the measured content. */
export type CanvasAgentSize = number | 'auto';

/** Fields a layer can be created or updated with; each applies to the types that own it. */
export interface CanvasAgentLayerFields extends CanvasAgentStyle {
  readonly name?: string;
  readonly x?: number;
  readonly y?: number;
  /** See {@link CanvasAgentSize}. */
  readonly width?: CanvasAgentSize;
  /** Ignored for text: its height is measured. See {@link CanvasAgentSize}. */
  readonly height?: CanvasAgentSize;
  /** Plain text (newlines allowed) for text layers. */
  readonly text?: string;
  /** Restricted HTML for text: b/strong/i/em/u/span(color, font-weight)/div/p/br. */
  readonly html?: string;
  /** Frame background. */
  readonly background?: string;
  /** Line and arrow endpoints (same coordinate space as x/y). */
  readonly start?: CanvasAgentPoint;
  readonly end?: CanvasAgentPoint;
  /** Line and arrow routing (`straight`, orthogonal `elbow`, or quadratic Bezier `curved`). */
  readonly routing?: CanvasAgentLineRouting;
  /** Elbow arrow bend split ratio in `[0, 1]` along the primary axis (default `0.5`). */
  readonly bend?: number;
  /** Axis leaving the start point first for an elbow arrow (`h` or `v`); omitted picks automatically. */
  readonly elbowAxis?: CanvasAgentElbowAxis;
  /** Curved arrow quadratic Bezier control point (same coordinate space as `start`/`end`); `null` resets to default arch. */
  readonly control?: CanvasAgentPoint | null;
  /** Pen points (same coordinate space as x/y). */
  readonly points?: readonly CanvasAgentPoint[];
}

export interface CanvasAgentCreateOperation extends CanvasAgentLayerFields {
  readonly op: 'create';
  readonly type: CanvasAgentCreateType;
  /** Batch-local name later operations can use instead of the id. */
  readonly ref?: string;
  /** Frame or group (id or ref); absent or `null`: canvas root. Frames can nest. */
  readonly parent?: string | null;
  readonly position?: CanvasAgentPosition;
  /** Frame size preset when width/height are absent. */
  readonly preset?: CanvasAgentFrameSizePreset;
}

export interface CanvasAgentUpdateOperation extends CanvasAgentLayerFields {
  readonly op: 'update';
  /** Layer id or batch ref. */
  readonly id: string;
}

export interface CanvasAgentUpdateManyOperation {
  readonly op: 'update_many';
  readonly ids: readonly string[];
  readonly patch: CanvasAgentLayerFields;
}

export interface CanvasAgentMoveOperation {
  readonly op: 'move';
  readonly ids: readonly string[];
  readonly dx: number;
  readonly dy: number;
}

export interface CanvasAgentRemoveOperation {
  readonly op: 'remove';
  readonly ids: readonly string[];
}

export interface CanvasAgentDuplicateOperation {
  readonly op: 'duplicate';
  readonly id: string;
  readonly ref?: string;
  readonly name?: string;
  readonly x?: number;
  readonly y?: number;
  readonly position?: CanvasAgentPosition;
}

export interface CanvasAgentReparentOperation {
  readonly op: 'reparent';
  readonly ids: readonly string[];
  /** Frame or group (id or ref); `null` moves to the canvas root. */
  readonly parent: string | null;
  /** Back-to-front index among the new siblings; default on top. */
  readonly index?: number;
}

export interface CanvasAgentGroupOperation {
  readonly op: 'group';
  readonly ids: readonly string[];
  readonly ref?: string;
  readonly name?: string;
}

export interface CanvasAgentUngroupOperation {
  readonly op: 'ungroup';
  readonly ids: readonly string[];
}

export interface CanvasAgentReorderOperation {
  readonly op: 'reorder';
  readonly ids: readonly string[];
  readonly to: 'front' | 'up' | 'down' | 'back';
}

export interface CanvasAgentAlignOperation {
  readonly op: 'align';
  readonly ids: readonly string[];
  readonly to: 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom';
}

export interface CanvasAgentDistributeOperation {
  readonly op: 'distribute';
  readonly ids: readonly string[];
  readonly axis: 'h' | 'v';
}

/** Lays the layers out by their measured sizes, starting at x/y (default: first layer). */
export interface CanvasAgentArrangeOperation {
  readonly op: 'arrange';
  readonly ids: readonly string[];
  readonly layout: 'row' | 'column' | 'grid' | 'same-width' | 'same-height' | 'same-size';
  /** Default 24. */
  readonly gap?: number;
  /** Grid only; default ceil(sqrt(n)). */
  readonly columns?: number;
  readonly x?: number;
  readonly y?: number;
}

export type CanvasAgentOperation =
  | CanvasAgentCreateOperation
  | CanvasAgentUpdateOperation
  | CanvasAgentUpdateManyOperation
  | CanvasAgentMoveOperation
  | CanvasAgentRemoveOperation
  | CanvasAgentDuplicateOperation
  | CanvasAgentReparentOperation
  | CanvasAgentGroupOperation
  | CanvasAgentUngroupOperation
  | CanvasAgentReorderOperation
  | CanvasAgentAlignOperation
  | CanvasAgentDistributeOperation
  | CanvasAgentArrangeOperation;

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface CanvasAgentLayerRef {
  readonly id: string;
  readonly name: string;
  readonly type: CanvasAgentLayerType;
}

export type CanvasAgentFileKind = 'image' | 'video' | 'html' | 'text' | 'other';

export interface CanvasAgentLayerInfo {
  readonly id: string;
  readonly type: CanvasAgentLayerType;
  readonly name: string;
  readonly parentId: string | null;
  /** Nearest enclosing frame, `null` for root layers. */
  readonly frameId: string | null;
  /** Frame-relative inside a frame, canvas coordinates otherwise. Text height is measured. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Summary reads include a preview; full reads include the whole text. */
  readonly text?: string;
  readonly textLength?: number;
  readonly textTruncated?: true;
  readonly nameTruncated?: true;
  readonly html?: string;
  readonly points?: readonly CanvasAgentPoint[];
  readonly pointCount?: number;
  readonly annotationCount?: number;
  readonly childCount?: number;
  readonly style?: CanvasAgentStyle & { readonly background?: string };
  readonly start?: CanvasAgentPoint;
  readonly end?: CanvasAgentPoint;
  readonly routing?: CanvasAgentLineRouting;
  readonly bend?: number;
  readonly elbowAxis?: CanvasAgentElbowAxis;
  readonly control?: CanvasAgentPoint;
  readonly file?: {
    readonly path?: string;
    readonly kind: CanvasAgentFileKind;
    readonly name?: string;
  };
  /** User annotations on image files (read-only for the Agent). */
  readonly annotations?: readonly {
    readonly number: number;
    readonly comment: string;
    readonly action: 'comment' | 'erase';
  }[];
  /** Frames and groups: direct children, back to front. */
  readonly childIds?: readonly string[];
}

export interface CanvasAgentFrameInfo {
  readonly id: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly background?: string;
  readonly childCount: number;
  /** First text found inside, truncated: a hint of what the frame shows. */
  readonly firstText?: string;
}

export interface CanvasAgentImage {
  readonly mimeType: 'image/png';
  /** Base64 without a data: prefix. */
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

export type CanvasAgentProblemKind =
  | 'text_overflow'
  | 'outside_frame'
  | 'overlap'
  | 'empty_text'
  | 'file_unavailable'
  | 'html_placeholder';

export interface CanvasAgentProblem {
  readonly kind: CanvasAgentProblemKind;
  readonly layerId: string;
  readonly message: string;
  readonly otherLayerId?: string;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export interface CanvasAgentReadInput {
  /** Default `overview`. */
  readonly scope?: 'overview' | 'frame' | 'selection' | 'layers';
  /** Default summary. Full includes complete text, styles, children, points and annotations. */
  readonly detail?: 'summary' | 'full';
  readonly limit?: number;
  /** Scope `frame`: the frame to read, unless `frameIds` names several. */
  readonly frameId?: string;
  /**
   * Scope `frame` over several frames at once (at most `maxPreviewFrames`).
   * `image` attaches one preview per frame in `previews`.
   */
  readonly frameIds?: readonly string[];
  /** Required for scope `layers`. */
  readonly ids?: readonly string[];
  /** Attach a preview: the frame or each of `frameIds` (scope `frame`), or the selection. */
  readonly image?: boolean;
  readonly offset?: number;
  readonly frameOffset?: number;
}

export interface CanvasAgentFramePreview {
  readonly frameId: string;
  readonly image: CanvasAgentImage;
}

export interface CanvasAgentReadResult {
  /** Confirmed document revision for expectedChangeSeq in the next batch. */
  readonly changeSeq: number;
  readonly detail: 'summary' | 'full';
  /** The Session's canvas is the visible side-panel tab right now. */
  readonly open?: boolean;
  /** Reading order: top to bottom, then left to right. */
  readonly frames?: readonly CanvasAgentFrameInfo[];
  readonly frameCount?: number;
  readonly selectionCount?: number;
  /** Scope selection: selected roots appearing in this page, distinct from their descendants. */
  readonly selectedIds?: readonly string[];
  /** Frames on this page intersecting the viewport (empty when the canvas is not open). */
  readonly visibleFrameIds?: readonly string[];
  /**
   * overview: root layers that are not frames; frame: the frame's whole subtree;
   * selection: the selected layers' subtrees; layers: the requested layers.
   */
  readonly layers: readonly CanvasAgentLayerInfo[];
  readonly layerCount: number;
  readonly truncated: boolean;
  /** Continue with the same scope and targets; omit image to avoid repeating previews. */
  readonly nextOffsets?: {
    readonly offset: number;
    readonly frameOffset: number;
  };
  readonly image?: CanvasAgentImage;
  /** Scope `frame` with `frameIds` and `image`: one preview per frame, in the asked order. */
  readonly previews?: readonly CanvasAgentFramePreview[];
}

export interface CanvasAgentEditInput {
  readonly operations: readonly CanvasAgentOperation[];
}

/** What one edit changed; the chat canvas card aggregates these per turn. */
export interface CanvasAgentEditSummary {
  /** Frames created or containing changed layers, reading order. */
  readonly frames: readonly { readonly id: string; readonly name: string }[];
  /** Created or updated layers that still exist (for reveal), at most 200. */
  readonly layerIds: readonly string[];
  readonly created: number;
  readonly updated: number;
  readonly removed: number;
}

export interface CanvasAgentEditResult {
  /** Batch ref → layer id. */
  readonly created: Readonly<Record<string, string>>;
  /** Created and changed layers after the edit. */
  readonly layers: readonly CanvasAgentLayerInfo[];
  readonly problems: readonly CanvasAgentProblem[];
  readonly summary: CanvasAgentEditSummary;
  /** The Session's canvas was the visible side-panel tab when the edit landed. */
  readonly visible: boolean;
}

export interface CanvasAgentExportInput {
  readonly ids: readonly string[];
  /** Default 1. */
  readonly scale?: 1 | 2;
}

export interface CanvasAgentExportItem {
  readonly id: string;
  readonly name: string;
  readonly image: CanvasAgentImage;
  readonly problems: readonly CanvasAgentProblem[];
}

export interface CanvasAgentExportResult {
  readonly items: readonly CanvasAgentExportItem[];
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const CANVAS_AGENT_ERROR_CODES = [
  'CANVAS_UNAVAILABLE',
  'CANVAS_BUSY',
  'INVALID_OPERATION',
  'LAYER_NOT_FOUND',
  'FILE_UNAVAILABLE',
  'PERSISTENCE_FAILED',
  'TIMEOUT',
  'RESULT_TOO_LARGE',
] as const;

export type CanvasAgentErrorCode = (typeof CANVAS_AGENT_ERROR_CODES)[number];

export interface CanvasAgentError {
  readonly code: CanvasAgentErrorCode;
  /** English, written for the model: what failed and what to do. */
  readonly message: string;
  /** 1-based index of the failing operation. */
  readonly step?: number;
  /** Layers the failure concerns, when it names any. */
  readonly layers?: readonly CanvasAgentLayerRef[];
}

export function isCanvasAgentErrorCode(value: unknown): value is CanvasAgentErrorCode {
  return (
    typeof value === 'string' && (CANVAS_AGENT_ERROR_CODES as readonly string[]).includes(value)
  );
}

/** Domain details carried alongside the existing UI transport error code. */
export interface CanvasFailureDetails {
  readonly code: CanvasAgentErrorCode;
  readonly step?: number;
}
export function canvasFailureDetails(value: unknown): CanvasFailureDetails | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    !('code' in value) ||
    !isCanvasAgentErrorCode(value.code)
  )
    return undefined;
  const step = 'step' in value ? value.step : undefined;
  return {
    code: value.code,
    ...(typeof step === 'number' &&
    Number.isInteger(step) &&
    step > 0 &&
    step <= CANVAS_AGENT_LIMITS.maxOperations
      ? { step }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Envelope and ports
// ---------------------------------------------------------------------------

export type CanvasAgentAction = 'read' | 'edit' | 'export';

interface CanvasAgentRequestBase {
  readonly sessionId: string;
  /** Stable per tool call: the edit operation id derives from it, so a retry cannot apply twice. */
  readonly toolCallId: string;
  readonly turnId?: string;
}

export type CanvasAgentRequest =
  | (CanvasAgentRequestBase & { readonly action: 'read'; readonly input: CanvasAgentReadInput })
  | (CanvasAgentRequestBase & { readonly action: 'edit'; readonly input: CanvasAgentEditInput })
  | (CanvasAgentRequestBase & {
      readonly action: 'export';
      readonly input: CanvasAgentExportInput;
    });

export type CanvasAgentResponse =
  | { readonly ok: true; readonly action: 'read'; readonly result: CanvasAgentReadResult }
  | { readonly ok: true; readonly action: 'edit'; readonly result: CanvasAgentEditResult }
  | { readonly ok: true; readonly action: 'export'; readonly result: CanvasAgentExportResult }
  | { readonly ok: false; readonly error: CanvasAgentError };

export function canvasAgentFailure(
  code: CanvasAgentErrorCode,
  message: string,
  extra: Pick<CanvasAgentError, 'step' | 'layers'> = {},
): CanvasAgentResponse {
  return { ok: false, error: { code, message, ...extra } };
}

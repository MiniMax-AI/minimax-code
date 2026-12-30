import { ACCOUNT_ON_HOLD_CODE } from '@mavis/agent-tools/desktop';

import type { AppDb } from '../../infra/db/client.js';
import type { SessionRecord } from '../session-system/index.js';

export interface CanvasLayoutV1 {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly zIndex: number;
}

interface CanvasNormalizedRectV1 {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasImageAnnotationV1 {
  readonly id: string;
  readonly number: number;
  readonly normalizedRect: CanvasNormalizedRectV1;
  readonly comment: string;
  readonly action: 'comment' | 'erase';
  readonly createdAtMs: number;
}

/** Drop shadow that follows the layer's visible pixels, like CSS `drop-shadow`. */
export interface CanvasShadowV1 {
  readonly x: number;
  readonly y: number;
  /** Blur radius, at least 0. */
  readonly blur: number;
  readonly color: string;
}

/** Two-stop gradient fill. */
export interface CanvasGradientV1 {
  /** `linear` | `radial` */
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  /** Linear only: CSS degrees (90 = left to right); absent means 180 (top to bottom). */
  readonly angle?: number;
}

/**
 * Layer attributes shared by file nodes and editable elements. Layouts stay in absolute
 * Canvas coordinates; `parentId` only records frame/group membership and `layout.zIndex`
 * orders siblings that share the same parent.
 */
export interface CanvasLayerV1 {
  /** Frame or group element containing this layer; absent means the Canvas root. */
  readonly parentId?: string;
  readonly hidden?: boolean;
  readonly locked?: boolean;
  /** 0..1; absent means fully opaque. */
  readonly opacity?: number;
  /** Clockwise degrees around the layout center; absent means 0. */
  readonly rotation?: number;
  readonly name?: string;
  readonly shadow?: CanvasShadowV1;
  /** Layer blur radius; absent or 0 means sharp. */
  readonly blur?: number;
  /** File layers only: corner radius of an image or video. */
  readonly cornerRadius?: number;
  /** File layers only: `contain` (default) or `cover` (fill the box, crop the overflow). */
  readonly fit?: string;
}

export interface CanvasPointV1 {
  readonly x: number;
  readonly y: number;
}

const CANVAS_TEXT_ALIGNS = ['left', 'center', 'right'] as const;

export type CanvasTextAlignV1 = (typeof CANVAS_TEXT_ALIGNS)[number];

export function isCanvasTextAlign(value: unknown): value is CanvasTextAlignV1 {
  return typeof value === 'string' && (CANVAS_TEXT_ALIGNS as readonly string[]).includes(value);
}

export interface CanvasTextV1 {
  /** Rich text limited to text, line breaks and inline bold/italic/underline/color. */
  readonly html: string;
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly fontWeight?: number;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly color?: string;
  readonly align?: CanvasTextAlignV1;
  readonly lineHeight?: number;
  readonly letterSpacing?: number;
}

export interface CanvasShapeV1 {
  readonly fill?: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
  /** `solid` (default), `dashed`, or `dotted`. */
  readonly strokeStyle?: string;
  readonly cornerRadius?: number;
  /** Replaces fill when present. */
  readonly gradient?: CanvasGradientV1;
}

/** Endpoints are relative to the element layout's top-left corner. */
export interface CanvasLineV1 {
  readonly start: CanvasPointV1;
  readonly end: CanvasPointV1;
  readonly stroke?: string;
  readonly strokeWidth?: number;
  /** `straight` (default), `elbow`, or `curved`. */
  readonly routing?: string;
  /** Elbow split ratio in `[0, 1]` along the primary axis. */
  readonly bend?: number;
  /** Elbow first leg direction: `h` or `v`. */
  readonly elbowAxis?: string;
  /** Curved line quadratic Bezier control point, relative to the layout top-left corner. */
  readonly control?: CanvasPointV1;
  /** `solid` (default), `dashed`, or `dotted`. */
  readonly strokeStyle?: string;
}

/** Points are relative to the element layout's top-left corner. */
export interface CanvasPenV1 {
  readonly points: readonly CanvasPointV1[];
  readonly stroke?: string;
  readonly strokeWidth?: number;
}

export interface CanvasFrameV1 {
  readonly background?: string;
  /** Replaces background when present. */
  readonly gradient?: CanvasGradientV1;
}

const CANVAS_ELEMENT_TYPES = [
  'text',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'pen',
  'frame',
  'group',
] as const;

export type CanvasElementTypeV1 = (typeof CANVAS_ELEMENT_TYPES)[number];

export function isCanvasElementType(value: unknown): value is CanvasElementTypeV1 {
  return typeof value === 'string' && (CANVAS_ELEMENT_TYPES as readonly string[]).includes(value);
}

/**
 * One editable Canvas element. Only the payload matching `type` may be present: text
 * (required) for text, shape for rect/ellipse, line (required) for line/arrow, pen
 * (required) for pen and frame for frame. A group has no payload; its layout is the
 * bounding box of its children, maintained by the renderer.
 */
export interface CanvasElementV1 {
  readonly id: string;
  readonly type: CanvasElementTypeV1;
  readonly layout: CanvasLayoutV1;
  readonly layer?: CanvasLayerV1;
  readonly text?: CanvasTextV1;
  readonly shape?: CanvasShapeV1;
  readonly line?: CanvasLineV1;
  readonly pen?: CanvasPenV1;
  readonly frame?: CanvasFrameV1;
}

export interface CanvasFileNodeV1 {
  readonly id: string;
  readonly type: 'file_ref';
  readonly file: {
    readonly relativePath: string;
    readonly assetId?: string;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly sizeBytes?: number;
    readonly sha256?: string;
  };
  readonly layout: CanvasLayoutV1;
  readonly annotations: readonly CanvasImageAnnotationV1[];
  readonly layer?: CanvasLayerV1;
}

export interface CanvasDocumentV1 {
  readonly schemaVersion: 1;
  readonly canvasId: string;
  readonly sessionId: string;
  readonly changeSeq: number;
  readonly nodes: readonly CanvasFileNodeV1[];
  /** Editable elements; documents stored before elements existed read as an empty list. */
  readonly elements: readonly CanvasElementV1[];
  readonly updatedAtMs: number;
}

export type CanvasMutationV1 =
  | ({
      readonly kind: 'add_file';
      readonly nodeId: string;
      readonly layout: CanvasLayoutV1;
    } & (
      | { readonly relativePath: string; readonly assetId?: never }
      | { readonly assetId: string; readonly relativePath?: never }
    ))
  | {
      readonly kind: 'update_layout';
      readonly nodeId: string;
      readonly layout: CanvasLayoutV1;
    }
  | {
      readonly kind: 'remove_node';
      readonly nodeId: string;
    }
  | {
      readonly kind: 'add_annotation';
      readonly nodeId: string;
      readonly annotation: CanvasImageAnnotationV1;
    }
  | {
      readonly kind: 'update_annotation';
      readonly nodeId: string;
      readonly annotation: CanvasImageAnnotationV1;
    }
  | {
      readonly kind: 'remove_annotation';
      readonly nodeId: string;
      readonly annotationId: string;
    }
  | {
      /** `element.id` must equal `nodeId` and be unused by file nodes and elements. */
      readonly kind: 'add_element';
      readonly nodeId: string;
      readonly element: CanvasElementV1;
    }
  | {
      /** Replaces the whole existing element; its type may not change. */
      readonly kind: 'update_element';
      readonly nodeId: string;
      readonly element: CanvasElementV1;
    }
  | {
      /** File nodes only; an absent layer clears it. Elements change layers via update_element. */
      readonly kind: 'update_layer';
      readonly nodeId: string;
      readonly layer?: CanvasLayerV1;
    };

export interface CanvasOperationV1 {
  readonly schemaVersion: 1;
  readonly operationId: string;
  /** Missing for clients that predate the HTML limit and treat any 409 as a failed save. */
  readonly htmlFileLimit?: number;
  readonly mutations: readonly CanvasMutationV1[];
}

export interface CanvasApplyResultV1 {
  readonly operationId: string;
  readonly document: CanvasDocumentV1;
}

export type CanvasFileTargetV1 =
  | {
      readonly id: string;
      readonly kind: 'workspace';
      readonly relativePath: string;
    }
  | {
      readonly id: string;
      readonly kind: 'asset';
      readonly assetId: string;
    }
  | {
      readonly id: string;
      readonly kind: 'session_deliverable';
      readonly existingOnly?: true;
      readonly sourcePath: string;
    }
  | {
      readonly id: string;
      readonly kind: 'external_file';
      readonly existingOnly?: true;
      readonly sourcePath: string;
    };

export interface PreparedCanvasFileV1 {
  readonly id: string;
  readonly relativePath: string;
  readonly assetId?: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
}

export type CanvasServiceErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'WORKSPACE_UNAVAILABLE'
  | 'INVALID_OPERATION'
  | 'INVALID_FILE_REFERENCE'
  | 'FILE_ALREADY_ON_CANVAS'
  | 'CANVAS_HTML_FILE_LIMIT'
  | 'NODE_ALREADY_EXISTS'
  | 'NODE_NOT_FOUND'
  | 'OPERATION_ID_REUSED'
  | 'PERSISTENCE_FAILED'
  | 'UNSUPPORTED_MEDIA'
  | 'AUTH_REQUIRED'
  /** The account is on hold; the server-side image tools are unavailable. */
  | typeof ACCOUNT_ON_HOLD_CODE
  | 'PAYMENT_REQUIRED'
  | 'UPSTREAM_FAILED';

export class CanvasServiceError extends Error {
  constructor(
    readonly code: CanvasServiceErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'CanvasServiceError';
  }
}

interface CanvasSessionReader {
  get(sessionId: string): Promise<SessionRecord | undefined>;
}

export interface CanvasAssetResolution {
  readonly assetId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly absolutePath: string;
}

interface CanvasAssetReader {
  importDeliverable(input: {
    readonly sessionId: string;
    readonly path: string;
  }): Promise<CanvasAssetResolution | undefined>;
  findExisting?(input: {
    readonly sessionId: string;
    readonly path: string;
    readonly kind: 'session_deliverable' | 'external_file';
  }): Promise<string | undefined>;
  importExternal(input: {
    readonly sessionId: string;
    readonly path: string;
  }): Promise<CanvasAssetResolution | undefined>;
  resolve(input: {
    readonly sessionId: string;
    readonly assetId: string;
  }): Promise<CanvasAssetResolution | undefined>;
  /** {@link resolve} for many ids at once, such as every node of a document; misses are absent. */
  resolveMany(input: {
    readonly sessionId: string;
    readonly assetIds: readonly string[];
  }): Promise<ReadonlyMap<string, CanvasAssetResolution>>;
  /** Adopts a file produced for this Session (the caller owns and later removes `path`). */
  importGenerated(input: {
    readonly sessionId: string;
    readonly path: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly generatedBy: CanvasImageToolProducer;
  }): Promise<CanvasAssetResolution>;
}

/** Asset provenance recorded for files produced by a Canvas cloud image tool. */
export type CanvasImageToolProducer = 'canvas-remove-background' | 'canvas-enhance-image';

interface CanvasImageToolInput {
  readonly sourcePath: string;
  readonly fileName: string;
  readonly mimeType: string;
  /** Local destination for the result; the port must leave a file here on success. */
  readonly outputPath: string;
  readonly signal?: AbortSignal;
}

export interface CanvasImageToolResult {
  readonly width?: number;
  readonly height?: number;
  /** Result MIME type reported by the cloud tool, when it reports one. */
  readonly mimeType?: string;
}

/**
 * Cloud image-tool port. Failures MUST surface as CanvasServiceError with
 * AUTH_REQUIRED, UNSUPPORTED_MEDIA, PAYMENT_REQUIRED or UPSTREAM_FAILED and a
 * displayable message.
 */
export interface CanvasImageTools {
  /** Writes a transparent PNG to `outputPath`. */
  removeBackground(input: CanvasImageToolInput): Promise<CanvasImageToolResult>;
  /** Writes a 2x upscaled image in the source format to `outputPath`. */
  enhance(input: CanvasImageToolInput): Promise<CanvasImageToolResult>;
}

export interface CanvasServiceOptions {
  readonly db: AppDb;
  readonly sessions: CanvasSessionReader;
  readonly assets: CanvasAssetReader;
  readonly imageTools: CanvasImageTools;
  readonly nowMs?: () => number;
}

export interface ProcessedCanvasImageV1 {
  readonly file: PreparedCanvasFileV1;
  readonly width?: number;
  readonly height?: number;
}

interface CanvasImageToolRequest {
  readonly sessionId: string;
  readonly nodeId: string;
  readonly signal?: AbortSignal;
}

export interface CanvasService {
  read(input: { readonly sessionId: string }): Promise<CanvasDocumentV1>;
  prepareFiles(input: {
    readonly sessionId: string;
    readonly targets: readonly CanvasFileTargetV1[];
  }): Promise<readonly PreparedCanvasFileV1[]>;
  apply(input: {
    readonly sessionId: string;
    readonly operation: CanvasOperationV1;
  }): Promise<CanvasApplyResultV1>;
  /**
   * Removes the background of one image node and registers the transparent PNG as a
   * new Session asset. The original node and file stay untouched.
   */
  removeImageBackground(input: CanvasImageToolRequest): Promise<ProcessedCanvasImageV1>;
  /**
   * Upscales one image node 2x and registers the result (same format) as a new
   * Session asset. The original node and file stay untouched.
   */
  enhanceImage(input: CanvasImageToolRequest): Promise<ProcessedCanvasImageV1>;
  deleteSession(sessionId: string): Promise<void>;
}

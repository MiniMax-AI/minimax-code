import { createHash } from 'node:crypto';

import type { LocalBrowserScreenshotPreprocessor } from '@mavis/agent-tools/desktop';
import {
  encodeRequestImageDetails,
  isImageDecodeDeferral,
  type EncodedRequestImageDetails,
} from '@mavis/context-manager';
import { parseImageDimensionsFromBytes } from '@mavis/shared/image-dimensions';

import type { BrowserScreenshotImageEncoding, BrowserUseServiceOptions } from '../contracts.js';

type BrowserGeneratedAssetRegistrar = BrowserUseServiceOptions['registerGeneratedAsset'];

const MAX_POST_ACTION_VISUAL_DEDUP_SESSIONS = 128;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Post-action images are supplemental evidence, so they stay below `requestMedia.image`. */
const POST_ACTION_SCREENSHOT_CEILING = {
  maxWidth: 1_280,
  maxHeight: 1_280,
  maxBase64Bytes: 1024 * 1024,
} as const satisfies BrowserScreenshotImageEncoding;

export interface BrowserScreenshotPreprocessor extends LocalBrowserScreenshotPreprocessor {
  clearSession(sessionId: string): void;
  clear(): void;
}

/**
 * Browser actions take CSS coordinates, while HiDPI captures (`cssWidth` /
 * `cssHeight` smaller than the captured bitmap) arrive in device pixels.
 *
 * Both explicit and post-action screenshots encode the model-visible image to
 * CSS logical dimensions (bounded by `requestMedia.image`, and by
 * `POST_ACTION_SCREENSHOT_CEILING` for post-action visuals) before the tool
 * result text is serialized, so `width`/`height` always match the attached
 * image and 1x CSS captures need no coordinate multiplier. Explicit screenshots
 * still register the full-resolution captured asset for `userDelivery`.
 */
export function createBrowserScreenshotPreprocessor(options: {
  readonly getImageEncoding: () => BrowserScreenshotImageEncoding;
  readonly registerGeneratedAsset: BrowserGeneratedAssetRegistrar;
}): BrowserScreenshotPreprocessor {
  const lastPostActionFingerprintBySession = new Map<string, string>();
  const preprocess: LocalBrowserScreenshotPreprocessor = async (
    result,
    ctx,
    signal,
    preprocessOptions,
  ) => {
    throwIfAborted(signal);
    const screenshot = readScreenshot(result);
    if (!screenshot) return result;

    if (preprocessOptions?.purpose === 'post-action') {
      const budget = postActionEncoding(options.getImageEncoding());
      const prepared = await prepareScreenshot(screenshot, budget, { includeVisualBudget: true });
      throwIfAborted(signal);
      // Script captures are deliberate observations, including unchanged frames.
      if (preprocessOptions.action === 'run_script') return prepared.result;
      return preprocessPostActionScreenshot(
        prepared,
        ctx.sessionId,
        lastPostActionFingerprintBySession,
      );
    }
    const prepared = await prepareScreenshot(screenshot, options.getImageEncoding());
    throwIfAborted(signal);
    return registerExplicitScreenshot(prepared, ctx, options.registerGeneratedAsset, signal);
  };
  return Object.assign(preprocess, {
    clearSession: (sessionId: string) => lastPostActionFingerprintBySession.delete(sessionId),
    clear: () => lastPostActionFingerprintBySession.clear(),
  });
}

interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

interface PreparedScreenshot {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly assetBytes: Buffer;
  readonly assetMimeType: string;
  readonly assetSize: ImageDimensions | undefined;
  readonly modelSize: ImageDimensions | undefined;
  readonly result: Readonly<Record<string, unknown>>;
}

function readScreenshot(result: unknown): Record<string, unknown> | undefined {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return undefined;
  const screenshot = result as Record<string, unknown>;
  return typeof screenshot.data === 'string' && screenshot.data.length > 0 ? screenshot : undefined;
}

function postActionEncoding(
  configured: BrowserScreenshotImageEncoding,
): BrowserScreenshotImageEncoding {
  return {
    maxWidth: Math.min(configured.maxWidth, POST_ACTION_SCREENSHOT_CEILING.maxWidth),
    maxHeight: Math.min(configured.maxHeight, POST_ACTION_SCREENSHOT_CEILING.maxHeight),
    maxBase64Bytes: Math.min(
      configured.maxBase64Bytes,
      POST_ACTION_SCREENSHOT_CEILING.maxBase64Bytes,
    ),
  };
}

function readCssDimensions(screenshot: Record<string, unknown>): ImageDimensions | undefined {
  const width = screenshot.cssWidth;
  const height = screenshot.cssHeight;
  if (
    typeof width === 'number' &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof height === 'number' &&
    Number.isFinite(height) &&
    height > 0
  ) {
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  }
  return undefined;
}

function formatCssDimensionNote(
  cssSize: ImageDimensions | undefined,
  displayedSize: ImageDimensions | undefined,
): string | undefined {
  if (!cssSize || !displayedSize) return undefined;
  if (displayedSize.width >= cssSize.width && displayedSize.height >= cssSize.height) {
    return undefined;
  }
  const scale = cssSize.width / displayedSize.width;
  return `[Image: original ${cssSize.width}x${cssSize.height}, displayed at ${displayedSize.width}x${displayedSize.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}

function clampEncodingToCss(
  encoding: BrowserScreenshotImageEncoding,
  cssSize: ImageDimensions | undefined,
): BrowserScreenshotImageEncoding {
  if (!cssSize) return encoding;
  return {
    maxWidth: Math.min(encoding.maxWidth, cssSize.width),
    maxHeight: Math.min(encoding.maxHeight, cssSize.height),
    maxBase64Bytes: encoding.maxBase64Bytes,
  };
}

function sanitizeScreenshotFields(screenshot: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...screenshot };
  delete rest.cssWidth;
  delete rest.cssHeight;
  delete rest.dimensionNote;
  return rest;
}

async function prepareScreenshot(
  screenshot: Record<string, unknown> & { readonly data?: unknown },
  encoding: BrowserScreenshotImageEncoding,
  options?: { readonly includeVisualBudget?: boolean },
): Promise<PreparedScreenshot> {
  const captured = Buffer.from(screenshot.data as string, 'base64');
  const capturedMime = screenshotMimeType(captured);
  if (!capturedMime) {
    throw new Error(
      'BROWSER_SCREENSHOT_PREPROCESS_FAILED: Browser screenshot is not a PNG, JPEG, or WebP image',
    );
  }
  const capturedSize = parseImageDimensionsFromBytes(captured);
  const cssSize = readCssDimensions(screenshot) ?? capturedSize;
  const targetEncoding = clampEncodingToCss(encoding, cssSize);
  const encoded = usableEncoding(
    await encodeRequestImageDetails(captured, capturedMime, targetEncoding),
  );
  const bytes = encoded ? Buffer.from(encoded.image.data, 'base64') : captured;
  const mimeType = encoded?.image.mimeType ?? capturedMime;
  const size = encoded ? { width: encoded.width, height: encoded.height } : capturedSize;
  // Only emit a coordinate note when the model-bound image was shrunk below CSS
  // coordinates (e.g. a tall fullPage capture); a HiDPI capture scaled down to
  // 1x CSS pixels is already 1:1 with Browser click/clip coordinates.
  const dimensionNote = encoded ? formatCssDimensionNote(cssSize, size) : undefined;
  return {
    bytes,
    mimeType,
    assetBytes: captured,
    assetMimeType: capturedMime,
    assetSize: capturedSize,
    modelSize: size,
    result: {
      ...sanitizeScreenshotFields(screenshot),
      format: mimeType.slice('image/'.length),
      ...(size ? { width: size.width, height: size.height } : {}),
      bytes: bytes.byteLength,
      data: bytes.toString('base64'),
      ...(dimensionNote ? { dimensionNote } : {}),
      ...(options?.includeVisualBudget ? { visualBudget: encoding } : {}),
    },
  };
}

/** An undecodable or deferred capture stays as is; the host encoder handles it in the tool result. */
function usableEncoding(
  result: Awaited<ReturnType<typeof encodeRequestImageDetails>> | undefined,
): EncodedRequestImageDetails | undefined {
  return result === 'undecodable' || isImageDecodeDeferral(result) ? undefined : result;
}

function screenshotMimeType(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | undefined {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

function preprocessPostActionScreenshot(
  prepared: PreparedScreenshot,
  sessionId: string,
  fingerprints: Map<string, string>,
): Readonly<Record<string, unknown>> {
  const fingerprint = createHash('sha256').update(prepared.bytes).digest('hex');
  if (fingerprints.get(sessionId) === fingerprint) {
    const metadata: Record<string, unknown> = { ...prepared.result };
    delete metadata.data;
    return { ...metadata, deduplicated: true };
  }
  fingerprints.set(sessionId, fingerprint);
  trimOldestEntries(fingerprints);
  return prepared.result;
}

async function registerExplicitScreenshot(
  prepared: PreparedScreenshot,
  ctx: { readonly sessionId: string; readonly turnId: string },
  registerGeneratedAsset: BrowserGeneratedAssetRegistrar,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, unknown>>> {
  try {
    const asset = await registerGeneratedAsset({
      fileName: `browser-screenshot.${screenshotExtension(prepared.assetMimeType)}`,
      mimeType: prepared.assetMimeType,
      kind: 'image',
      sourceKind: 'generated',
      dataUrl: `data:${prepared.assetMimeType};base64,${prepared.assetBytes.toString('base64')}`,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      generatedBy: 'browser_screenshot',
    });
    throwIfAborted(signal);
    const hiDpiAssetDimensions =
      prepared.assetSize &&
      prepared.modelSize &&
      (prepared.assetSize.width !== prepared.modelSize.width ||
        prepared.assetSize.height !== prepared.modelSize.height)
        ? {
            fileWidth: prepared.assetSize.width,
            fileHeight: prepared.assetSize.height,
          }
        : {};
    return {
      ...prepared.result,
      userDelivery: {
        available: true,
        requiresExplicitUserRequest: true,
        assetId: asset.assetId,
        filePath: asset.absolutePath,
        fileName: asset.fileName,
        mimeType: asset.mimeType,
        bytes: asset.bytes,
        ...hiDpiAssetDimensions,
        mediaMarkup: `<media src="${escapeMediaAttribute(asset.absolutePath)}" caption="Browser screenshot" />`,
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      ...prepared.result,
      userDelivery: {
        available: false,
        requiresExplicitUserRequest: true,
        code: 'SCREENSHOT_ASSET_WRITE_FAILED',
      },
    };
  }
}

function screenshotExtension(mimeType: string): string {
  return mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length);
}

function trimOldestEntries(values: Map<string, string>): void {
  while (values.size > MAX_POST_ACTION_VISUAL_DEDUP_SESSIONS) {
    const oldest = values.keys().next().value;
    if (typeof oldest !== 'string') return;
    values.delete(oldest);
  }
}

function escapeMediaAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Operation aborted');
}

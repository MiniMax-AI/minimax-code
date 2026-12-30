import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  asNumber,
  asString,
  isRecord,
  type BrowserSessionState as SessionState,
  type PageSummary,
} from './browser-state.js';
import { browserOperationInterruptionCode } from './operation-timeout.js';

const DOWNLOAD_DETECTION_TIMEOUT_MS = 500;
// Downloads are provider-owned background work. Keep click latency bounded
// while returning an explicit in-progress observation that prevents a model
// from clicking the download control again.
const DOWNLOAD_COMPLETION_TIMEOUT_MS = 5_000;
const MAX_DOWNLOAD_COMPLETION_TIMEOUT_MS = 120_000;
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
/** The tallest full-page capture, in CSS px; a taller page is cut there and the result says so. */
const FULL_PAGE_MAX_HEIGHT_PX = 16_384;
/**
 * A full-page capture's own deadline, longer than the command budget (15 s). A 16k px JPEG at one
 * pixel per CSS px takes 0.3-0.6 s over the Chrome extension (a PNG took 5-6 s at 12k px and over
 * 20 s at 36k px); the deadline bounds a renderer that does not paint.
 */
const FULL_PAGE_CAPTURE_TIMEOUT_MS = 30_000;
const FULL_PAGE_JPEG_QUALITY = 75;
/**
 * A full page whose JPEG is over the byte budget is taken once more at this quality (a busy 16k px
 * page at q75 is about 2 MB; a capture costs well under a second).
 */
const OVER_BUDGET_FULL_PAGE_JPEG_QUALITY = 45;
/** JPEG quality for a viewport or clip whose PNG is over the byte budget. */
const OVER_BUDGET_JPEG_QUALITY = 60;
/** Budget for reading and clearing the viewport after an interrupted full-page capture. */
const VIEWPORT_CHECK_TIMEOUT_MS = 2_000;
/** Time an action keeps for its own steps after the full-page capture's deadline. */
const FULL_PAGE_ACTION_RESERVE_MS = 5_000;
/** The action deadline of a full-page screenshot: the page read, then the capture's own deadline. */
export const FULL_PAGE_SCREENSHOT_ACTION_TIMEOUT_MS =
  FULL_PAGE_CAPTURE_TIMEOUT_MS + FULL_PAGE_ACTION_RESERVE_MS;

export interface BrowserDownloadObservation {
  guid: string;
  state: 'inProgress' | 'completed' | 'canceled';
  /** `timeout` means the download started but completion was not observed in time. */
  observation?: 'timeout';
  url?: string;
  fileName?: string;
  filePath?: string;
  receivedBytes?: number;
  totalBytes?: number;
}

type ScreenshotParams = {
  format: 'png' | 'jpeg';
  quality?: number;
  captureBeyondViewport: boolean;
  optimizeForSpeed?: boolean;
  clip?: Record<string, number>;
};

/**
 * Browser Core's CDP screenshot. A viewport or clip is a PNG unless that is over the byte budget
 * (then JPEG; a page whose viewport PNG was over it once goes straight to JPEG). A full page is a
 * JPEG, at most FULL_PAGE_MAX_HEIGHT_PX tall, with its own deadline.
 */
export async function captureBrowserScreenshot(
  session: SessionState,
  input: Record<string, unknown>,
  readPageSummary: () => Promise<PageSummary>,
): Promise<unknown> {
  const scope = asString(input.scope, 'viewport');
  const filePath = asString(input.file_path) || undefined;
  if (scope === 'fullPage') {
    const page = await readPageSummary();
    if (page.pageWidth > page.viewport.width || page.pageHeight > page.viewport.height) {
      return captureFullPage(session, page, filePath);
    }
  }
  const clip =
    scope === 'clip' && isRecord(input.clip)
      ? {
          x: asNumber(input.clip.x),
          y: asNumber(input.clip.y),
          width: Math.max(1, asNumber(input.clip.width)),
          height: Math.max(1, asNumber(input.clip.height)),
          scale: 1,
        }
      : undefined;
  const viewport = clip === undefined;
  // `cssSize` is the captured area in CSS px: a HiDPI image is larger, and the result names both
  // sizes so coordinates read off the image can be scaled back to CSS px.
  let pngSize: { width: number; height: number } | undefined;
  if (!(viewport && session.viewportPngOverBudget)) {
    const png = await captureImage(
      session,
      { format: 'png', captureBeyondViewport: false, ...(clip ? { clip } : {}) },
      session.commandTimeoutMs,
    );
    if (png.byteLength <= MAX_SCREENSHOT_BYTES) {
      return browserScreenshotArtifact(png, {
        format: 'png',
        filePath,
        cssSize: clip ?? (await readPageSummary()).viewport,
      });
    }
    pngSize = imagePixelSize(png);
    if (viewport) session.viewportPngOverBudget = true;
  }
  const jpeg = await captureImage(
    session,
    {
      format: 'jpeg',
      quality: OVER_BUDGET_JPEG_QUALITY,
      captureBeyondViewport: false,
      ...(clip ? { clip } : {}),
    },
    session.commandTimeoutMs,
  );
  return browserScreenshotArtifact(jpeg, {
    format: 'jpeg',
    quality: OVER_BUDGET_JPEG_QUALITY,
    filePath,
    cssSize: clip ?? (await readPageSummary()).viewport,
    ...(pngSize ? { fallbackPixelSize: pngSize } : {}),
  });
}

async function captureFullPage(
  session: SessionState,
  page: PageSummary,
  filePath: string | undefined,
): Promise<unknown> {
  const width = Math.max(1, page.pageWidth);
  const height = Math.max(1, Math.min(page.pageHeight, FULL_PAGE_MAX_HEIGHT_PX));
  const remainingMs =
    session.actionDeadlineAt === undefined
      ? FULL_PAGE_CAPTURE_TIMEOUT_MS
      : session.actionDeadlineAt - Date.now() - 1_000;
  const deadline = Date.now() + Math.max(1, Math.min(FULL_PAGE_CAPTURE_TIMEOUT_MS, remainingMs));
  // One image pixel per CSS px: at device pixel ratio 2 a full page has four times the pixels,
  // which no reader of the image needs (it is scaled down before a model sees it).
  const pixelRatio = await session.transport
    .evaluate<number>('devicePixelRatio', {
      ...(session.commandSignal ? { signal: session.commandSignal } : {}),
      ...(session.commandTimeoutMs ? { timeoutMs: session.commandTimeoutMs } : {}),
      awaitPromise: false,
      userGesture: false,
    })
    .catch(() => 1);
  const scale = typeof pixelRatio === 'number' && pixelRatio > 1 ? 1 / pixelRatio : 1;
  const params = {
    format: 'jpeg',
    optimizeForSpeed: true,
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width, height, scale },
  } as const;
  let quality = FULL_PAGE_JPEG_QUALITY;
  let image: Buffer;
  try {
    image = await captureImage(session, { ...params, quality }, Math.max(1, deadline - Date.now()));
    if (image.byteLength > MAX_SCREENSHOT_BYTES) {
      quality = OVER_BUDGET_FULL_PAGE_JPEG_QUALITY;
      image = await captureImage(
        session,
        { ...params, quality },
        Math.max(1, deadline - Date.now()),
      );
    }
  } catch (error) {
    const stuck = await clearEnlargedViewport(session, page.viewport.height);
    if (stuck && error instanceof Error) error.message = `${error.message} ${stuck}`;
    throw error;
  }
  return browserScreenshotArtifact(image, {
    format: 'jpeg',
    quality,
    filePath,
    extra:
      height < page.pageHeight
        ? {
            truncated: true,
            capturedHeight: height,
            pageHeight: page.pageHeight,
            note: `The page is ${page.pageHeight}px tall; this capture shows its top ${height}px. Scroll and take a viewport screenshot for the rest.`,
          }
        : undefined,
  });
}

async function captureImage(
  session: SessionState,
  params: ScreenshotParams,
  timeoutMs: number | undefined,
): Promise<Buffer> {
  const result = await session.transport.send<{ data?: string }>(
    'Page.captureScreenshot',
    params,
    session.commandSessionId,
    {
      ...(session.commandSignal ? { signal: session.commandSignal } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    },
  );
  if (!result.data) throw new Error('SCREENSHOT_EMPTY');
  return Buffer.from(result.data, 'base64');
}

/**
 * A full-page capture that was cut off can leave the page laid out at the capture's size (seen
 * over the Chrome extension when the debugger detached mid-capture): every later capture then
 * hangs. Clear the override; a page that stays enlarged is reported, not reloaded.
 */
async function clearEnlargedViewport(
  session: SessionState,
  viewportHeight: number,
): Promise<string | undefined> {
  const options = { timeoutMs: VIEWPORT_CHECK_TIMEOUT_MS };
  const read = { ...options, awaitPromise: false, userGesture: false };
  try {
    if ((await session.transport.evaluate<number>('innerHeight', read)) <= viewportHeight + 1) {
      return undefined;
    }
    await session.transport.send(
      'Emulation.clearDeviceMetricsOverride',
      undefined,
      undefined,
      options,
    );
    const after = await session.transport.evaluate<number>('innerHeight', read);
    if (after <= viewportHeight + 1) return undefined;
    return `The page is still laid out ${after}px tall after the interrupted full-page capture (its viewport is ${viewportHeight}px), so screenshots of it may hang: reload the page before taking another one.`;
  } catch {
    return undefined;
  }
}

/**
 * A screenshot that missed its deadline. Not a connection interruption: a capture never writes,
 * so Browser Core keeps the connection and drops the late image instead of resetting.
 */
export function screenshotTimeoutError(error: unknown): Error | undefined {
  if (browserOperationInterruptionCode(error) !== 'BROWSER_OPERATION_TIMEOUT') return undefined;
  const message = error instanceof Error ? error.message : String(error);
  // Electron compiles browser-core against ES2020, which has no Error options argument.
  return Object.assign(
    new Error(
      `SCREENSHOT_TIMEOUT: The screenshot did not finish in time (${message.replace(/^[A-Z][A-Z0-9_]+:\s*/u, '')}); the page is unchanged. Retry once, or read the page instead.`,
    ),
    { cause: error },
  );
}

/**
 * The screenshot result of an encoded image: its pixel size, and the image itself up to the byte
 * budget (larger images are only written to `filePath`). With `cssSize`, an image larger than the
 * captured CSS area (HiDPI) also reports `cssWidth`/`cssHeight`.
 */
export async function browserScreenshotArtifact(
  image: Buffer,
  options: {
    format: 'png' | 'jpeg';
    quality?: number | undefined;
    filePath?: string | undefined;
    extra?: Record<string, unknown> | undefined;
    cssSize?: { readonly width: number; readonly height: number } | undefined;
    /** The pixel size to report when the image header carries none. */
    fallbackPixelSize?: { readonly width: number; readonly height: number } | undefined;
  },
): Promise<Record<string, unknown>> {
  const cssSize = options.cssSize
    ? {
        width: Math.max(1, Math.round(options.cssSize.width)),
        height: Math.max(1, Math.round(options.cssSize.height)),
      }
    : undefined;
  const size = imagePixelSize(image) ?? options.fallbackPixelSize ?? cssSize;
  const hasHiDpiScale =
    size !== undefined &&
    cssSize !== undefined &&
    (size.width > cssSize.width || size.height > cssSize.height);
  if (options.filePath) {
    await mkdir(path.dirname(options.filePath), { recursive: true }).catch(() => undefined);
    await writeFile(options.filePath, image);
  }
  return {
    success: true,
    format: options.format,
    ...(size ? { width: size.width, height: size.height } : {}),
    ...(hasHiDpiScale ? { cssWidth: cssSize.width, cssHeight: cssSize.height } : {}),
    bytes: image.byteLength,
    ...(image.byteLength <= MAX_SCREENSHOT_BYTES
      ? { data: image.toString('base64') }
      : { dataOmitted: true }),
    ...(options.quality === undefined ? {} : { quality: options.quality }),
    ...(options.filePath ? { file_path: options.filePath } : {}),
    ...options.extra,
  };
}

const PNG_SIGNATURE = Buffer.from('\x89PNG\r\n\x1a\n', 'binary');

/** Pixel size from a PNG header or a JPEG start-of-frame segment. */
function imagePixelSize(image: Buffer): { width: number; height: number } | undefined {
  if (image.length >= 24 && image.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  }
  if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 9 < image.length) {
    if (image[offset] !== 0xff) return undefined;
    const marker = image[offset + 1] as number;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const length = image.readUInt16BE(offset + 2);
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: image.readUInt16BE(offset + 5), width: image.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}

/**
 * Observe provider-owned download events without touching host clipboard or personal files.
 * `detectionCutoff` ends the wait for a download to begin early, when nothing began by then: the
 * caller knows its action started no main-frame load that could still turn into one.
 */
export function observeBrowserDownload(
  session: SessionState,
  options: {
    completionTimeoutMs?: number;
    signal?: AbortSignal;
    detectionCutoff?: Promise<void>;
  } = {},
): Promise<BrowserDownloadObservation | undefined> {
  if (!session.transport.downloadDirectory && !session.transport.reportsDownloadEvents) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    let observation: BrowserDownloadObservation | undefined;
    let finished = false;
    let completionTimer: ReturnType<typeof setTimeout> | undefined;
    const requestedCompletionTimeoutMs =
      typeof options.completionTimeoutMs === 'number' &&
      Number.isFinite(options.completionTimeoutMs) &&
      options.completionTimeoutMs > 0
        ? Math.floor(options.completionTimeoutMs)
        : DOWNLOAD_COMPLETION_TIMEOUT_MS;
    const completionTimeoutMs = Math.max(
      DOWNLOAD_DETECTION_TIMEOUT_MS,
      Math.min(MAX_DOWNLOAD_COMPLETION_TIMEOUT_MS, requestedCompletionTimeoutMs),
    );
    const detectionTimer = setTimeout(() => finish(observation), DOWNLOAD_DETECTION_TIMEOUT_MS);
    detectionTimer.unref?.();
    void options.detectionCutoff?.then(() => {
      if (!observation) finish(undefined);
    });
    const unsubscribe = session.transport.onEvent((event) => {
      if (
        (event.method === 'Browser.downloadWillBegin' ||
          event.method === 'Page.downloadWillBegin') &&
        isRecord(event.params)
      ) {
        const guid = asString(event.params.guid);
        if (!guid) return;
        const fileName = safeDownloadFileName(asString(event.params.suggestedFilename));
        observation = {
          guid,
          state: 'inProgress',
          url: asString(event.params.url) || undefined,
          ...(fileName ? { fileName } : {}),
          ...(fileName && session.transport.downloadDirectory
            ? { filePath: path.join(session.transport.downloadDirectory, fileName) }
            : {}),
        };
        if (detectionTimer) clearTimeout(detectionTimer);
        completionTimer = setTimeout(
          () =>
            finish(
              observation
                ? { ...observation, state: 'inProgress', observation: 'timeout' }
                : undefined,
            ),
          completionTimeoutMs,
        );
        completionTimer.unref?.();
        return;
      }
      if (event.method !== 'Browser.downloadProgress' && event.method !== 'Page.downloadProgress') {
        return;
      }
      if (!isRecord(event.params)) return;
      const guid = asString(event.params.guid);
      if (!observation || guid !== observation.guid) return;
      const state = event.params.state;
      if (state !== 'inProgress' && state !== 'completed' && state !== 'canceled') return;
      const receivedBytes = finiteNumber(event.params.receivedBytes);
      const totalBytes = finiteNumber(event.params.totalBytes);
      observation = {
        ...observation,
        state,
        ...(receivedBytes !== undefined ? { receivedBytes } : {}),
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        ...(typeof event.params.filePath === 'string' ? { filePath: event.params.filePath } : {}),
      };
      if (state === 'completed' || state === 'canceled') finish(observation);
    });

    function finish(value: BrowserDownloadObservation | undefined): void {
      if (finished) return;
      finished = true;
      if (detectionTimer) clearTimeout(detectionTimer);
      if (completionTimer) clearTimeout(completionTimer);
      options.signal?.removeEventListener('abort', onAbort);
      unsubscribe();
      resolve(value);
    }

    const onAbort = (): void => {
      finish(observation);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
}

function safeDownloadFileName(value: string): string | undefined {
  if (!value) return undefined;
  const fileName = path.basename(value).trim();
  return fileName && fileName !== '.' && fileName !== '..' ? fileName : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

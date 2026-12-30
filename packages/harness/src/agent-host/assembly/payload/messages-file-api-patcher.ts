/**
 * V2-owned Messages File API final-payload patcher.
 * Keep upload, cache-key, traversal and per-block fail-open behavior aligned
 * with the v1 and cloud-runtime functional twins.
 */

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import type { Api, Model } from '@earendil-works/pi-ai';

/**
 * Default local cache lifetime of an uploaded `mm_file://` file_id.
 * MiniMax Open Platform keeps uploaded files for 7 days; reuse them for 7 days
 * minus one hour so a cached reference is never sent after the server-side
 * record expires.
 */
export const DEFAULT_FILE_API_TTL_SEC = 7 * 24 * 60 * 60 - 60 * 60;

interface FileApiUploadCacheEntry {
  readonly fileId: string;
  readonly expiresAtMs: number;
}

export interface FileApiUploadKey {
  readonly contentHash: string;
  readonly endpointHash: string;
  readonly callerIdentityHash: string;
  readonly ttlSec: number;
}

interface FileApiUploadRecord extends FileApiUploadKey, FileApiUploadCacheEntry {}

export interface FileApiUploadStore {
  get(
    cacheKey: string,
    key: FileApiUploadKey,
  ): FileApiUploadCacheEntry | undefined | Promise<FileApiUploadCacheEntry | undefined>;
  set(
    cacheKey: string,
    entry: FileApiUploadCacheEntry,
    record: FileApiUploadRecord,
  ): void | Promise<void>;
}

export interface FileApiUploadStoreSource {
  forSession(sessionId: string): FileApiUploadStore;
}

export interface MessagesFileApiPatcherLogger {
  info?(fields: Readonly<Record<string, unknown>>, message: string): void;
  warn?(fields: Readonly<Record<string, unknown>>, message: string): void;
}

interface EndpointTransportState {
  congested: boolean;
  soloTimeoutFailures: number;
  cooldownUntilMs: number;
}

export interface MessagesFileApiPatcherOptions {
  readonly uploadEndpoint: string;
  readonly refScheme: string;
  readonly gatewayHeaders: Readonly<Record<string, string>>;
  readonly callerIdentityHash: string;
  readonly ttlSec: number;
  readonly store: FileApiUploadStore;
  readonly uploadTimeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly maxPassDurationMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
  readonly logger?: MessagesFileApiPatcherLogger;
}

interface Base64MediaSource {
  readonly type: 'base64';
  readonly media_type: string;
  readonly data: string;
}

interface MediaTarget {
  readonly block: Record<string, unknown>;
  readonly source: Base64MediaSource;
  readonly blockIndex: number;
  readonly purpose: 'image_understanding' | 'video_understanding';
  readonly videoMimeFallback: boolean;
}

interface UncachedMediaGroup {
  readonly cacheKey: string;
  readonly recordKey: FileApiUploadKey;
  readonly representative: MediaTarget;
  readonly targets: MediaTarget[];
}

interface TrackedUploadHandle {
  readonly promise: Promise<string>;
  markConcurrentPeer(): void;
  wasSolo(): boolean;
  wasBudgetCapped(): boolean;
}

interface FileApiPatcherRuntime {
  readonly options: MessagesFileApiPatcherOptions;
  readonly fetchImpl: typeof fetch;
  readonly nowMs: () => number;
  readonly ttlSec: number;
  readonly explicitUploadTimeoutMs: number | undefined;
  readonly maxConcurrency: number;
  readonly explicitMaxPassDurationMs: number | undefined;
  readonly endpointHash: string;
  readonly endpointForLog: string;
  readonly endpointState: EndpointTransportState;
  readonly inFlight: Map<string, TrackedUploadHandle>;
}

const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
const SMALL_MEDIA_MAX_ADAPTIVE_TIMEOUT_MS = 90_000;
const MAX_ADAPTIVE_UPLOAD_TIMEOUT_MS = 10 * 60_000;
const SLOW_UPLINK_FLOOR_BYTES_PER_SEC = 8 * 1024;
const LARGE_MEDIA_UPLINK_FLOOR_BYTES_PER_SEC = 96 * 1024;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_PASS_DURATION_MS = 90_000;
const FAST_UPLOAD_RECOVERY_MS = 10_000;
const SOLO_TIMEOUT_COOLDOWN_BASE_MS = 30_000;
const SOLO_TIMEOUT_COOLDOWN_MAX_MS = 120_000;
const LOCAL_UPLOAD_TIMEOUT = Symbol('mavis.fileApiLocalUploadTimeout');

class FileApiUploadError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly apiStatusCode?: number | string,
  ) {
    super(message);
    this.name = 'FileApiUploadError';
  }
}

function buildFileApiUploadCacheKey(input: FileApiUploadKey): string {
  return `${input.contentHash}:${input.endpointHash}:${input.callerIdentityHash}:${input.ttlSec}`;
}

export function buildMessagesFileApiPatcher(options: MessagesFileApiPatcherOptions) {
  const endpointHash = sha256(options.uploadEndpoint);
  const explicitUploadTimeoutMs = positiveFiniteNumber(options.uploadTimeoutMs);
  const runtime: FileApiPatcherRuntime = {
    options,
    fetchImpl: options.fetchImpl ?? fetch,
    nowMs: options.nowMs ?? Date.now,
    ttlSec:
      Number.isFinite(options.ttlSec) && options.ttlSec >= 0
        ? options.ttlSec
        : DEFAULT_FILE_API_TTL_SEC,
    explicitUploadTimeoutMs,
    maxConcurrency: Math.max(
      1,
      Math.floor(positiveFiniteNumber(options.maxConcurrency) ?? DEFAULT_MAX_CONCURRENCY),
    ),
    explicitMaxPassDurationMs: positiveFiniteNumber(options.maxPassDurationMs),
    endpointHash,
    endpointForLog: redactEndpointForLog(options.uploadEndpoint),
    endpointState: { congested: false, soloTimeoutFailures: 0, cooldownUntilMs: 0 },
    inFlight: new Map(),
  };

  return async function patchMessagesFileApiBlocks(
    payload: unknown,
    model: Model<Api>,
  ): Promise<unknown | undefined> {
    if (!canPatchMessagesPayload(options.signal, model, payload)) return undefined;
    const targets = collectMediaTargets(payload.messages);
    if (targets.length === 0) return undefined;

    let mutated = false;
    let convertedCount = 0;
    const applyFileId = (target: MediaTarget, fileId: string): void => {
      target.block.source = { type: 'url', url: `${options.refScheme}${fileId}` };
      mutated = true;
      convertedCount += 1;
    };

    const uncachedGroups = await collectUncachedGroups(runtime, targets, applyFileId);
    if (shouldRunUncachedUploads(runtime, uncachedGroups.length)) {
      await uploadUncachedGroups(runtime, uncachedGroups, applyFileId);
    }

    logConversionSummary(runtime, targets, convertedCount);
    return mutated ? payload : undefined;
  };
}

function canPatchMessagesPayload(
  signal: AbortSignal | undefined,
  model: Model<Api>,
  payload: unknown,
): payload is { messages: Array<{ content?: unknown[] } | null> } {
  return !signal?.aborted && model.api === 'anthropic-messages' && isMessagesPayload(payload);
}

function shouldRunUncachedUploads(runtime: FileApiPatcherRuntime, groupCount: number): boolean {
  return (
    groupCount > 0 &&
    !runtime.options.signal?.aborted &&
    runtime.nowMs() >= runtime.endpointState.cooldownUntilMs
  );
}

async function collectUncachedGroups(
  runtime: FileApiPatcherRuntime,
  targets: readonly MediaTarget[],
  applyFileId: (target: MediaTarget, fileId: string) => void,
): Promise<UncachedMediaGroup[]> {
  const groups = new Map<string, UncachedMediaGroup>();
  for (const target of targets) {
    const recordKey: FileApiUploadKey = {
      contentHash: hashMediaIdentity(target),
      endpointHash: runtime.endpointHash,
      callerIdentityHash: runtime.options.callerIdentityHash,
      ttlSec: runtime.ttlSec,
    };
    const cacheKey = buildFileApiUploadCacheKey(recordKey);
    const cached = await readCachedFileId(runtime, target, cacheKey, recordKey);
    if (cached) {
      applyFileId(target, cached);
      continue;
    }
    if (runtime.options.signal?.aborted) break;
    addTargetToGroup(groups, cacheKey, recordKey, target);
  }
  return [...groups.values()];
}

function addTargetToGroup(
  groups: Map<string, UncachedMediaGroup>,
  cacheKey: string,
  recordKey: FileApiUploadKey,
  target: MediaTarget,
): void {
  const existing = groups.get(cacheKey);
  if (existing) {
    existing.targets.push(target);
    return;
  }
  groups.set(cacheKey, {
    cacheKey,
    recordKey,
    representative: target,
    targets: [target],
  });
}

interface UploadPassState {
  readonly runtime: FileApiPatcherRuntime;
  readonly groups: readonly UncachedMediaGroup[];
  readonly applyFileId: (target: MediaTarget, fileId: string) => void;
  readonly passStartedAtMs: number;
  readonly maxPassDurationMs: number;
  nextIndex: number;
  stopFurtherUploads: boolean;
  uploadedAnyInPass: boolean;
}

async function uploadUncachedGroups(
  runtime: FileApiPatcherRuntime,
  groups: readonly UncachedMediaGroup[],
  applyFileId: (target: MediaTarget, fileId: string) => void,
): Promise<void> {
  const state: UploadPassState = {
    runtime,
    groups,
    applyFileId,
    passStartedAtMs: runtime.nowMs(),
    maxPassDurationMs: resolvePassDurationMs(runtime, groups),
    nextIndex: 0,
    stopFurtherUploads: false,
    uploadedAnyInPass: false,
  };
  const workerCount = Math.min(
    groups.length,
    runtime.endpointState.congested ? 1 : runtime.maxConcurrency,
  );
  await Promise.all(
    Array.from({ length: workerCount }, (_, index) => runUploadWorker(state, index)),
  );
}

async function runUploadWorker(state: UploadPassState, workerIndex: number): Promise<void> {
  for (;;) {
    if (state.runtime.endpointState.congested) {
      if (workerIndex > 0) return;
      await waitForInFlightDrain(state.runtime);
    }
    const group = claimNextGroup(state.runtime, state.groups, state, workerIndex);
    if (!group) return;
    await executeGroupUpload(state.runtime, group, state, state.applyFileId);
  }
}

async function waitForInFlightDrain(runtime: FileApiPatcherRuntime): Promise<void> {
  while (runtime.inFlight.size > 0 && !runtime.options.signal?.aborted) {
    await Promise.allSettled([...runtime.inFlight.values()].map((item) => item.promise));
  }
}

function claimNextGroup(
  runtime: FileApiPatcherRuntime,
  groups: readonly UncachedMediaGroup[],
  state: UploadPassState,
  workerIndex: number,
): UncachedMediaGroup | undefined {
  if (runtime.options.signal?.aborted || state.stopFurtherUploads) return undefined;
  // Once congested, only worker 0 continues so the single remaining stream gets full uplink.
  if (workerIndex > 0 && runtime.endpointState.congested) return undefined;
  if (state.nextIndex > 0 && runtime.nowMs() - state.passStartedAtMs >= state.maxPassDurationMs) {
    state.stopFurtherUploads = true;
    return undefined;
  }
  const group = groups[state.nextIndex];
  state.nextIndex += 1;
  return group;
}

async function executeGroupUpload(
  runtime: FileApiPatcherRuntime,
  group: UncachedMediaGroup,
  state: UploadPassState,
  applyFileId: (target: MediaTarget, fileId: string) => void,
): Promise<void> {
  const startedAtMs = runtime.nowMs();
  const remainingPassMs = Math.max(
    1,
    state.maxPassDurationMs - (startedAtMs - state.passStartedAtMs),
  );
  const handle = getOrCreateUpload(runtime, group, remainingPassMs);
  try {
    const fileId = await handle.promise;
    recordUploadSuccess(runtime, startedAtMs, state);
    for (const target of group.targets) applyFileId(target, fileId);
  } catch (error) {
    for (const target of group.targets) handleUploadFailure(runtime, target, error);
    recordUploadFailure(runtime, handle, error, state);
  }
}

function recordUploadSuccess(
  runtime: FileApiPatcherRuntime,
  startedAtMs: number,
  state: UploadPassState,
): void {
  state.uploadedAnyInPass = true;
  runtime.endpointState.soloTimeoutFailures = 0;
  runtime.endpointState.cooldownUntilMs = 0;
  if (runtime.nowMs() - startedAtMs < FAST_UPLOAD_RECOVERY_MS) {
    runtime.endpointState.congested = false;
  }
}

function recordUploadFailure(
  runtime: FileApiPatcherRuntime,
  handle: TrackedUploadHandle,
  error: unknown,
  state: UploadPassState,
): void {
  if (!isLocalUploadTimeoutError(error) || runtime.options.signal?.aborted) return;
  if (handle.wasBudgetCapped()) {
    state.stopFurtherUploads = true;
    return;
  }
  runtime.endpointState.congested = true;
  if (!handle.wasSolo()) return;
  state.stopFurtherUploads = true;
  if (state.uploadedAnyInPass) return;
  runtime.endpointState.soloTimeoutFailures += 1;
  const backoffMs = Math.min(
    SOLO_TIMEOUT_COOLDOWN_MAX_MS,
    SOLO_TIMEOUT_COOLDOWN_BASE_MS * 2 ** (runtime.endpointState.soloTimeoutFailures - 1),
  );
  runtime.endpointState.cooldownUntilMs = runtime.nowMs() + backoffMs;
}

function logConversionSummary(
  runtime: FileApiPatcherRuntime,
  targets: readonly MediaTarget[],
  convertedCount: number,
): void {
  const videoMimeFallbackCount = targets.filter((target) => target.videoMimeFallback).length;
  const skippedCount = targets.length - convertedCount;
  if (videoMimeFallbackCount === 0 && skippedCount === 0) return;
  runtime.options.logger?.info?.(
    {
      candidate_count: targets.length,
      converted_count: convertedCount,
      skipped_count: skippedCount,
      video_mime_fallback_count: videoMimeFallbackCount,
    },
    '[messages-file-api] final payload media conversion summary',
  );
}

async function readCachedFileId(
  runtime: FileApiPatcherRuntime,
  target: MediaTarget,
  cacheKey: string,
  recordKey: FileApiUploadKey,
): Promise<string | undefined> {
  try {
    const cached = await runtime.options.store.get(cacheKey, recordKey);
    return cached && cached.expiresAtMs > runtime.nowMs() ? cached.fileId : undefined;
  } catch (error) {
    if (runtime.options.signal?.aborted) return undefined;
    warn(
      runtime.options.logger,
      {
        upload_endpoint: runtime.endpointForLog,
        block_index: target.blockIndex,
        error_type: errorType(error),
      },
      '[messages-file-api] cache lookup failed; uploading without a cached reference',
    );
    return undefined;
  }
}

function getOrCreateUpload(
  runtime: FileApiPatcherRuntime,
  group: UncachedMediaGroup,
  remainingPassMs: number,
): TrackedUploadHandle {
  const existing = runtime.inFlight.get(group.cacheKey);
  if (existing) return existing;

  let solo = runtime.inFlight.size === 0;
  for (const active of runtime.inFlight.values()) {
    active.markConcurrentPeer();
  }
  const naturalTimeoutMs = resolveUploadTimeoutMs(runtime, group.representative);
  const budgetCapped = remainingPassMs < naturalTimeoutMs;
  const timeoutMs = Math.min(naturalTimeoutMs, remainingPassMs);
  const promise = runTrackedUpload(runtime, group, timeoutMs);
  const handle: TrackedUploadHandle = {
    promise,
    markConcurrentPeer: () => {
      solo = false;
    },
    wasSolo: () => solo,
    wasBudgetCapped: () => budgetCapped,
  };
  runtime.inFlight.set(group.cacheKey, handle);
  return handle;
}

async function runTrackedUpload(
  runtime: FileApiPatcherRuntime,
  group: UncachedMediaGroup,
  uploadTimeoutMs: number,
): Promise<string> {
  try {
    return await uploadAndRemember({
      options: runtime.options,
      fetchImpl: runtime.fetchImpl,
      nowMs: runtime.nowMs,
      ttlSec: runtime.ttlSec,
      uploadTimeoutMs,
      cacheKey: group.cacheKey,
      recordKey: group.recordKey,
      target: group.representative,
    });
  } finally {
    runtime.inFlight.delete(group.cacheKey);
  }
}

function estimateDecodedBytes(base64Data: string): number {
  return Math.floor((base64Data.length * 3) / 4);
}

function resolveUploadTimeoutMs(runtime: FileApiPatcherRuntime, target: MediaTarget): number {
  if (runtime.explicitUploadTimeoutMs !== undefined) return runtime.explicitUploadTimeoutMs;
  const estimatedBytes = estimateDecodedBytes(target.source.data);
  const smallMediaAdaptiveMs = Math.min(
    SMALL_MEDIA_MAX_ADAPTIVE_TIMEOUT_MS,
    Math.ceil(estimatedBytes / SLOW_UPLINK_FLOOR_BYTES_PER_SEC) * 1_000,
  );
  const largeMediaAdaptiveMs =
    DEFAULT_UPLOAD_TIMEOUT_MS +
    Math.ceil(estimatedBytes / LARGE_MEDIA_UPLINK_FLOOR_BYTES_PER_SEC) * 1_000;
  return Math.min(
    MAX_ADAPTIVE_UPLOAD_TIMEOUT_MS,
    Math.max(DEFAULT_UPLOAD_TIMEOUT_MS, smallMediaAdaptiveMs, largeMediaAdaptiveMs),
  );
}

function resolvePassDurationMs(
  runtime: FileApiPatcherRuntime,
  groups: readonly UncachedMediaGroup[],
): number {
  if (runtime.explicitMaxPassDurationMs !== undefined) return runtime.explicitMaxPassDurationMs;
  if (runtime.explicitUploadTimeoutMs !== undefined) {
    return Math.max(runtime.explicitUploadTimeoutMs, DEFAULT_MAX_PASS_DURATION_MS);
  }
  let maxSingleGroupMs = 0;
  let totalEstimatedBytes = 0;
  for (const group of groups) {
    maxSingleGroupMs = Math.max(
      maxSingleGroupMs,
      resolveUploadTimeoutMs(runtime, group.representative),
    );
    totalEstimatedBytes += estimateDecodedBytes(group.representative.source.data);
  }
  const batchAdaptiveMs =
    DEFAULT_UPLOAD_TIMEOUT_MS +
    Math.ceil(totalEstimatedBytes / LARGE_MEDIA_UPLINK_FLOOR_BYTES_PER_SEC) * 1_000;
  return Math.min(
    MAX_ADAPTIVE_UPLOAD_TIMEOUT_MS,
    Math.max(DEFAULT_MAX_PASS_DURATION_MS, maxSingleGroupMs, batchAdaptiveMs),
  );
}

function handleUploadFailure(
  runtime: FileApiPatcherRuntime,
  target: MediaTarget,
  error: unknown,
): undefined {
  if (runtime.options.signal?.aborted) return undefined;
  warn(
    runtime.options.logger,
    {
      upload_endpoint: runtime.endpointForLog,
      block_index: target.blockIndex,
      ...fileApiErrorFields(error),
      error_type: errorType(error),
    },
    '[messages-file-api] upload failed; keeping inline media block',
  );
  return undefined;
}

function fileApiErrorFields(error: unknown): Readonly<Record<string, number | string>> {
  if (!(error instanceof FileApiUploadError)) return {};
  const fields: Record<string, number | string> = {};
  if (error.status !== undefined) fields.status = error.status;
  if (error.apiStatusCode !== undefined) fields.api_status_code = error.apiStatusCode;
  return fields;
}

async function uploadAndRemember(input: {
  readonly options: MessagesFileApiPatcherOptions;
  readonly fetchImpl: typeof fetch;
  readonly nowMs: () => number;
  readonly ttlSec: number;
  readonly uploadTimeoutMs: number;
  readonly cacheKey: string;
  readonly recordKey: FileApiUploadKey;
  readonly target: MediaTarget;
}): Promise<string> {
  const fileId = await uploadMedia({
    fetchImpl: input.fetchImpl,
    endpoint: input.options.uploadEndpoint,
    gatewayHeaders: input.options.gatewayHeaders,
    target: input.target,
    timeoutMs: input.uploadTimeoutMs,
    ...(input.options.signal ? { signal: input.options.signal } : {}),
  });
  const expiresAtMs = input.nowMs() + input.ttlSec * 1_000;
  const entry = { fileId, expiresAtMs };
  try {
    await input.options.store.set(input.cacheKey, entry, { ...input.recordKey, ...entry });
  } catch (error) {
    warn(
      input.options.logger,
      {
        upload_endpoint: redactEndpointForLog(input.options.uploadEndpoint),
        block_index: input.target.blockIndex,
        error_type: errorType(error),
      },
      '[messages-file-api] cache persistence failed after upload; continuing with file reference',
    );
  }
  return fileId;
}

async function uploadMedia(input: {
  readonly fetchImpl: typeof fetch;
  readonly endpoint: string;
  readonly gatewayHeaders: Readonly<Record<string, string>>;
  readonly target: MediaTarget;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const form = new FormData();
  const bytes = Buffer.from(input.target.source.data, 'base64');
  form.append('purpose', input.target.purpose);
  form.append(
    'file',
    new Blob([bytes], { type: input.target.source.media_type }),
    filenameForMediaType(input.target.source.media_type),
  );
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutMs);
  const abortForTurn = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) abortForTurn();
  else input.signal?.addEventListener('abort', abortForTurn, { once: true });
  try {
    const response = await input.fetchImpl(input.endpoint, {
      method: 'POST',
      headers: input.gatewayHeaders,
      body: form,
      signal: controller.signal,
    });
    if (!response.ok) throw new FileApiUploadError('upload returned non-2xx', response.status);
    const body = (await response.json()) as unknown;
    const fileId = readSuccessfulFileId(body);
    if (!fileId) {
      throw new FileApiUploadError(
        'upload response missing successful file_id',
        response.status,
        readFileApiStatusCode(body),
      );
    }
    return fileId;
  } catch (error) {
    if (timedOut && !input.signal?.aborted) {
      throw markLocalUploadTimeout(error);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', abortForTurn);
  }
}

function markLocalUploadTimeout(error: unknown): unknown {
  if (error && typeof error === 'object') {
    Object.defineProperty(error, LOCAL_UPLOAD_TIMEOUT, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    return error;
  }
  const wrapped = new Error(String(error));
  wrapped.name = 'AbortError';
  Object.defineProperty(wrapped, LOCAL_UPLOAD_TIMEOUT, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return wrapped;
}

function isLocalUploadTimeoutError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    (error as Record<symbol, unknown>)[LOCAL_UPLOAD_TIMEOUT] === true,
  );
}

function collectMediaTargets(messages: Array<{ content?: unknown[] } | null>): MediaTarget[] {
  const targets: MediaTarget[] = [];
  const visited = new WeakSet<object>();
  let blockIndex = 0;
  const visitContent = (value: unknown): void => {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((item) => visitContent(item));
      return;
    }
    if (!isRecord(value)) return;
    const currentIndex = blockIndex++;
    const source = readBase64MediaSource(value.source);
    const purpose = mediaPurpose(value.type, source?.media_type);
    if (source && purpose) {
      targets.push({
        block: value,
        source,
        blockIndex: currentIndex,
        purpose,
        videoMimeFallback: value.type === 'image' && purpose === 'video_understanding',
      });
    }
    if (Array.isArray(value.content)) visitContent(value.content);
  };
  messages.forEach((message) => {
    if (message && Array.isArray(message.content)) visitContent(message.content);
  });
  return targets;
}

function mediaPurpose(
  blockType: unknown,
  mediaType: string | undefined,
): MediaTarget['purpose'] | undefined {
  const normalized = mediaType?.trim().toLowerCase();
  if (blockType === 'image' && normalized?.startsWith('image/')) return 'image_understanding';
  if ((blockType === 'image' || blockType === 'video') && normalized?.startsWith('video/')) {
    return 'video_understanding';
  }
  return undefined;
}

function readBase64MediaSource(value: unknown): Base64MediaSource | undefined {
  if (!isRecord(value)) return undefined;
  return value.type === 'base64' &&
    typeof value.media_type === 'string' &&
    typeof value.data === 'string'
    ? { type: 'base64', media_type: value.media_type, data: value.data }
    : undefined;
}

function readSuccessfulFileId(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value.base_resp) || !isRecord(value.file)) return undefined;
  if (value.base_resp.status_code !== 0) return undefined;
  const fileId = value.file.file_id;
  if (typeof fileId === 'number') {
    return Number.isSafeInteger(fileId) && fileId >= 0 ? String(fileId) : undefined;
  }
  return typeof fileId === 'string' && fileId.trim() ? fileId.trim() : undefined;
}

function readFileApiStatusCode(value: unknown): number | string | undefined {
  if (!isRecord(value) || !isRecord(value.base_resp)) return undefined;
  const code = value.base_resp.status_code;
  return typeof code === 'number' || typeof code === 'string' ? code : undefined;
}

function filenameForMediaType(mediaType: string): string {
  const subtype = mediaType.split('/')[1]?.toLowerCase() ?? '';
  let extension = /^[a-z0-9]+$/u.test(subtype) ? subtype : 'bin';
  if (subtype === 'jpeg') extension = 'jpg';
  if (subtype === 'quicktime') extension = 'mov';
  if (subtype === 'x-msvideo') extension = 'avi';
  // The File API judges video by extension: `.bin` fails upload with
  // "invalid file ext for video understanding (2013)".
  if (subtype === 'x-matroska') extension = 'mkv';
  return `mavis-media.${extension}`;
}

function hashMediaIdentity(target: MediaTarget): string {
  return createHash('sha256')
    .update(target.purpose)
    .update('\0')
    .update(target.source.media_type.trim().toLowerCase())
    .update('\0')
    .update(target.source.data)
    .digest('hex');
}

function redactEndpointForLog(value: string): string {
  try {
    const endpoint = new URL(value);
    endpoint.username = '';
    endpoint.password = '';
    endpoint.search = '';
    endpoint.hash = '';
    return endpoint.toString();
  } catch {
    return '[invalid gateway endpoint]';
  }
}

function positiveFiniteNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function warn(
  logger: MessagesFileApiPatcherLogger | undefined,
  fields: Readonly<Record<string, unknown>>,
  message: string,
): void {
  logger?.warn?.(fields, message);
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isMessagesPayload(
  payload: unknown,
): payload is { messages: Array<{ content?: unknown[] } | null> } {
  return isRecord(payload) && Array.isArray(payload.messages);
}

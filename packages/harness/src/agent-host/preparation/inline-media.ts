import {
  findDegenerateImageReason,
  findProviderVideoProblem,
  hasExternalRequestMediaRefs,
  type UserMessageInput,
} from '@mavis/agent-core/pi-turn-runner';
import {
  encodeAttachmentImage,
  imageDecodeLimits,
  isImageDecodeDeferral,
  maxMultimodalAttachments,
  nativeMultimodalKindForMime,
  recordImageDecodeSkipped,
  selectMultimodalAttachments,
  type AttachmentImageEncoding,
  type MultimodalAttachmentCapabilities,
} from '@mavis/agent-tools/multimodal-attachments';

import type { ComputeFileSystem } from '../../compute/contracts.js';

export interface LocalMultimodalAttachmentCapabilities extends MultimodalAttachmentCapabilities {
  /**
   * True when the active model route externalizes inline media blocks into
   * short file references (`mm_file://`) on the wire, so cumulative raw base64
   * request-body demotion does not apply at ingress (single-file caps remain).
   */
  readonly externalizesRequestMedia?: boolean;
}

function effectiveInlineRequestBodyBytes(
  capabilityLimit: unknown,
  resolvedHostLimit: number | undefined,
): unknown {
  if (typeof resolvedHostLimit !== 'number' || resolvedHostLimit <= 0) return capabilityLimit;
  let parsed = Number.NaN;
  if (typeof capabilityLimit === 'number') {
    parsed = capabilityLimit;
  } else if (typeof capabilityLimit === 'string' && capabilityLimit.trim()) {
    parsed = Number(capabilityLimit);
  }
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.min(parsed, resolvedHostLimit);
  }
  return resolvedHostLimit;
}

export function resolveInlineMediaCapabilities(
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
  llm:
    | {
        readonly model: Parameters<typeof hasExternalRequestMediaRefs>[0];
        readonly maxRequestBodyBytes?: number;
      }
    | undefined,
): LocalMultimodalAttachmentCapabilities | undefined {
  if (!capabilities) return undefined;
  if (hasExternalRequestMediaRefs(llm?.model)) {
    return { ...capabilities, externalizesRequestMedia: true };
  }
  const maxBody = effectiveInlineRequestBodyBytes(
    capabilities.max_request_body_bytes,
    llm?.maxRequestBodyBytes,
  );
  return maxBody === capabilities.max_request_body_bytes
    ? capabilities
    : { ...capabilities, max_request_body_bytes: maxBody };
}
export type LocalAttachmentImageEncoding = AttachmentImageEncoding;

export interface LocalInlineMediaCandidate {
  readonly key: string;
  readonly id: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly filePath: string;
  readonly data?: string;
}

/** The run's compute file system as inline media reads it; absent keeps every file a path. */
export type LocalInlineMediaFileSystem = Pick<ComputeFileSystem, 'readFile'>;

interface EncodedInlineMediaCandidate extends LocalInlineMediaCandidate {
  readonly dimensionNote?: string;
  /** Why the model provider would reject this image; it is not inlined. */
  readonly rejectedReason?: string;
}

type MaterializedInlineMedia =
  | {
      readonly key: string;
      readonly attachment: NonNullable<UserMessageInput['attachments']>[number];
      readonly dimensionNote?: string;
      readonly rejectedReason?: undefined;
    }
  | { readonly key: string; readonly rejectedReason: string };

/** Images of one input decoded at once; the process-wide decode gate bounds all inputs together. */
const IMAGE_DECODE_BATCH = 2;

/**
 * Inline media selection; file bytes come from the run's compute file system.
 *
 * Images are encoded to `encoding` before the capability limits are checked,
 * so a large original that encodes small enough is still sent inline. An
 * image that cannot be decoded is never inlined and stays a path reference:
 * history would replay its bytes into every later request.
 *
 * Decoding a photo takes far more memory than its file, so images are read
 * and decoded in order, a few at a time, and only while they can still be
 * inlined: once the images kept reach the process-wide `maxImagesPerInput`
 * or every attachment the model takes (`max_attachments_count`), the rest
 * are neither read nor decoded and stay path references. An image file over
 * the decode source size limit is not read, and one the decode limits defer
 * is not inlined; both stay path references too (see image-decode-gate.ts in
 * context-manager).
 *
 * Media the model provider would reject on its own is not inlined either,
 * for every model alike, and its reason is returned by key: an image with an
 * edge below 8 px or an aspect ratio above 200:1 (see
 * `findDegenerateImageReason`), and a video with a broken container or one
 * that breaks a provider video rule (see `findProviderVideoProblem`). Once in
 * history such media would be replaced by a placeholder on every request, so
 * the agent is told about it now instead. The videos-per-request limit is left
 * to the outbound guard.
 */
export async function prepareLocalInlineMedia(
  candidates: readonly LocalInlineMediaCandidate[],
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
  encoding?: LocalAttachmentImageEncoding,
  fs?: LocalInlineMediaFileSystem,
): Promise<{
  readonly attachments: NonNullable<UserMessageInput['attachments']>;
  readonly inlinedKeys: ReadonlySet<string>;
  /** Original-size notes of inlined images that were scaled down, by candidate key. */
  readonly dimensionNotes: ReadonlyMap<string, string>;
  /** Why the model provider would reject media that was therefore not inlined, by candidate key. */
  readonly rejectedReasons: ReadonlyMap<string, string>;
  readonly items: readonly {
    readonly key: string;
    readonly attachment: NonNullable<UserMessageInput['attachments']>[number];
  }[];
}> {
  const effectiveCapabilities =
    capabilities?.externalizesRequestMedia === true
      ? { ...capabilities, max_request_body_bytes: undefined }
      : capabilities;
  const encoded = await encodeInlineImages(candidates, effectiveCapabilities, encoding, fs);
  const selected = selectMultimodalAttachments(
    encoded.filter((candidate) => candidate.rejectedReason === undefined),
    effectiveCapabilities,
  );
  // A video is checked only once selected, so a file over the size limits is
  // never read; a rejected one still counts toward the count and body limits
  // it was selected under.
  const materialized = await Promise.all(
    selected.kept.map(({ candidate, kind, mime }) =>
      materializeInlineMedia(candidate, kind, mime, fs),
    ),
  );
  const available = materialized.flatMap((item) =>
    item && item.rejectedReason === undefined ? [item] : [],
  );
  const rejectedReasons = new Map<string, string>();
  for (const item of [...encoded, ...materialized]) {
    if (item?.rejectedReason !== undefined) rejectedReasons.set(item.key, item.rejectedReason);
  }
  return {
    rejectedReasons,
    attachments: available.map(({ attachment }) => attachment),
    items: available.map(({ key, attachment }) => ({ key, attachment })),
    inlinedKeys: new Set(available.map(({ key }) => key)),
    dimensionNotes: new Map(
      available.flatMap(({ key, dimensionNote }) =>
        dimensionNote ? [[key, dimensionNote] as const] : [],
      ),
    ),
  };
}

/**
 * Every candidate in order, images encoded; an image left out was not read,
 * deferred or cannot be decoded. Selection keeps candidates greedily in order,
 * so once the kept images or attachments reach a limit no later image is kept:
 * images wait in a small batch while there is room for them, and the batch is
 * decoded once it is full or an image may not fit, since a decoded image can
 * still turn out rejected and leave its room to the next one.
 */
async function encodeInlineImages(
  candidates: readonly LocalInlineMediaCandidate[],
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
  encoding: LocalAttachmentImageEncoding | undefined,
  fs: LocalInlineMediaFileSystem | undefined,
): Promise<EncodedInlineMediaCandidate[]> {
  const caps: InlineImageCaps = {
    images: imageDecodeLimits().maxImagesPerInput,
    attachments: maxMultimodalAttachments(capabilities),
  };
  const encoded: EncodedInlineMediaCandidate[] = [];
  let pending: LocalInlineMediaCandidate[] = [];
  const decodePending = async (): Promise<void> => {
    const images = await Promise.all(
      pending.map((image) => encodeInlineImage(image, capabilities, encoding, fs)),
    );
    pending = [];
    for (const image of images) if (image) encoded.push(image);
  };
  for (const candidate of candidates) {
    if (!decodesInlineImage(candidate, capabilities)) {
      await decodePending();
      encoded.push(candidate);
      continue;
    }
    let room = inlineImageRoom(encoded, capabilities, caps);
    if (pending.length > 0 && Math.min(room.images, room.attachments) <= pending.length) {
      await decodePending();
      room = inlineImageRoom(encoded, capabilities, caps);
    }
    if (Math.min(room.images, room.attachments) <= pending.length) {
      // Past the model's own limit the image would be demoted anyway; only the process limit is a skip.
      if (room.images <= pending.length) recordImageDecodeSkipped('max_images_per_input');
      continue;
    }
    pending.push(candidate);
    if (pending.length >= IMAGE_DECODE_BATCH) await decodePending();
  }
  await decodePending();
  return encoded;
}

interface InlineImageCaps {
  /** Images of one input decoded for inline media (process-wide limit); 0 is unlimited. */
  readonly images: number;
  /** Attachments of every kind the model takes (`max_attachments_count`); 0 is unlimited. */
  readonly attachments: number;
}

/** How many more images the candidates kept so far leave room for, under each limit. */
function inlineImageRoom(
  encoded: readonly EncodedInlineMediaCandidate[],
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
  caps: InlineImageCaps,
): { readonly images: number; readonly attachments: number } {
  const { kept } = selectMultimodalAttachments(
    encoded.filter((item) => item.rejectedReason === undefined),
    capabilities,
  );
  const keptImages = kept.filter(({ kind }) => kind === 'image').length;
  return {
    images: caps.images > 0 ? caps.images - keptImages : Number.POSITIVE_INFINITY,
    attachments: caps.attachments > 0 ? caps.attachments - kept.length : Number.POSITIVE_INFINITY,
  };
}

function decodesInlineImage(
  candidate: LocalInlineMediaCandidate,
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
): boolean {
  return (
    nativeMultimodalKindForMime(candidate.mime) === 'image' && capabilities?.support_image === true
  );
}

async function materializeInlineMedia(
  candidate: EncodedInlineMediaCandidate,
  kind: string,
  mime: string,
  fs: LocalInlineMediaFileSystem | undefined,
): Promise<MaterializedInlineMedia | undefined> {
  const data = candidate.data ?? (await readInlineMediaData(candidate, fs));
  if (!data) return undefined;
  if (kind === 'video') {
    const problem = await findProviderVideoProblem(data);
    if (problem) return { key: candidate.key, rejectedReason: problem.reason };
  }
  return {
    key: candidate.key,
    attachment: { type: 'image' as const, data, mimeType: mime },
    ...(candidate.dimensionNote ? { dimensionNote: candidate.dimensionNote } : {}),
  };
}

/**
 * The original is checked first, so the reason names the size the user's
 * file has rather than the scaled copy; the encoded copy is checked too,
 * because formats other than PNG and JPEG are only measured once re-encoded.
 * A file over the decode source size limit is not read at all.
 */
async function encodeInlineImage(
  candidate: LocalInlineMediaCandidate,
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
  encoding: LocalAttachmentImageEncoding | undefined,
  fs: LocalInlineMediaFileSystem | undefined,
): Promise<EncodedInlineMediaCandidate | undefined> {
  if (!decodesInlineImage(candidate, capabilities)) return candidate;
  const { maxSourceBytes } = imageDecodeLimits();
  if (!candidate.data && maxSourceBytes > 0 && candidate.sizeBytes > maxSourceBytes) {
    recordImageDecodeSkipped('image_too_large_to_decode');
    return undefined;
  }
  const bytes = await readInlineMediaBytes(candidate, fs);
  if (!bytes) return candidate;
  const originalReason = findDegenerateImageReason(bytes, candidate.mime);
  if (originalReason !== undefined) return { ...candidate, rejectedReason: originalReason };
  const image = await encodedInlineImage(candidate, bytes, encoding);
  if (!image) return undefined;
  const rejectedReason = findDegenerateImageReason(image.data, image.mime);
  return rejectedReason === undefined ? image : { ...image, rejectedReason };
}

/**
 * The candidate with its inline image data; undefined when the image cannot be
 * decoded or the decode limits deferred it.
 */
async function encodedInlineImage(
  candidate: LocalInlineMediaCandidate,
  bytes: Uint8Array,
  encoding: LocalAttachmentImageEncoding | undefined,
): Promise<EncodedInlineMediaCandidate | undefined> {
  const encoded = await encodeAttachmentImage(bytes, candidate.mime, encoding);
  if (encoded === 'undecodable' || isImageDecodeDeferral(encoded)) return undefined;
  if (!encoded) {
    return candidate.data
      ? candidate
      : { ...candidate, data: Buffer.from(bytes).toString('base64'), sizeBytes: bytes.length };
  }
  return {
    ...candidate,
    data: encoded.image.data,
    mime: encoded.image.mimeType,
    sizeBytes: Buffer.byteLength(encoded.image.data, 'base64'),
    ...(encoded.dimensionNote ? { dimensionNote: encoded.dimensionNote } : {}),
  };
}

async function readInlineMediaData(
  candidate: LocalInlineMediaCandidate,
  fs: LocalInlineMediaFileSystem | undefined,
): Promise<string | undefined> {
  const bytes = await readInlineMediaBytes(candidate, fs);
  return bytes ? Buffer.from(bytes).toString('base64') : undefined;
}

async function readInlineMediaBytes(
  candidate: LocalInlineMediaCandidate,
  fs: LocalInlineMediaFileSystem | undefined,
): Promise<Uint8Array | undefined> {
  if (candidate.data) return Buffer.from(candidate.data, 'base64');
  if (!fs) return undefined;
  try {
    return await fs.readFile(candidate.filePath);
  } catch {
    return undefined;
  }
}

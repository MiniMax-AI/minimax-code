import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import {
  nativeAudioMimeForExtension,
  nativeMultimodalKindForMime,
  normaliseMultimodalMimeType,
  inferReadVideoMimeType,
  selectMultimodalAttachments,
  type MultimodalAttachmentCapabilities,
  type MultimodalAttachmentKind,
} from '@mavis/agent-tools';

import {
  buildCompressedModelImageFromBuffer,
  buildPassthroughModelJpegFilePart,
  MODEL_IMAGE_MAX_BYTES,
} from '../util/model-image-preprocess.js';
import { normalizeSupportedNativeImageMime, resolveNativeImageMime } from './native-image-mime.js';
import type { LocalMessageAttachment, LocalMessageInput } from './input-contracts.js';

const LOCAL_USER_IMAGE_MAX_BASE64_BODY_BYTES = 512 * 1024;
const COMPRESSIBLE_MODEL_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg']);

export interface LocalUserMediaCandidate {
  id: string;
  kind: MultimodalAttachmentKind;
  mime: string;
  sizeBytes: number;
  fileName: string;
  filePath?: string;
  data?: string;
}

export async function loadUserImages(
  attachments: LocalMessageAttachment[],
  options: { maxBytesPerImage?: number } = {},
): Promise<LocalUserMediaCandidate[] | undefined> {
  const imageAttachments = attachments.filter((a) => resolveNativeImageMime(a));
  if (imageAttachments.length === 0) return undefined;
  const maxBytes = options.maxBytesPerImage ?? maxModelImageBytesForBatch(imageAttachments.length);
  const images: LocalUserMediaCandidate[] = [];
  for (const attachment of imageAttachments) {
    const image = await loadUserImage(attachment, maxBytes);
    if (image) images.push(image);
  }
  return images.length > 0 ? images : undefined;
}

export async function loadUserMediaCandidatesForMessages(
  rawMessages: LocalMessageInput[],
  registeredMessages: LocalMessageInput[],
  options: {
    readonly maxBytesPerImage?: number;
    readonly capabilities?: MultimodalAttachmentCapabilities;
    /** `false` returns images as stored, for a host that encodes them itself. */
    readonly preprocessImages?: boolean;
  } = {},
): Promise<LocalUserMediaCandidate[] | undefined> {
  const modelImageMessages = mergeTransientImageAttachments(rawMessages, registeredMessages);
  const modelImageCount = modelImageMessages.reduce(
    (total, message) =>
      total + message.attachments.filter((att) => resolveNativeImageMime(att)).length,
    0,
  );
  const maxBytesPerImage = options.maxBytesPerImage ?? maxModelImageBytesForBatch(modelImageCount);
  const media: LocalUserMediaCandidate[] = [];
  for (const [messageIndex, message] of registeredMessages.entries()) {
    const modelImageMessage = modelImageMessages[messageIndex];
    for (const [attachmentIndex, attachment] of message.attachments.entries()) {
      const imageAttachment = modelImageMessage?.attachments[attachmentIndex] ?? attachment;
      const image = await loadUserImage(
        imageAttachment,
        maxBytesPerImage,
        options.capabilities,
        options.preprocessImages ?? true,
      );
      if (image) {
        media.push(image);
        continue;
      }
      const fileMedia = await loadUserFileMedia(attachment);
      if (fileMedia) media.push(fileMedia);
    }
  }
  return media.length > 0 ? media : undefined;
}

export function maxModelImageBytesForBatch(imageCount: number): number {
  if (imageCount <= 0) return MODEL_IMAGE_MAX_BYTES;
  const perImageBase64Budget = Math.floor(LOCAL_USER_IMAGE_MAX_BASE64_BODY_BYTES / imageCount);
  const perImageRawBudget = Math.floor(perImageBase64Budget / 4) * 3;
  return Math.min(MODEL_IMAGE_MAX_BYTES, Math.max(1, perImageRawBudget));
}

async function loadUserImage(
  attachment: LocalMessageAttachment,
  maxBytes: number,
  capabilities?: MultimodalAttachmentCapabilities,
  preprocess = true,
): Promise<LocalUserMediaCandidate | undefined> {
  try {
    const nativeMime = resolveNativeImageMime(attachment);
    if (!nativeMime) return undefined;
    const inlineDataUrl = attachment.dataUrl?.startsWith('data:') ? attachment.dataUrl : undefined;
    const decoded = inlineDataUrl ? decodeDataUrl(inlineDataUrl) : null;
    const options = { nativeMime, maxBytes, capabilities, preprocess };
    if (decoded && inlineDataUrl) {
      return prepareInlineUserImage({ attachment, decoded, inlineDataUrl, options });
    }
    return await loadUserImageFile(attachment, options);
  } catch {
    // Keep the local turn alive if one attachment is no longer readable.
    return undefined;
  }
}

interface UserImagePreparationOptions {
  nativeMime: string;
  maxBytes: number;
  capabilities: MultimodalAttachmentCapabilities | undefined;
  preprocess: boolean;
}

function prepareInlineUserImage(input: {
  attachment: LocalMessageAttachment;
  decoded: { mimeType: string; buffer: Buffer };
  inlineDataUrl: string;
  options: UserImagePreparationOptions;
}): LocalUserMediaCandidate | undefined {
  const { attachment, decoded, inlineDataUrl, options } = input;
  const { nativeMime, maxBytes, capabilities, preprocess } = options;
  const fileName =
    attachment.fileName || (attachment.filePath ? basename(attachment.filePath) : 'image.jpg');
  const source = sourceImageCandidate(attachment, nativeMime, decoded.buffer.byteLength, fileName);
  if (!preprocess) {
    return attachment.filePath ? source : { ...source, data: decoded.buffer.toString('base64') };
  }
  if (shouldDeferImageBeforePreprocessing(source, nativeMime, capabilities)) return source;
  const passthrough = buildPassthroughModelJpegFilePart(decoded, fileName, inlineDataUrl, {
    maxBytes,
  });
  const prepared = passthrough
    ? toImageContent(passthrough.url, passthrough.mime, fileName, attachment.filePath)
    : prepareImageBytes({
        bytes: decoded.buffer,
        mimeType: nativeMime,
        maxBytes,
        fileName,
        filePath: attachment.filePath,
      });
  return prepared ?? (shouldDeferImageRead(source, capabilities) ? source : undefined);
}

async function loadUserImageFile(
  attachment: LocalMessageAttachment,
  options: UserImagePreparationOptions,
): Promise<LocalUserMediaCandidate | undefined> {
  if (!attachment.filePath) return undefined;
  const info = await stat(attachment.filePath);
  if (!info.isFile()) return undefined;
  const { nativeMime, maxBytes, capabilities, preprocess } = options;
  const fileName = attachment.fileName || basename(attachment.filePath);
  const source = sourceImageCandidate(attachment, nativeMime, info.size, fileName);
  if (!preprocess) return source;
  if (shouldDeferImageBeforePreprocessing(source, nativeMime, capabilities)) return source;
  const prepared = prepareImageBytes({
    bytes: await readFile(attachment.filePath),
    mimeType: nativeMime,
    maxBytes,
    fileName,
    filePath: attachment.filePath,
  });
  return prepared ?? (shouldDeferImageRead(source, capabilities) ? source : undefined);
}

interface ImageBytesInput {
  bytes: Buffer;
  mimeType: string;
  maxBytes: number;
  fileName: string;
  filePath?: string;
}

function prepareImageBytes(input: ImageBytesInput): LocalUserMediaCandidate | undefined {
  const { bytes, fileName, filePath, maxBytes } = input;
  const image = buildCompressedModelImageSafely(bytes, fileName, filePath, { maxBytes });
  return image
    ? toImageContent(image.filePart.url, image.filePart.mime, fileName, filePath)
    : passthroughImageBytes(input);
}

function buildCompressedModelImageSafely(
  bytes: Buffer,
  fileName: string,
  filePath: string | undefined,
  options: { maxBytes: number },
): ReturnType<typeof buildCompressedModelImageFromBuffer> {
  try {
    return buildCompressedModelImageFromBuffer(bytes, fileName, filePath, options);
  } catch {
    return null;
  }
}

function shouldDeferImageBeforePreprocessing(
  candidate: LocalUserMediaCandidate,
  mimeType: string,
  capabilities: MultimodalAttachmentCapabilities | undefined,
): boolean {
  return (
    !COMPRESSIBLE_MODEL_IMAGE_MIME_TYPES.has(mimeType.toLowerCase()) &&
    shouldDeferImageRead(candidate, capabilities)
  );
}

function sourceImageCandidate(
  attachment: LocalMessageAttachment,
  mime: string,
  sizeBytes: number,
  fileName: string,
): LocalUserMediaCandidate {
  return {
    id: attachment.assetId ?? attachment.filePath ?? `image:${fileName}:${sizeBytes}`,
    kind: 'image',
    mime: normaliseMultimodalMimeType(mime),
    sizeBytes,
    fileName,
    ...(attachment.filePath ? { filePath: attachment.filePath } : {}),
  };
}

function shouldDeferImageRead(
  candidate: LocalUserMediaCandidate,
  capabilities: MultimodalAttachmentCapabilities | undefined,
): boolean {
  if (!capabilities) return false;
  return (
    selectMultimodalAttachments([candidate], {
      support_image: capabilities.support_image,
      max_image_bytes_inline: capabilities.max_image_bytes_inline,
    }).kept.length === 0
  );
}

function toImageContent(
  dataUrl: string,
  mimeType: string,
  fileName: string,
  filePath?: string,
): LocalUserMediaCandidate | undefined {
  const decoded = decodeDataUrl(dataUrl);
  if (!decoded) return undefined;
  return {
    id: `image:data:${decoded.buffer.byteLength}:${decoded.buffer.subarray(0, 16).toString('base64')}`,
    kind: 'image',
    data: decoded.buffer.toString('base64'),
    mime: normaliseMultimodalMimeType(mimeType),
    sizeBytes: decoded.buffer.byteLength,
    fileName,
    ...(filePath ? { filePath } : {}),
  };
}

function passthroughImageBytes(input: ImageBytesInput): LocalUserMediaCandidate | undefined {
  const { bytes, mimeType, maxBytes, fileName, filePath } = input;
  if (
    !normalizeSupportedNativeImageMime(mimeType) ||
    COMPRESSIBLE_MODEL_IMAGE_MIME_TYPES.has(normalizeSupportedNativeImageMime(mimeType) ?? '') ||
    bytes.byteLength > maxBytes
  ) {
    return undefined;
  }
  return {
    id: `image:bytes:${bytes.byteLength}:${bytes.subarray(0, 16).toString('base64')}`,
    kind: 'image',
    data: bytes.toString('base64'),
    mime: normaliseMultimodalMimeType(mimeType),
    sizeBytes: bytes.byteLength,
    fileName,
    ...(filePath ? { filePath } : {}),
  };
}

/**
 * Video, audio and PDF attachments are read from disk only when the selected
 * model inlines them; here they are described by path and size.
 */
async function loadUserFileMedia(
  attachment: LocalMessageAttachment,
): Promise<LocalUserMediaCandidate | undefined> {
  const mime = resolveNativeFileMediaMime(attachment);
  const kind = nativeMultimodalKindForMime(mime);
  if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') return undefined;
  if (!attachment.filePath) return undefined;
  try {
    const info = await stat(attachment.filePath);
    if (!info.isFile()) return undefined;
    return {
      id: attachment.assetId ?? attachment.filePath,
      kind,
      mime,
      sizeBytes: info.size,
      fileName: attachment.fileName || basename(attachment.filePath),
      filePath: attachment.filePath,
    };
  } catch {
    // Keep the local turn alive if one attachment is no longer readable.
    return undefined;
  }
}

/** Explicit media MIME first; clients often send `application/octet-stream`, so fall back to the extension. */
function resolveNativeFileMediaMime(attachment: LocalMessageAttachment): string {
  const explicitMime = normaliseMultimodalMimeType(attachment.mimeType);
  if (nativeMultimodalKindForMime(explicitMime)) return explicitMime;
  for (const name of [attachment.fileName, attachment.filePath]) {
    const mime = inferFileMediaMime(name);
    if (mime) return mime;
  }
  return explicitMime;
}

function inferFileMediaMime(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const video = inferReadVideoMimeType(name);
  if (video) return normaliseMultimodalMimeType(video);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  if (extension === 'pdf') return 'application/pdf';
  return nativeAudioMimeForExtension(extension);
}

function mergeTransientImageAttachments(
  rawMessages: LocalMessageInput[],
  registeredMessages: LocalMessageInput[],
): LocalMessageInput[] {
  return registeredMessages.map((message, messageIndex) => {
    const rawAttachments = rawMessages[messageIndex]?.attachments ?? [];
    return {
      ...message,
      attachments: message.attachments.map((attachment, attachmentIndex) => {
        const rawAttachment = normalizeTransientAttachment(rawAttachments[attachmentIndex]);
        if (!rawAttachment || !isImageAttachment(rawAttachment)) return attachment;
        return {
          ...attachment,
          type: 'image',
          ...(rawAttachment.dataUrl ? { dataUrl: rawAttachment.dataUrl } : {}),
          fileName: rawAttachment.fileName || attachment.fileName,
          mimeType: rawAttachment.mimeType || attachment.mimeType,
        };
      }),
    };
  });
}

type TransientAttachment = Partial<
  Pick<LocalMessageAttachment, 'type' | 'filePath' | 'fileName' | 'mimeType' | 'dataUrl'>
>;

/** Normalize persisted display-era aliases before transient data reaches model media handling. */
function normalizeTransientAttachment(value: unknown): TransientAttachment | undefined {
  if (!isRecord(value)) return undefined;
  const type = readAttachmentString(value, ['type']);
  const filePath = readAttachmentString(value, ['filePath', 'file_path']);
  const fileName = readAttachmentString(value, ['fileName', 'file_name']);
  const mimeType = readAttachmentString(value, ['mimeType', 'mime_type']);
  const dataUrl = readAttachmentString(value, ['dataUrl', 'data_url', 'previewUrl', 'preview_url']);
  return {
    ...(type === 'file' || type === 'image' ? { type } : {}),
    ...(filePath ? { filePath } : {}),
    ...(fileName ? { fileName } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(dataUrl ? { dataUrl } : {}),
  };
}

function isImageAttachment(attachment: TransientAttachment): boolean {
  const mimeType = attachment.mimeType?.trim().toLowerCase() ?? '';
  return (
    attachment.type === 'image' ||
    mimeType.startsWith('image/') ||
    /^data:image\/[^,;]*[;,]/i.test(attachment.dataUrl ?? '') ||
    resolveNativeImageMime({ ...attachment, type: 'image' }) !== undefined
  );
}

function readAttachmentString(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  return keys
    .map((key) => record[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
  const match = /^data:([^,]*),(.*)$/s.exec(dataUrl);
  if (!match) return null;
  const [rawMime = '', ...rawParams] = (match[1] ?? '').split(';');
  const body = match[2] ?? '';
  const mimeType = (rawMime || 'application/octet-stream').toLowerCase();
  const isBase64 = rawParams.some((param) => param.toLowerCase() === 'base64');
  try {
    const buffer = isBase64 ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body));
    return { mimeType, buffer };
  } catch {
    return null;
  }
}

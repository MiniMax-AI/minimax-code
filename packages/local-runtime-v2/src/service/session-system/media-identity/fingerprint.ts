import { createHash } from 'node:crypto';
import {
  MAX_AIGC_LABEL_BYTES,
  parseAigcJson,
  readFirstExifUserComment,
} from '@mavis/shared/image-aigc-metadata';

import {
  IMAGE_DIMENSION_HEADER_BYTES,
  parseImageDimensionsFromBytes,
  type ImageDimensions,
} from '@mavis/shared/image-dimensions';

/** Generator provenance label; watermark variants keep it, while re-encoding edits usually drop it. */
export interface AigcLabel {
  /** Generation trace ID; empty when the generator did not record one. */
  readonly produceId: string;
}

/** Content facts only; never carries credentials or signed URLs. */
export interface MediaFingerprint {
  readonly sha256: string;
  readonly dimensions?: ImageDimensions;
  readonly aigc?: AigcLabel;
}

/**
 * Streams SHA256 over every byte while keeping only the header needed for dimensions
 * and at most one bounded metadata block for the AIGC label.
 */
export function createFingerprinter(): {
  update(chunk: Uint8Array): void;
  finish(): MediaFingerprint;
} {
  const hash = createHash('sha256');
  const label = createAigcLabelReader();
  const header: Uint8Array[] = [];
  let headerBytes = 0;
  return {
    update(chunk) {
      hash.update(chunk);
      label.update(chunk);
      if (headerBytes >= IMAGE_DIMENSION_HEADER_BYTES) return;
      const part = chunk.subarray(0, IMAGE_DIMENSION_HEADER_BYTES - headerBytes);
      header.push(part);
      headerBytes += part.byteLength;
    },
    finish() {
      const dimensions = parseImageDimensionsFromBytes(Buffer.concat(header));
      const aigc = label.finish();
      return {
        sha256: hash.digest('hex'),
        ...(dimensions ? { dimensions } : {}),
        ...(aigc ? { aigc } : {}),
      };
    },
  };
}

export function sameDimensions(left?: ImageDimensions, right?: ImageDimensions): boolean {
  return Boolean(left && right && left.width === right.width && left.height === right.height);
}

/** Both images carry the generator's AIGC label and, when both record a ProduceID, the same one. */
export function sameAigcOrigin(left?: AigcLabel, right?: AigcLabel): boolean {
  if (!left || !right) return false;
  return !left.produceId || !right.produceId || left.produceId === right.produceId;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMPTY = Buffer.alloc(0);

/** A parser step: wait for the next `read` bytes, or pass over the next `skip` bytes unseen. */
type Need = { readonly read: number } | { readonly skip: number };
type LabelScan = Generator<Need, AigcLabel | undefined, Buffer>;

function createAigcLabelReader(): {
  update(chunk: Uint8Array): void;
  finish(): AigcLabel | undefined;
} {
  const scan = scanAigcLabel();
  let need: Need | undefined;
  let label: AigcLabel | undefined;
  let parts: Buffer[] = [];
  let partBytes = 0;
  const advance = (input: Buffer) => {
    let step = scan.next(input);
    while (!step.done && ('skip' in step.value ? step.value.skip : step.value.read) === 0)
      step = scan.next(EMPTY);
    need = step.done ? undefined : step.value;
    if (step.done) label = step.value;
  };
  advance(EMPTY);
  return {
    update(chunk) {
      let offset = 0;
      while (need && offset < chunk.byteLength) {
        if ('skip' in need) {
          const take = Math.min(need.skip, chunk.byteLength - offset);
          offset += take;
          if (take < need.skip) need = { skip: need.skip - take };
          else advance(EMPTY);
          continue;
        }
        const take = Math.min(need.read - partBytes, chunk.byteLength - offset);
        parts.push(Buffer.from(chunk.subarray(offset, offset + take)));
        partBytes += take;
        offset += take;
        if (partBytes < need.read) continue;
        const data = Buffer.concat(parts);
        parts = [];
        partBytes = 0;
        advance(data);
      }
    },
    // A truncated stream never yields a label.
    finish: () => (need ? undefined : label),
  };
}

function* scanAigcLabel(): LabelScan {
  const head = yield { read: 2 };
  if (head[0] === 0xff && head[1] === 0xd8) return yield* scanJpeg();
  if (head[0] !== PNG_SIGNATURE[0] || head[1] !== PNG_SIGNATURE[1]) return undefined;
  const rest = yield { read: PNG_SIGNATURE.length - 2 };
  return Buffer.concat([head, rest]).equals(PNG_SIGNATURE) ? yield* scanPng() : undefined;
}

/** The PNG label is a `tEXt` chunk keyed `AIGC`, written after the pixel data before IEND. */
function* scanPng(): LabelScan {
  for (;;) {
    const header = yield { read: 8 };
    const length = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    if (type === 'IEND' || length > 0x7fffffff) return undefined;
    if (type !== 'tEXt' || length > MAX_AIGC_LABEL_BYTES) {
      yield { skip: length + 4 };
      continue;
    }
    const data = yield { read: length };
    const separator = data.indexOf(0);
    if (separator > 0 && data.toString('latin1', 0, separator) === 'AIGC')
      return parseAigcLabel(data.toString('latin1', separator + 1));
    yield { skip: 4 };
  }
}

/** The JPEG label is the EXIF UserComment of an APP1 segment, which precedes the scan data. */
function* scanJpeg(): LabelScan {
  for (;;) {
    const marker = yield* nextJpegMarker();
    if (marker === undefined || marker === 0xda || marker === 0xd9) return undefined;
    if (isStandaloneJpegMarker(marker)) continue;
    const length = (yield { read: 2 }).readUInt16BE(0) - 2;
    if (length < 0) return undefined;
    if (marker !== 0xe1) {
      yield { skip: length };
      continue;
    }
    const label = exifUserCommentLabel(yield { read: length });
    if (label) return label;
  }
}

/** Reads one marker code past any 0xFF fill bytes; undefined when no marker follows. */
function* nextJpegMarker(): Generator<Need, number | undefined, Buffer> {
  if ((yield { read: 1 }).readUInt8(0) !== 0xff) return undefined;
  let marker = 0xff;
  while (marker === 0xff) marker = (yield { read: 1 }).readUInt8(0);
  return marker;
}

function isStandaloneJpegMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function exifUserCommentLabel(segment: Buffer): AigcLabel | undefined {
  const comment = readFirstExifUserComment(segment);
  return comment
    ? parseAigcLabel(new TextDecoder('utf-8', { ignoreBOM: true }).decode(comment))
    : undefined;
}

/** The generator writes nested JSON: `{"AIGC":{"ProduceID":"…",…}}`. */
function parseAigcLabel(text: string): AigcLabel | undefined {
  let parsed: unknown;
  try {
    parsed = parseAigcJson(text);
  } catch {
    return undefined;
  }
  const label = record(parsed);
  if (!record(label)) return undefined;
  const produceId = record(label)?.ProduceID;
  return { produceId: typeof produceId === 'string' ? produceId : '' };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

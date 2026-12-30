import { crc32, deflateSync } from 'node:zlib';

import { readImageEncodedContent } from '@mavis/agent-core/tools';
import { afterEach, describe, expect, it } from 'vitest';

import {
  configureImageDecoding,
  encodeRequestImage,
  encodeRequestImageBlocks,
  imageDecodeStats,
} from '../src/index.js';

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, checksum]);
}

/**
 * Opaque grey RGB PNG of the given size. `pixelBytes` cuts the image data
 * short of what the header declares: a well-formed file whose data is
 * truncated.
 */
function png(width: number, height: number, level = -1, pixelBytes?: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row)).subarray(0, pixelBytes);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngWidth(base64: string): number {
  return Buffer.from(base64, 'base64').readUInt32BE(16);
}

describe('encodeRequestImage', () => {
  it('keeps an image that already fits', async () => {
    await expect(encodeRequestImage(png(40, 24), 'image/png')).resolves.toBeUndefined();
  });

  it('shrinks an image wider than 2000 px', async () => {
    const normalized = await encodeRequestImage(png(2_400, 8), 'image/png');
    expect(normalized?.mimeType).toMatch(/^image\//u);
    if (normalized?.mimeType === 'image/png') expect(pngWidth(normalized.data)).toBe(2_000);
    expect(normalized?.data.length).toBeLessThan(4.5 * 1024 * 1024);
  });

  it('re-encodes an image within 2000 px whose data exceeds 4.5 MiB', async () => {
    const heavy = png(1_900, 900, 0);
    expect(heavy.toString('base64').length).toBeGreaterThan(4.5 * 1024 * 1024);
    const encoded = await encodeRequestImage(heavy, 'image/png');
    expect(encoded?.mimeType).toBe('image/png');
    expect(pngWidth(encoded!.data)).toBe(1_900);
    expect(encoded!.data.length).toBeLessThan(4.5 * 1024 * 1024);
  });

  it('encodes to the given width, height and base64 size', async () => {
    const encoding = { maxWidth: 1_600, maxHeight: 1_600, maxBase64Bytes: 153_600 };
    const wide = await encodeRequestImage(png(2_400, 8), 'image/png', encoding);
    if (wide?.mimeType === 'image/png') expect(pngWidth(wide.data)).toBe(1_600);
    expect(wide).toBeDefined();

    const tall = await encodeRequestImage(png(8, 1_200), 'image/png', {
      ...encoding,
      maxHeight: 600,
    });
    if (tall?.mimeType === 'image/png') {
      expect(Buffer.from(tall.data, 'base64').readUInt32BE(20)).toBe(600);
    }
    expect(tall).toBeDefined();

    const heavy = await encodeRequestImage(png(1_500, 900, 0), 'image/png', encoding);
    expect(heavy!.data.length).toBeLessThan(153_600);
  });

  it('keeps non-image media', async () => {
    await expect(encodeRequestImage(Buffer.from('video'), 'video/mp4')).resolves.toBeUndefined();
  });

  it('reports image data the image processor cannot decode', async () => {
    await expect(encodeRequestImage(Buffer.from('broken'), 'image/png')).resolves.toBe(
      'undecodable',
    );
    await expect(encodeRequestImage(png(1_950, 180, -1, 423_420), 'image/png')).resolves.toBe(
      'undecodable',
    );
  });
});

describe('encodeRequestImageBlocks', () => {
  it('re-encodes oversized image blocks and leaves every other block untouched', async () => {
    const small = { type: 'image', data: png(40, 24).toString('base64'), mimeType: 'image/png' };
    const wide = { type: 'image', data: png(2_400, 8).toString('base64'), mimeType: 'image/png' };
    const text = { type: 'text', text: 'caption' };

    const [keptSmall, shrunk, note, keptText] = (await encodeRequestImageBlocks([
      small,
      wide,
      text,
    ]))!;

    expect(keptSmall).toBe(small);
    expect(keptText).toBe(text);
    expect(shrunk).not.toBe(wide);
    expect(shrunk).toMatchObject({ type: 'image' });
    expect(note).toEqual({
      type: 'text',
      text: '[Image: original 2400x8, displayed at 2000x7. Multiply coordinates by 1.20 to map to original image.]',
    });
  });

  it('adds no size note when only the encoding changed', async () => {
    const heavy = { type: 'image', data: png(1_900, 900, 0).toString('base64'), mimeType: 'image/png' };
    const blocks = await encodeRequestImageBlocks([heavy]);
    expect(blocks).toHaveLength(1);
    expect(blocks![0]).toMatchObject({ type: 'image' });
  });

  it('notes the size the given encoding shrinks an image to', async () => {
    const wide = { type: 'image', data: png(2_400, 8).toString('base64'), mimeType: 'image/png' };
    const blocks = await encodeRequestImageBlocks([wide], {
      maxWidth: 1_200,
      maxHeight: 1_200,
      maxBase64Bytes: 153_600,
    });
    expect(blocks?.[1]).toEqual({
      type: 'text',
      text: expect.stringContaining('original 2400x8, displayed at 1200x4. Multiply coordinates by 2.00'),
    });
  });

  it('reports no change when every image already fits', async () => {
    const small = { type: 'image', data: png(40, 24).toString('base64'), mimeType: 'image/png' };
    await expect(encodeRequestImageBlocks([small])).resolves.toBeUndefined();
  });

  it('replaces an image the processor cannot decode, so its bytes never enter history', async () => {
    // Shape of the image behind invalid params (2013): the header declares
    // 1950x180 RGB, the pixel data stops mid-row at 423,420 of 1,053,180
    // bytes. Every later request replayed it and MiniMax-M3 rejected each one.
    const truncated = png(1_950, 180, -1, 423_420);
    const intro = { type: 'text', text: 'Read image file [image/png]' };
    const small = { type: 'image', data: png(40, 24).toString('base64'), mimeType: 'image/png' };
    const broken = { type: 'image', data: truncated.toString('base64'), mimeType: 'image/png' };

    await expect(encodeRequestImageBlocks([intro, broken, small])).resolves.toEqual([
      intro,
      {
        type: 'text',
        text: `[Image omitted: the image/png data (${truncated.length} bytes) could not be decoded; it may be corrupt, truncated, or in an unsupported format.]`,
      },
      small,
    ]);
    const source = [intro, broken, small];
    const output = await encodeRequestImageBlocks(source);
    // No image state to report for data that could not be decoded.
    expect(readImageEncodedContent(output, JSON.stringify(source))).toBeUndefined();
  });

  it('marks its output with what happened to each changed image', async () => {
    const intro = { type: 'text', text: 'Read image file [image/png]' };
    const wide = { type: 'image', data: png(2_400, 8).toString('base64'), mimeType: 'image/png' };
    const source = [intro, wide];
    const sourceJson = JSON.stringify(source);
    const output = (await encodeRequestImageBlocks(source))!;
    const sent = output[1] as { mimeType: string };

    expect(readImageEncodedContent(output, sourceJson)).toEqual([
      { mimeType: sent.mimeType, width: 2_000, height: 7, originalWidth: 2_400, originalHeight: 8 },
    ]);
    // Only this exact transform: another input, a copy, or a later edit is not marked.
    expect(readImageEncodedContent(output, JSON.stringify([wide]))).toBeUndefined();
    expect(readImageEncodedContent([...output], sourceJson)).toBeUndefined();
    output.push({ type: 'text', text: 'added by a later hook' });
    expect(readImageEncodedContent(output, sourceJson)).toBeUndefined();
  });
});

describe('image decode limits', () => {
  afterEach(() => {
    configureImageDecoding({});
  });

  it('returns the deferral instead of decoding an image over the decode limits', async () => {
    configureImageDecoding({ maxPixels: 1_000_000 });

    await expect(encodeRequestImage(png(1_500, 900), 'image/png')).resolves.toEqual({
      deferred: 'image_too_large_to_decode',
      width: 1_500,
      height: 900,
    });
  });

  it('replaces an image too large to decode with a note asking for a scaled-down copy', async () => {
    configureImageDecoding({ maxPixels: 1_000_000 });
    const big = { type: 'image', data: png(1_500, 900).toString('base64'), mimeType: 'image/png' };
    const source = [big];

    const output = await encodeRequestImageBlocks(source);

    expect(output).toEqual([
      {
        type: 'text',
        text: '[Image omitted: the image/png image (1500x900 px) is too large for the server to decode. To view it, save a copy scaled down to at most 2000x2000 px inside the workspace and read that copy.]',
      },
    ]);
    // No image state to report for an image that was not decoded.
    expect(readImageEncodedContent(output, JSON.stringify(source))).toBeUndefined();
  });

  it('asks to read the image again later when decoding is deferred for load', async () => {
    configureImageDecoding({ underMemoryPressure: () => true });
    const photo = { type: 'image', data: png(2_100, 2_000).toString('base64'), mimeType: 'image/png' };

    await expect(encodeRequestImageBlocks([photo])).resolves.toEqual([
      {
        type: 'text',
        text: '[Image omitted: the server is too busy to decode this image/png image right now. Read it again later, or save a copy scaled down to at most 2000x2000 px inside the workspace and read that copy.]',
      },
    ]);
  });

  it('holds a decode slot only while encoding', async () => {
    configureImageDecoding({ maxConcurrent: 1 });
    const wide = { type: 'image', data: png(2_400, 8).toString('base64'), mimeType: 'image/png' };

    const output = await encodeRequestImageBlocks([wide, wide]);

    expect(output?.filter((block) => block.type === 'image')).toHaveLength(2);
    expect(imageDecodeStats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('releases the decode slot cleanly when re-encoding a WebP with non-RIFF trailer bytes', async () => {
    configureImageDecoding({ maxConcurrent: 2 });
    // 44-byte minimal VP8 WebP + 10-byte JUNK chunk => 54 bytes (8 * 6 + 6),
    // matching the exact (8k + 6) RIFF-end alignment that triggered the prod infinite cycle.
    const minimalWebp = Buffer.from(
      'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAQAcJaQAA3AA/v3AgAA=',
      'base64',
    );
    const junkChunk = Buffer.from([0x4a, 0x55, 0x4e, 0x4b, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const alignedWebp = Buffer.concat([minimalWebp, junkChunk]);
    alignedWebp.writeUInt32LE(alignedWebp.byteLength - 8, 4);
    expect(alignedWebp.byteLength % 8).toBe(6);

    const trailer = Buffer.alloc(64);
    trailer.set([0x00, 0x21, 0x7e, 0x04], 0);
    trailer.writeUInt32LE(0xde543812, 4);
    const webpWithTrailer = Buffer.concat([alignedWebp, trailer]);

    // Force Photon resize/re-encode path via small maxBase64Bytes budget
    await encodeRequestImage(webpWithTrailer, 'image/webp', {
      maxWidth: 100,
      maxHeight: 100,
      maxBase64Bytes: 64,
    });
    expect(imageDecodeStats()).toMatchObject({ active: 0, queued: 0 });
  });
});

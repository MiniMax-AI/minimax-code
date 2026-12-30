import type { PhotonImageType } from "./photon.ts";

type Photon = typeof import("@silvia-odwyer/photon-node");

interface TiffRange {
	start: number;
	end: number;
}

function readOrientationFromTiff(bytes: Uint8Array, tiffStart: number, tiffEnd: number = bytes.byteLength): number {
	const end = Math.min(bytes.byteLength, tiffEnd);
	if (tiffStart < 0 || tiffStart + 8 > end) return 1;

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const byteOrder = view.getUint16(tiffStart, false);
	if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return 1;
	const le = byteOrder === 0x4949;

	if (view.getUint16(tiffStart + 2, le) !== 0x002a) return 1;

	const ifdOffset = view.getUint32(tiffStart + 4, le);
	if (ifdOffset < 8) return 1;
	const ifdStart = tiffStart + ifdOffset;
	if (ifdStart + 2 > end) return 1;

	const entryCount = view.getUint16(ifdStart, le);
	for (let i = 0; i < entryCount; i++) {
		const entryPos = ifdStart + 2 + i * 12;
		if (entryPos + 12 > end) return 1;

		if (view.getUint16(entryPos, le) === 0x0112) {
			const value = view.getUint16(entryPos + 8, le);
			return value >= 1 && value <= 8 ? value : 1;
		}
	}

	return 1;
}

function findJpegTiffRange(bytes: Uint8Array): TiffRange | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 2;
	while (offset + 4 <= bytes.byteLength) {
		if (bytes[offset] !== 0xff) return null;
		const marker = bytes[offset + 1];
		if (marker === 0xff) {
			offset++;
			continue;
		}
		if (marker === 0x00 || marker === 0xda || marker === 0xd9) return null;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			offset += 2;
			continue;
		}

		const length = view.getUint16(offset + 2, false);
		if (length < 2) return null;
		const segmentEnd = offset + 2 + length;
		if (segmentEnd > bytes.byteLength) return null;

		if (marker === 0xe1) {
			const segmentStart = offset + 4;
			if (segmentStart + 6 <= segmentEnd && hasExifHeader(bytes, segmentStart)) {
				return { start: segmentStart + 6, end: segmentEnd };
			}
		}

		offset = segmentEnd;
	}

	return null;
}

function findWebpTiffRange(bytes: Uint8Array): TiffRange | null {
	if (bytes.byteLength < 12) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const riffSize = view.getUint32(4, true);
	const end = Math.min(bytes.byteLength, 8 + riffSize);

	let offset = 12;
	while (offset + 8 <= end) {
		const chunkSize = view.getUint32(offset + 4, true);
		const dataStart = offset + 8;
		const chunkEnd = dataStart + chunkSize;
		if (chunkEnd > end) return null;

		if (
			bytes[offset] === 0x45 &&
			bytes[offset + 1] === 0x58 &&
			bytes[offset + 2] === 0x49 &&
			bytes[offset + 3] === 0x46
		) {
			// Some WebP files have "Exif\0\0" prefix before the TIFF header
			const tiffStart = chunkSize >= 6 && hasExifHeader(bytes, dataStart) ? dataStart + 6 : dataStart;
			return { start: tiffStart, end: chunkEnd };
		}

		// RIFF chunks are padded to even size
		offset = chunkEnd + (chunkSize & 1);
	}

	return null;
}

function hasExifHeader(bytes: Uint8Array, offset: number): boolean {
	return (
		bytes[offset] === 0x45 &&
		bytes[offset + 1] === 0x78 &&
		bytes[offset + 2] === 0x69 &&
		bytes[offset + 3] === 0x66 &&
		bytes[offset + 4] === 0x00 &&
		bytes[offset + 5] === 0x00
	);
}

export function getExifOrientation(bytes: Uint8Array): number {
	let tiffRange: TiffRange | null = null;

	// JPEG: starts with FF D8
	if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		tiffRange = findJpegTiffRange(bytes);
	}
	// WebP: starts with RIFF....WEBP
	else if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		tiffRange = findWebpTiffRange(bytes);
	}

	if (!tiffRange) return 1;
	return readOrientationFromTiff(bytes, tiffRange.start, tiffRange.end);
}

type DstIndexFn = (x: number, y: number, w: number, h: number) => number;

function rotate90(photon: Photon, image: PhotonImageType, dstIndex: DstIndexFn): PhotonImageType {
	const w = image.get_width();
	const h = image.get_height();
	const src = image.get_raw_pixels();
	const dst = new Uint8Array(src.length);

	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const srcIdx = (y * w + x) * 4;
			const dstIdx = dstIndex(x, y, w, h) * 4;
			dst[dstIdx] = src[srcIdx];
			dst[dstIdx + 1] = src[srcIdx + 1];
			dst[dstIdx + 2] = src[srcIdx + 2];
			dst[dstIdx + 3] = src[srcIdx + 3];
		}
	}

	return new photon.PhotonImage(dst, h, w);
}

// Flip orientations mutate in-place. Rotations return a new image (caller must free the old one if different).
export function applyExifOrientation(
	photon: Photon,
	image: PhotonImageType,
	originalBytes: Uint8Array,
): PhotonImageType {
	const orientation = getExifOrientation(originalBytes);
	if (orientation === 1) return image;

	switch (orientation) {
		case 2:
			photon.fliph(image);
			return image;
		case 3:
			photon.fliph(image);
			photon.flipv(image);
			return image;
		case 4:
			photon.flipv(image);
			return image;
		case 5: {
			const rotated = rotate90(photon, image, (x, y, _w, h) => x * h + (h - 1 - y));
			photon.fliph(rotated);
			return rotated;
		}
		case 6:
			return rotate90(photon, image, (x, y, _w, h) => x * h + (h - 1 - y));
		case 7: {
			const rotated = rotate90(photon, image, (x, y, w, h) => (w - 1 - x) * h + y);
			photon.fliph(rotated);
			return rotated;
		}
		case 8:
			return rotate90(photon, image, (x, y, w, h) => (w - 1 - x) * h + y);
		default:
			return image;
	}
}

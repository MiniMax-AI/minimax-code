import { extname } from 'node:path';
import JSZip from 'jszip';

const officeParts = new Map([
  ['.docx', ['word/document.xml']],
  ['.xlsx', ['xl/workbook.xml']],
  ['.pptx', ['ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels']],
]);

/** 只读 JSZip 目录中的大小，不为判断是否为空而解压不可信内容。 */
function nonemptyPart(entry: JSZip.JSZipObject | null) {
  const data = (entry as { _data?: { uncompressedSize?: unknown } } | null)?._data;
  const size = data?.uncompressedSize;
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0;
}

async function archiveShape(data: Buffer, parts?: string[]) {
  const zip = await JSZip.loadAsync(data);
  if (!parts) return Object.values(zip.files).some((entry) => !entry.dir);
  return ['[Content_Types].xml', ...parts].every((part) => nonemptyPart(zip.file(part)));
}

function orderedTags(document: string, tags: RegExp[]) {
  let text = document;
  for (const tag of tags) {
    const match = tag.exec(text);
    if (!match) return false;
    text = text.slice(match.index + match[0].length);
  }
  return true;
}

function textShape(ext: string, text: string): boolean | undefined {
  switch (ext) {
    case '.json':
      JSON.parse(text);
      return true;
    case '.jsonl':
    case '.ndjson':
      for (const match of text.matchAll(/[^\n]+/gu)) if (match[0].trim()) JSON.parse(match[0]);
      return true;
    case '.html':
    case '.htm':
      return orderedTags(text, [
        /<html\b[^<>]*>/iu,
        /<body\b[^<>]*>/iu,
        /<\/body\s*>/iu,
        /<\/html\s*>/iu,
      ]);
    case '.svg':
      return orderedTags(text, [/<svg\b[^<>]*>/iu, /<\/svg\s*>/iu]);
    default:
      return undefined;
  }
}

async function binaryShape(ext: string, data: Buffer) {
  const parts = officeParts.get(ext);
  if (parts || ext === '.zip') return archiveShape(data, parts);
  if (ext === '.pdf') {
    const tail = data.subarray(-1024);
    return (
      data.subarray(0, 5).toString() === '%PDF-' &&
      tail.includes('startxref') &&
      tail.includes('%%EOF')
    );
  }
  return imageShape(ext, data);
}

function imageShape(ext: string, data: Buffer) {
  if (ext === '.png')
    return (
      data.length >= 57 &&
      data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      data.subarray(12, 16).toString() === 'IHDR' &&
      data.includes('IDAT') &&
      data.subarray(-8, -4).toString() === 'IEND'
    );
  if (['.jpeg', '.jpg'].includes(ext))
    return (
      data.length > 8 &&
      data.readUInt16BE(0) === 0xffd8 &&
      data.includes(Buffer.from([0xff, 0xda])) &&
      data.readUInt16BE(data.length - 2) === 0xffd9
    );
  return undefined;
}

/** 未识别的格式只报告非空，不把未做的结构检查写成通过。 */
export async function externalStructure(
  name: string,
  data: Buffer,
): Promise<'empty' | 'invalid' | { checked: boolean; text?: string }> {
  if (!data.length) return 'empty';
  const ext = extname(name).toLowerCase();
  try {
    const valid = await binaryShape(ext, data);
    if (valid !== undefined) return valid ? { checked: true } : 'invalid';
    if (data.includes(0)) {
      return /\.(?:jsonl?|ndjson|html?|svg|txt|md|csv)$/u.test(ext)
        ? 'invalid'
        : { checked: false };
    }
    const text = data.toString('utf8').replace(/^\uFEFF/u, '');
    if (!text.trim()) return 'empty';
    const checked = textShape(ext, text);
    return checked === false ? 'invalid' : { checked: checked === true, text };
  } catch {
    return 'invalid';
  }
}

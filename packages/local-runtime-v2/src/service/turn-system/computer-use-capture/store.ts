import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ComputerUseCaptureConfig } from './contracts.js';

/** Append-only checkpoints: absence of a successful seal always means incomplete. */
export class ComputerUseCaptureStore {
  readonly issues = new Set<string>();
  private readonly assets = new Map<string, number>();
  private sequence = 0;

  private constructor(readonly directory: string) {}

  static async create(config: ComputerUseCaptureConfig): Promise<ComputerUseCaptureStore> {
    if (config.enabled !== true || config.localStorageConsent !== true) {
      throw new Error('computer_use_capture_storage_not_authorized');
    }
    if (!isAbsolute(config.directory))
      throw new Error('computer_use_capture_absolute_path_required');
    for (const value of [config.runId, config.caseId, config.caseVersion]) {
      if (!value?.trim()) throw new Error('computer_use_capture_identity_required');
    }
    await mkdir(config.directory, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(config.directory, 'cu-'));
    await syncDirectory(config.directory);
    return new ComputerUseCaptureStore(directory);
  }

  async append(kind: string, payload: unknown): Promise<void> {
    const data = await this.externalize(payload, kind === 'tool_result');
    const record = JSON.stringify({
      sequence: ++this.sequence,
      timestampMs: Date.now(),
      kind,
      data,
    });
    // Refuse oversized evidence instead of silently truncating JSON or image content.
    if (Buffer.byteLength(record) > 16 * 1024 * 1024) throw new Error('capture_record_too_large');
    await durableWrite(
      join(this.directory, `${String(this.sequence).padStart(8, '0')}.json`),
      record,
    );
    await syncDirectory(this.directory);
  }

  async verifyAssets(): Promise<void> {
    for (const [hash, bytes] of this.assets) {
      try {
        const data = await readFile(join(this.directory, `${hash}.asset`));
        if (data.length !== bytes || sha256(data) !== hash) this.issues.add('asset_hash_mismatch');
      } catch {
        this.issues.add('missing_asset');
      }
    }
  }

  private async externalize(value: unknown, inspectResult: boolean): Promise<unknown> {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (const item of value) result.push(await this.externalize(item, inspectResult));
      return result;
    }
    if (typeof value === 'string') return this.externalizeText(value, inspectResult);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    if (inspectResult) this.inspectResult(record);
    if (isImage(record)) return this.externalizeImage(record);
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record))
      result[key] = await this.externalize(item, inspectResult);
    return result;
  }

  private inspectResult(record: Record<string, unknown>): void {
    if (record.truncated === true || record.incomplete === true) this.issues.add('truncated');
    if ([record.status, record.outcome, record.completion].includes('unknown'))
      this.issues.add('unknown_action');
  }

  private async externalizeText(value: string, inspectResult: boolean): Promise<unknown> {
    // Structured driver facts are sometimes carried as JSON text in tool results.
    if (value.startsWith('{') || value.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        /* Preserve ordinary text. */
      }
      if (parsed !== undefined) {
        const externalized = await this.externalize(parsed, inspectResult);
        return JSON.stringify(parsed) === JSON.stringify(externalized)
          ? value
          : JSON.stringify(externalized);
      }
    }
    if (inspectResult && /\btruncated\b/i.test(value)) this.issues.add('truncated');
    if (/data:image\//i.test(value)) {
      this.issues.add('unsupported_inline_image');
      return { omitted: 'unsupported_inline_image' };
    }
    return value;
  }

  private async externalizeImage(record: Record<string, unknown>): Promise<unknown> {
    const encoded = record.data ?? record.dataBase64;
    if (
      typeof encoded !== 'string' ||
      !encoded.length ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
    ) {
      this.issues.add('missing_image');
      return { type: 'image', missing: true };
    }
    const bytes = Buffer.from(encoded, 'base64');
    const hash = sha256(bytes);
    if (!this.assets.has(hash)) {
      await durableWrite(join(this.directory, `${hash}.asset`), bytes);
      this.assets.set(hash, bytes.length);
    }
    return {
      type: 'image',
      artifact: `${hash}.asset`,
      sha256: hash,
      bytes: bytes.length,
      mimeType: record.mimeType,
      provenance: 'captured_content',
    };
  }
}

function isImage(record: Record<string, unknown>): boolean {
  return (
    record.type === 'image' ||
    record.type === 'image_url' ||
    (typeof record.mimeType === 'string' && record.mimeType.startsWith('image/'))
  );
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function durableWrite(path: string, content: string | Buffer): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  // Windows does not support opening directories for fsync via Node; file handles are still synced.
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

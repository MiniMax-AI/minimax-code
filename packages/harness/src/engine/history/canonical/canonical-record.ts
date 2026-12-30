import { IncrementalSha256 } from '../../../agent-host/history/incremental-sha256.js';
import type { HistoryRecord } from '../../contracts.js';

export type HistoryArtifactProducer = 'tool_archive' | 'tool_trim' | 'llm_checkpoint';

/**
 * Generation marker carried by the first active record. The Host codec decides
 * where it lives in storage; the rules only read and write this typed field.
 */
export interface HistoryGenerationMarker {
  readonly schemaVersion: 1;
  readonly generation: number;
  readonly producedBy: HistoryArtifactProducer;
  readonly parentSnapshot: {
    readonly generation: number;
    readonly compactionId: string;
    readonly revision: string;
  };
}

/** One canonical record as the history rules see it. */
export interface CanonicalHistoryRecord extends HistoryRecord {
  readonly turn_config?: Readonly<Record<string, unknown>>;
  readonly history_artifact?: HistoryGenerationMarker;
}

const HASH_CHUNK_CHARS = 16_384;

export interface IncrementalHistoryHasher {
  push(record: unknown): void;
  digest(): string;
}

/**
 * Incremental streaming version of {@link semanticHistoryRevision}: callers feed
 * canonical records one at a time while streaming an archive object and obtain
 * the exact array SHA-256 revision without retaining intermediate record bodies.
 */
export function createIncrementalHistoryHasher(): IncrementalHistoryHasher {
  const hasher = new CanonicalJsonHasher();
  let count = 0;
  let finished: string | undefined;
  hasher.write('[');
  return {
    push(record) {
      if (finished !== undefined) {
        throw new Error('Incremental history hasher has already been finalized');
      }
      if (count > 0) hasher.write(',');
      hasher.writeTopLevel(record);
      count += 1;
    },
    digest() {
      if (finished === undefined) {
        hasher.write(']');
        finished = `sha256:${hasher.digestHex()}`;
      }
      return finished;
    },
  };
}

/**
 * Stable semantic revision: SHA-256 over the JSON array of recursively
 * key-sorted records, streamed without allocating sorted object copies or a
 * whole-record JSON string. Archive revisions in generation markers use it.
 */
export function semanticHistoryRevision(records: readonly unknown[]): string {
  const hasher = createIncrementalHistoryHasher();
  records.forEach((record) => hasher.push(record));
  return hasher.digest();
}

export function sha256Base64Url(value: string): string {
  const hash = new IncrementalSha256();
  hash.update(value);
  return hash.digestBase64Url();
}

/** The record without its generation marker; only the canonical envelope fields remain. */
export function withoutHistoryArtifact(record: CanonicalHistoryRecord): CanonicalHistoryRecord {
  return {
    message_id: record.message_id,
    turn_id: record.turn_id,
    message: record.message,
    ...(record.turn_config ? { turn_config: record.turn_config } : {}),
  };
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

class CanonicalJsonHasher {
  private readonly hash = new IncrementalSha256();
  private readonly ancestors = new Set<object>();
  private buffer = '';

  write(text: string): void {
    this.buffer += text;
    if (this.buffer.length >= HASH_CHUNK_CHARS) this.flush();
  }

  digestHex(): string {
    this.flush();
    return this.hash.digestHex();
  }

  writeTopLevel(value: unknown): void {
    if (!this.writeValue(value, '')) {
      throw new Error('Invalid canonical history envelope: value is not JSON serializable');
    }
  }

  writeValue(value: unknown, key: string): boolean {
    if (hasCallableToJson(value)) return this.writeKeyedFallback(key, value);
    if (value === null || typeof value !== 'object') return this.writeScalar(value);
    if (Array.isArray(value)) {
      this.writeArray(value);
      return true;
    }
    if (isPlainRecord(value)) {
      this.writeRecord(value);
      return true;
    }
    return this.writeKeyedFallback(key, value);
  }

  private writeScalar(value: unknown): boolean {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return false;
    this.write(serialized);
    return true;
  }

  private writeKeyedFallback(key: string, value: unknown): boolean {
    if (key === '') {
      const root = JSON.stringify(sortJsonValue(value));
      if (root === undefined) return false;
      this.write(root);
      return true;
    }
    const prefix = `{${JSON.stringify(key)}:`;
    const wrapped = JSON.stringify({ [key]: sortJsonValue(value) });
    if (wrapped === '{}') return false;
    this.write(wrapped.slice(prefix.length, -1));
    return true;
  }

  private writeArray(items: readonly unknown[]): void {
    this.enter(items);
    try {
      this.write('[');
      for (let index = 0; index < items.length; index += 1) {
        if (index > 0) this.write(',');
        if (!this.writeValue(items[index], String(index))) this.write('null');
      }
      this.write(']');
    } finally {
      this.ancestors.delete(items);
    }
  }

  private writeRecord(record: Record<string, unknown>): void {
    this.enter(record);
    try {
      this.write('{');
      let emitted = 0;
      for (const key of sortedCanonicalRecordKeys(record)) {
        emitted = this.writeRecordEntry(key, record[key], emitted);
      }
      this.write('}');
    } finally {
      this.ancestors.delete(record);
    }
  }

  private writeRecordEntry(key: string, prop: unknown, emitted: number): number {
    if (!isJsonPropertyCandidate(prop)) return emitted;
    const prefix = `${emitted > 0 ? ',' : ''}${JSON.stringify(key)}:`;
    if (isStreamableScalar(prop)) {
      this.write(`${prefix}${JSON.stringify(prop)}`);
      return emitted + 1;
    }
    if (typeof prop === 'object' && prop !== null && isStreamableContainer(prop)) {
      this.write(prefix);
      this.writeValue(prop, key);
      return emitted + 1;
    }
    const holderPrefix = `{${JSON.stringify(key)}:`;
    const wrapped = JSON.stringify({ [key]: sortJsonValue(prop) });
    if (wrapped === '{}') return emitted;
    this.write(`${prefix}${wrapped.slice(holderPrefix.length, -1)}`);
    return emitted + 1;
  }

  private enter(container: object): void {
    if (this.ancestors.has(container)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    this.ancestors.add(container);
  }

  private flush(): void {
    if (this.buffer.length === 0) return;
    this.hash.update(this.buffer);
    this.buffer = '';
  }
}

const CANONICAL_ARRAY_INDEX = /^(?:0|[1-9]\d*)$/u;
const MAX_ARRAY_INDEX = 0xffffffff - 1;

/**
 * Matches `Object.keys(Object.fromEntries(Object.keys(record).sort()...))`:
 * ECMAScript `OrdinaryOwnPropertyKeys` places canonical array indices
 * (`0 <= index < 2^32 - 1`) in ascending numeric order ahead of string keys.
 */
function sortedCanonicalRecordKeys(record: Record<string, unknown>): string[] {
  const indices: number[] = [];
  const strings: string[] = [];
  for (const key of Object.keys(record)) {
    const index = canonicalArrayIndex(key);
    if (index !== undefined) indices.push(index);
    else strings.push(key);
  }
  indices.sort((left, right) => left - right);
  strings.sort();
  return [...indices.map(String), ...strings];
}

function canonicalArrayIndex(key: string): number | undefined {
  if (!CANONICAL_ARRAY_INDEX.test(key)) return undefined;
  const index = Number(key);
  return index <= MAX_ARRAY_INDEX ? index : undefined;
}

function isJsonPropertyCandidate(value: unknown): boolean {
  if (value === undefined || typeof value === 'symbol') return false;
  if (typeof value === 'function') return hasCallableToJson(value);
  return true;
}

function isStreamableScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  );
}

function hasCallableToJson(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'toJSON' in value &&
    typeof Reflect.get(value, 'toJSON') === 'function'
  );
}

function isStreamableContainer(value: object): boolean {
  return !hasCallableToJson(value) && (Array.isArray(value) || isPlainRecord(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value, sortJsonValue);
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortJsonValue(value[key])]),
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

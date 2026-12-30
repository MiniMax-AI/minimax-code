import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { publishFileIfAbsent, replaceFileAtomically } from '../../../infra/file/jsonl.js';

/**
 * Consecutive requests of one Session repeat almost everything: the provider body
 * keeps the old messages at the front and the fixed system and tools at the back,
 * and a new Call only inserts bytes in between. A delta stores those inserted bytes
 * and rebuilds the request as
 *
 *   base[0, prefixBytes) + inserted + base[base.length - suffixBytes, base.length)
 *
 * The splice works on raw UTF-8 bytes, so it is exact for every provider and never
 * parses the body. A base can itself be a delta; a full keyframe bounds the chain.
 */
export interface RequestDelta {
  readonly baseCallId: string;
  readonly prefixBytes: number;
  readonly suffixBytes: number;
}

/** What the event log records about one stored request. */
export interface StoredRequestRef {
  readonly byteLength?: number;
  readonly delta?: RequestDelta;
}

/** Rebuilding a request never applies more deltas than this. */
const MAX_REQUEST_DELTA_DEPTH = 64;

/** Equal-block comparison runs in native code; only the differing block is scanned bytewise. */
const COMPARE_BLOCK_BYTES = 64 * 1024;

export type PayloadFile = 'request' | 'response' | 'request-delta';

export function payloadPath(payloadDirectory: string, callId: string, file: PayloadFile): string {
  const extension = file === 'request-delta' ? 'request.delta' : `${file}.json`;
  return join(
    payloadDirectory,
    `${Buffer.from(callId, 'utf8').toString('base64url')}.${extension}`,
  );
}

/** Stored requests of one Session, in capture order, plus the newest one as the next base. */
export class RequestChainIndex {
  private readonly refs = new Map<string, StoredRequestRef & { readonly depth: number }>();
  private latest: { readonly callId: string; readonly depth: number } | undefined;

  record(callId: string, ref: StoredRequestRef): void {
    const depth = ref.delta
      ? (this.refs.get(ref.delta.baseCallId)?.depth ?? MAX_REQUEST_DELTA_DEPTH) + 1
      : 0;
    this.refs.set(callId, { ...ref, depth });
    this.latest = { callId, depth };
  }

  lookup(callId: string): StoredRequestRef | undefined {
    return this.refs.get(callId);
  }

  /** The base for the next delta, or undefined when the next request must be a keyframe. */
  nextBase(): string | undefined {
    if (!this.latest || this.latest.depth >= MAX_REQUEST_DELTA_DEPTH) return undefined;
    return this.latest.callId;
  }
}

/**
 * Store one request as a delta against the newest stored request when that saves
 * at least half of its bytes, and as a full keyframe otherwise.
 */
export async function publishRequestPayload(input: {
  readonly payloadDirectory: string;
  readonly index: RequestChainIndex;
  readonly callId: string;
  readonly json: string;
}): Promise<RequestDelta | undefined> {
  const current = Buffer.from(input.json, 'utf8');
  const delta = await deltaAgainstNewest(input.payloadDirectory, input.index, current);
  if (delta) {
    // A crash may have left this Call's delta against another base; the event is
    // not written yet, so replacing it is safe and keeps the bytes in step with it.
    await replaceFileAtomically(
      payloadPath(input.payloadDirectory, input.callId, 'request-delta'),
      delta.inserted,
    );
    return delta.ref;
  }
  await publishFileIfAbsent(payloadPath(input.payloadDirectory, input.callId, 'request'), current);
  return undefined;
}

async function deltaAgainstNewest(
  payloadDirectory: string,
  index: RequestChainIndex,
  current: Buffer,
): Promise<{ readonly ref: RequestDelta; readonly inserted: Buffer } | undefined> {
  const baseCallId = index.nextBase();
  if (baseCallId === undefined) return undefined;
  const base = await new RequestChainReader(payloadDirectory, (callId) =>
    index.lookup(callId),
  ).read(baseCallId);
  if (!base) return undefined;
  const splice = spliceBetween(base, current);
  if (splice.inserted.length * 2 > current.length) return undefined;
  return {
    ref: { baseCallId, prefixBytes: splice.prefixBytes, suffixBytes: splice.suffixBytes },
    inserted: splice.inserted,
  };
}

function spliceBetween(
  base: Buffer,
  current: Buffer,
): { readonly prefixBytes: number; readonly suffixBytes: number; readonly inserted: Buffer } {
  const shared = Math.min(base.length, current.length);
  const prefixBytes = commonPrefixBytes(base, current, shared);
  const suffixBytes = commonSuffixBytes(base, current, shared - prefixBytes);
  return {
    prefixBytes,
    suffixBytes,
    inserted: current.subarray(prefixBytes, current.length - suffixBytes),
  };
}

function commonPrefixBytes(left: Buffer, right: Buffer, limit: number): number {
  let matched = 0;
  while (matched < limit) {
    const end = Math.min(matched + COMPARE_BLOCK_BYTES, limit);
    if (!left.subarray(matched, end).equals(right.subarray(matched, end))) break;
    matched = end;
  }
  while (matched < limit && left[matched] === right[matched]) matched += 1;
  return matched;
}

function commonSuffixBytes(left: Buffer, right: Buffer, limit: number): number {
  let matched = 0;
  while (matched < limit) {
    const size = Math.min(COMPARE_BLOCK_BYTES, limit - matched);
    const leftEnd = left.length - matched;
    const rightEnd = right.length - matched;
    if (!left.subarray(leftEnd - size, leftEnd).equals(right.subarray(rightEnd - size, rightEnd))) {
      break;
    }
    matched += size;
  }
  while (matched < limit && left[left.length - 1 - matched] === right[right.length - 1 - matched]) {
    matched += 1;
  }
  return matched;
}

interface ChainLink {
  readonly callId: string;
  readonly delta: RequestDelta;
  readonly byteLength: number | undefined;
}

/**
 * Rebuild stored requests of one Session. A missing file, an over-long chain or a
 * length mismatch yields undefined, never a guessed body.
 *
 * Reading requests in capture order is O(1) per request: each delta's base is the
 * request rebuilt just before it, which the reader keeps until the next read.
 */
export class RequestChainReader {
  private recent: { readonly callId: string; readonly bytes: Buffer } | undefined;

  constructor(
    private readonly payloadDirectory: string,
    private readonly lookup: (callId: string) => StoredRequestRef | undefined,
  ) {}

  async read(callId: string): Promise<Buffer | undefined> {
    const chain = this.chainTo(callId);
    if (!chain) return undefined;
    let bytes =
      chain.start === this.recent?.callId
        ? this.recent.bytes
        : await this.readKeyframe(chain.start);
    for (const link of chain.links) {
      if (!bytes) return undefined;
      bytes = await this.applyLink(bytes, link);
    }
    if (bytes) this.recent = { callId, bytes };
    return bytes;
  }

  /** Deltas from the nearest rebuilt or full request up to callId, oldest first. */
  private chainTo(
    callId: string,
  ): { readonly start: string; readonly links: readonly ChainLink[] } | undefined {
    const links: ChainLink[] = [];
    let cursor = callId;
    for (let step = 0; step <= MAX_REQUEST_DELTA_DEPTH; step += 1) {
      const ref = this.lookup(cursor);
      if (!ref) return undefined;
      if (cursor === this.recent?.callId || !ref.delta) {
        return { start: cursor, links: links.reverse() };
      }
      links.push({ callId: cursor, delta: ref.delta, byteLength: ref.byteLength });
      cursor = ref.delta.baseCallId;
    }
    return undefined;
  }

  private async readKeyframe(callId: string): Promise<Buffer | undefined> {
    const bytes = await readOptional(payloadPath(this.payloadDirectory, callId, 'request'));
    return bytes && matchesLength(bytes, this.lookup(callId)?.byteLength) ? bytes : undefined;
  }

  private async applyLink(base: Buffer, link: ChainLink): Promise<Buffer | undefined> {
    const inserted = await readOptional(
      payloadPath(this.payloadDirectory, link.callId, 'request-delta'),
    );
    const { prefixBytes, suffixBytes } = link.delta;
    if (!inserted || prefixBytes + suffixBytes > base.length) return undefined;
    const bytes = Buffer.concat([
      base.subarray(0, prefixBytes),
      inserted,
      base.subarray(base.length - suffixBytes),
    ]);
    return matchesLength(bytes, link.byteLength) ? bytes : undefined;
  }
}

function matchesLength(bytes: Buffer, byteLength: number | undefined): boolean {
  return byteLength === undefined || bytes.length === byteLength;
}

async function readOptional(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch {
    return undefined;
  }
}

export function decodeRequestDelta(value: unknown): RequestDelta | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'object' ||
    value === null ||
    !isNonEmptyString(Reflect.get(value, 'baseCallId')) ||
    !isByteCount(Reflect.get(value, 'prefixBytes')) ||
    !isByteCount(Reflect.get(value, 'suffixBytes'))
  ) {
    throw new Error('invalid request delta');
  }
  return {
    baseCallId: Reflect.get(value, 'baseCallId') as string,
    prefixBytes: Reflect.get(value, 'prefixBytes') as number,
    suffixBytes: Reflect.get(value, 'suffixBytes') as number,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

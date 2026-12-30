import type {
  RuntimeTransportAbortFrame,
  RuntimeTransportRequestFrame,
  RuntimeTransportResponseStartFrame,
  RuntimeTransportStreamChunkFrame,
  RuntimeTransportStreamCreditFrame,
  RuntimeTransportStreamDoneFrame,
  RuntimeTransportStreamErrorFrame,
} from './frames.js';

/** JSON-safe representation of one binary RuntimeTransport payload. */
export interface RuntimeTransportWireBinaryPayload {
  readonly encoding: 'base64';
  readonly data: string;
}

/** Payload shape that is actually serialized inside a JSON transport envelope. */
export type RuntimeTransportWirePayload = string | RuntimeTransportWireBinaryPayload;

export interface RuntimeTransportWireRequestFrame extends Omit<
  RuntimeTransportRequestFrame,
  'body'
> {
  readonly body?: RuntimeTransportWirePayload;
}

export type RuntimeTransportWireClientFrame =
  | RuntimeTransportWireRequestFrame
  | RuntimeTransportStreamCreditFrame
  | RuntimeTransportAbortFrame;

export interface RuntimeTransportWireStreamChunkFrame extends Omit<
  RuntimeTransportStreamChunkFrame,
  'payload'
> {
  readonly payload: RuntimeTransportWirePayload;
}

export type RuntimeTransportWireServerFrame =
  | RuntimeTransportResponseStartFrame
  | RuntimeTransportWireStreamChunkFrame
  | RuntimeTransportStreamDoneFrame
  | RuntimeTransportStreamErrorFrame;

export type RuntimeTransportWirePayloadDecodeResult =
  | { readonly ok: true; readonly value: string | Uint8Array }
  | { readonly ok: false; readonly reason: 'invalidType' | 'invalidBase64' };

/** Encode an internal structured-clone payload for a JSON wire. */
export function encodeRuntimeTransportWirePayload(
  payload: string | Uint8Array,
): RuntimeTransportWirePayload {
  if (typeof payload === 'string') return payload;
  return {
    encoding: 'base64',
    data: Buffer.from(payload).toString('base64'),
  };
}

/** Decode and validate one untrusted JSON wire payload. */
export function decodeRuntimeTransportWirePayload(
  value: unknown,
): RuntimeTransportWirePayloadDecodeResult {
  if (typeof value === 'string') return { ok: true, value };
  if (!isRecord(value) || value.encoding !== 'base64' || typeof value.data !== 'string') {
    return { ok: false, reason: 'invalidType' };
  }
  if (!isCanonicalBase64(value.data)) return { ok: false, reason: 'invalidBase64' };
  return { ok: true, value: Uint8Array.from(Buffer.from(value.data, 'base64')) };
}

function isCanonicalBase64(value: string): boolean {
  if (
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)
  ) {
    return false;
  }
  return Buffer.from(value, 'base64').toString('base64') === value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import {
  callMatrixToolRaw,
  MATRIX_TOOL_PATHS,
  MATRIX_WEB_FETCH_TOOL_NAME,
  type MatrixToolLogger,
} from '@mavis/agent-tools/desktop';

import { ACCOUNT_ON_HOLD_CODE } from '@mavis/agent-tools/desktop';
import { LocalMatrixClient, type LocalMatrixClientOptions } from '../../matrix/index.js';

/**
 * Normalized outcome of one server read. Every branch is a routing decision the
 * router owns; this client only speaks the wire protocol.
 */
export type ServerReadOutcome =
  | {
      readonly kind: 'ok';
      readonly content: string;
      readonly title?: string;
      readonly finalUrl?: string;
      readonly provider?: string;
      readonly cacheHit?: boolean;
      readonly fetchedAtMs?: number;
    }
  | {
      readonly kind: 'status';
      readonly status: ServerReadStatus;
      readonly retryAfterMs?: number;
    }
  /** The server declined this account for now; the router backs off. */
  | { readonly kind: 'quota'; readonly retryAfterMs?: number }
  /**
   * The account is on hold. A refusal of this account says nothing about the
   * server's health, so the router must not count it against the breaker.
   */
  | { readonly kind: 'account_hold' }
  /** Transport or protocol failure; the router counts it against the breaker. */
  | { readonly kind: 'failure' };

const SERVER_READ_STATUSES = [
  'non_html',
  'unreachable',
  'empty_content',
  'blocked',
  'invalid_url',
  'quota_exceeded',
  'not_enabled',
  'busy',
  'provider_error',
] as const;

export type ServerReadStatus = (typeof SERVER_READ_STATUSES)[number];

function isServerReadStatus(status: string): status is ServerReadStatus {
  return (SERVER_READ_STATUSES as readonly string[]).includes(status);
}

/** Insufficient credits, reported by the gateway rather than the reader. */
const INSUFFICIENT_CREDITS_STATUS_CODE = 402;

export interface ServerWebFetchReaderOptions extends LocalMatrixClientOptions {
  readonly matrixLogger?: MatrixToolLogger;
}

export interface ServerReadContext {
  readonly sessionId: string;
  readonly turnId: string;
}

export class ServerWebFetchReader {
  private readonly client: LocalMatrixClient;
  private readonly matrixLogger: MatrixToolLogger | undefined;

  constructor(options: ServerWebFetchReaderOptions = {}) {
    const { matrixLogger, ...clientOptions } = options;
    this.client = new LocalMatrixClient(clientOptions);
    this.matrixLogger = matrixLogger;
  }

  async read(
    ctx: ServerReadContext,
    url: string,
    signal?: AbortSignal,
  ): Promise<ServerReadOutcome> {
    const call = await callMatrixToolRaw({
      toolName: MATRIX_WEB_FETCH_TOOL_NAME,
      path: MATRIX_TOOL_PATHS[MATRIX_WEB_FETCH_TOOL_NAME],
      input: { url },
      ctx: { sessionId: ctx.sessionId, turnId: ctx.turnId, matrixLogger: this.matrixLogger },
      archonServer: this.client,
      ...(signal ? { signal } : {}),
    });
    if (!call.ok) return readFailure(call.result.details);
    return readPayload(call.response);
  }
}

function readFailure(details: Record<string, unknown> | undefined): ServerReadOutcome {
  const statusCode = details?.status_code;
  const httpStatus = details?.http_status;
  if (
    statusCode === INSUFFICIENT_CREDITS_STATUS_CODE ||
    httpStatus === INSUFFICIENT_CREDITS_STATUS_CODE
  ) {
    return { kind: 'quota' };
  }
  if (details?.error_code === ACCOUNT_ON_HOLD_CODE) return { kind: 'account_hold' };
  return { kind: 'failure' };
}

function readPayload(payload: Record<string, unknown>): ServerReadOutcome {
  const status = typeof payload.status === 'string' ? payload.status : '';
  if (status === 'ok') return readOkPayload(payload);
  if (!isServerReadStatus(status)) return { kind: 'failure' };

  const retryAfterMs = readRetryAfterMs(payload.retry_after_ms);
  if (status === 'quota_exceeded') {
    return { kind: 'quota', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  return {
    kind: 'status',
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function readOkPayload(payload: Record<string, unknown>): ServerReadOutcome {
  const content = typeof payload.content === 'string' ? payload.content : '';
  // An ok without readable text must not reach the model as a successful read.
  if (!content.trim()) return { kind: 'status', status: 'empty_content' };
  return {
    kind: 'ok',
    content,
    ...optionalString('title', payload.title),
    ...optionalString('finalUrl', payload.final_url),
    ...optionalString('provider', payload.provider),
    ...(typeof payload.cache_hit === 'boolean' ? { cacheHit: payload.cache_hit } : {}),
    ...optionalTimestampMs(payload.fetched_at_ms),
  };
}

/** A retry window must move time forward; zero or negative means "not given". */
function readRetryAfterMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Largest timestamp a JavaScript Date can represent (ECMA-262 time value range). */
const MAX_DATE_MS = 8.64e15;

function optionalTimestampMs(value: unknown): { fetchedAtMs?: number } {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_DATE_MS
    ? { fetchedAtMs: value }
    : {};
}

function optionalString(key: string, value: unknown): Record<string, string> {
  return typeof value === 'string' && value.length > 0 ? { [key]: value } : {};
}

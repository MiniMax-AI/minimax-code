export const PEER_RUNTIME_ERROR_CODES = {
  UNSUPPORTED_HOST: 'PEER_RUNTIME_UNSUPPORTED_HOST',
  UNAVAILABLE: 'PEER_RUNTIME_UNAVAILABLE',
  OUTDATED: 'PEER_RUNTIME_OUTDATED',
  IDENTITY_CHANGED: 'PEER_IDENTITY_CHANGED',
  DISPATCH_UNCONFIRMED: 'ASSIGNMENT_DISPATCH_UNCONFIRMED',
  TAKEOVER_CROSS_RUNTIME: 'ASSIGNMENT_TAKEOVER_CROSS_RUNTIME',
  CAPABILITY_MISSING: 'RUNTIME_CAPABILITY_MISSING',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  ATTACHMENT_REFUSED: 'ASSIGNMENT_ATTACHMENT_REFUSED',
  ATTACHMENT_UPLOAD_FAILED: 'ATTACHMENT_UPLOAD_FAILED',
  ATTACHMENT_FOLDER_UNSUPPORTED: 'ATTACHMENT_FOLDER_UNSUPPORTED',
  EXECUTOR_UNAVAILABLE: 'ASSIGNMENT_EXECUTOR_UNAVAILABLE',
} as const;

type PeerRuntimeErrorCode =
  (typeof PEER_RUNTIME_ERROR_CODES)[keyof typeof PEER_RUNTIME_ERROR_CODES];

export interface PeerRuntimeErrorOptions {
  readonly runtimeId?: string;
  readonly retryable?: boolean;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

const KNOWN_PEER_ERROR_CODES: ReadonlySet<string> = new Set(
  Object.values(PEER_RUNTIME_ERROR_CODES),
);

export class PeerRuntimeError extends Error {
  readonly code: PeerRuntimeErrorCode;
  readonly runtimeId?: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(code: PeerRuntimeErrorCode, message: string, options: PeerRuntimeErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PeerRuntimeError';
    this.code = code;
    this.retryable = options.retryable ?? isRetryablePeerErrorCode(code);
    if (options.runtimeId !== undefined) this.runtimeId = options.runtimeId;
    if (options.status !== undefined) this.status = options.status;
    if (options.details !== undefined) this.details = options.details;
  }
}

function isRetryablePeerErrorCode(code: PeerRuntimeErrorCode): boolean {
  return (
    code === PEER_RUNTIME_ERROR_CODES.UNAVAILABLE ||
    code === PEER_RUNTIME_ERROR_CODES.EXECUTOR_UNAVAILABLE ||
    code === PEER_RUNTIME_ERROR_CODES.DISPATCH_UNCONFIRMED ||
    code === PEER_RUNTIME_ERROR_CODES.ATTACHMENT_UPLOAD_FAILED
  );
}

/**
 * Classifies transport / HTTP failures coming back from a remote peer Runtime into
 * the structured PeerRuntimeError taxonomy (plan §4.3).
 */
function buildPeerErrorOptions(
  error: unknown,
  runtimeId: string | undefined,
  code: string | undefined,
  message: string,
): PeerRuntimeErrorOptions {
  const status = readErrorStatus(error) ?? (code ? executorStatuses.get(code) : undefined);
  const details = code === PEER_RUNTIME_ERROR_CODES.CAPABILITY_MISSING
    ? extractTrailingJsonObject(message)
    : undefined;
  return {
    ...(details ? { details } : {}),
    ...(runtimeId !== undefined ? { runtimeId } : {}),
    ...(status !== undefined ? { status } : {}),
    cause: error,
  };
}

function extractTrailingJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.lastIndexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const executorStatuses = new Map<string, number>([
  [PEER_RUNTIME_ERROR_CODES.ATTACHMENT_REFUSED, 400],
  [PEER_RUNTIME_ERROR_CODES.CAPABILITY_MISSING, 422],
  [PEER_RUNTIME_ERROR_CODES.MODEL_UNAVAILABLE, 422],
  [PEER_RUNTIME_ERROR_CODES.EXECUTOR_UNAVAILABLE, 503],
]);

export function mapPeerTransportError(error: unknown, runtimeId?: string): PeerRuntimeError {
  if (error instanceof PeerRuntimeError) return error;

  const message = error instanceof Error ? error.message : String(error);
  const code = readErrorCode(error) ?? [...executorStatuses.keys()].find((key) => message.includes(key));
  const opts = buildPeerErrorOptions(error, runtimeId, code, message);
  const { status } = opts;

  if (code && KNOWN_PEER_ERROR_CODES.has(code)) {
    return new PeerRuntimeError(code as PeerRuntimeErrorCode, message || code, opts);
  }
  if (status === 501 || isRouteNotFound(status, code, message)) {
    return new PeerRuntimeError(
      PEER_RUNTIME_ERROR_CODES.OUTDATED,
      'Remote MCode does not support assignment execution; upgrade MCode on the SSH host.',
      opts,
    );
  }
  return new PeerRuntimeError(
    PEER_RUNTIME_ERROR_CODES.UNAVAILABLE,
    message || 'SSH peer runtime is unavailable.',
    opts,
  );
}

function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate =
    (error as { status?: unknown; statusCode?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode;
  return typeof candidate === 'number' && Number.isInteger(candidate) ? candidate : undefined;
}

function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  const direct = readStringField(record, 'key') ?? readStringField(record, 'code');
  if (direct) return direct;
  const nested = record.body ?? record.data;
  if (!nested || typeof nested !== 'object') return undefined;
  const nestedRecord = nested as Record<string, unknown>;
  return readStringField(nestedRecord, 'key') ?? readStringField(nestedRecord, 'code') ?? readStringField(nestedRecord, 'error');
}

function isRouteNotFound(
  status: number | undefined,
  code: string | undefined,
  message: string,
): boolean {
  if (status !== 404 || code === 'ASSIGNMENT_NOT_FOUND') return false;
  if (code === 'NOT_FOUND' || code === 'ROUTE_NOT_FOUND' || code === 'not_found') return true;
  return /route not found|not found|404/iu.test(message);
}

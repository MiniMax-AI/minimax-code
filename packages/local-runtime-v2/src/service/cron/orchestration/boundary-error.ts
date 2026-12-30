/**
 * What a failed Run keeps of the error a delivery boundary reported: a code and a short
 * message, with request text, credentials, local paths and stack frames left out.
 */

export const SESSION_DELIVERY_ERROR = 'Cron session delivery failed';
const MAX_BOUNDARY_ERROR_LENGTH = 256;
const MIN_REQUEST_TEXT_FRAGMENT_LENGTH = 24;

export function sanitizeErrorCode(value: unknown, requestText: string): string | undefined {
  if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value)) return undefined;
  if (
    containsRequestText(value, requestText) ||
    containsRequestText(value.replaceAll('_', ' '), requestText)
  ) {
    return undefined;
  }
  return value;
}

export function sanitizeBoundaryError(value: unknown, requestText: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const compact = compactBoundaryText(value);
  if (compact.length === 0) return undefined;
  if (containsSensitiveErrorData(compact) || containsRequestText(compact, requestText)) {
    return SESSION_DELIVERY_ERROR;
  }
  return compact.slice(0, MAX_BOUNDARY_ERROR_LENGTH);
}

function compactBoundaryText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsRequestText(error: string, requestText: string): boolean {
  const request = compactBoundaryText(requestText);
  if (request.length === 0) return false;

  const normalizedError = error.toLowerCase();
  const normalizedRequest = request.toLowerCase();
  if (normalizedError.includes(normalizedRequest)) return true;
  if (
    normalizedError.length < MIN_REQUEST_TEXT_FRAGMENT_LENGTH ||
    normalizedRequest.length < MIN_REQUEST_TEXT_FRAGMENT_LENGTH
  ) {
    return false;
  }
  for (
    let start = 0;
    start <= normalizedError.length - MIN_REQUEST_TEXT_FRAGMENT_LENGTH;
    start += 1
  ) {
    const fragment = normalizedError.slice(start, start + MIN_REQUEST_TEXT_FRAGMENT_LENGTH);
    if (normalizedRequest.includes(fragment)) return true;
  }
  return false;
}

function containsSensitiveErrorData(value: string): boolean {
  return (
    /\b(?:authorization|bearer|credential|password|prompt|secret|token|api[_-]?key)\b\s*[:=]/i.test(
      value,
    ) ||
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/i.test(value) ||
    /\bsk-[A-Za-z0-9_-]{8,}\b/.test(value) ||
    /\bfile:\/\/\S+/i.test(value) ||
    /(?:^|\s|\()(?:\/(?:Users|home|private|tmp|var|etc)\/|[A-Za-z]:\\)/.test(value) ||
    /\s+at\s+[^\s]+\s+\([^)]*:\d+:\d+\)/.test(value)
  );
}

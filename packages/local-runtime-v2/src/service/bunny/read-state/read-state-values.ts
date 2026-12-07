/** A request the read-state owner refuses; `status` is the HTTP status it answers with. */
export class BunnyReadStateError extends Error {
  constructor(
    readonly status: 400,
    readonly code: 'INVALID_ARGUMENTS',
    message: string,
  ) {
    super(message);
    this.name = 'BunnyReadStateError';
  }
}

const ID_LIMIT = 512;
/** Desktop compacts its read history to about 2000 replies; this leaves wide headroom. */
const STATE_LIMIT = 4 * 1024 * 1024;

export function requiredId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > ID_LIMIT)
    throw invalid(`${field} is required`);
  return value;
}

/** Desktop's read structure is opaque here; it only has to be a bounded JSON object. */
export function requiredState(value: unknown): string {
  if (typeof value !== 'string' || value.length > STATE_LIMIT)
    throw invalid('state_json must be a JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid('state_json must be a JSON object');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw invalid('state_json must be a JSON object');
  return value;
}

export function invalid(message: string): BunnyReadStateError {
  return new BunnyReadStateError(400, 'INVALID_ARGUMENTS', message);
}

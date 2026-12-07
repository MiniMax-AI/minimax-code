/** Node budget for the bounded walks over tool payloads. */
export interface WalkBudget {
  nodes: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Tool payloads arrive as JSON strings on the wire and as objects in PTC records. */
export function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

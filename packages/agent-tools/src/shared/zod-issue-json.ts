import type { z } from 'zod';

/**
 * Projects ZodIssue[] into plain JSON-compatible objects (Object.prototype / Array).
 *
 * `z.union` produces `ZodInvalidUnionIssue`, whose `unionErrors` array holds
 * `ZodError` instances (subclasses of `Error`). Keeping raw `ZodError` objects in
 * `ToolResult.details` breaks `captureSemanticSnapshot` during same-turn compaction
 * ("Semantic identity values must contain only plain objects and arrays."), while
 * `JSON.stringify` turns `ZodError` into `{}` because its `issues` getter is on the
 * prototype. Converting each nested `ZodError` into `{ issues: ... }` fixes both.
 */
export function serializeZodIssues(issues: readonly z.ZodIssue[]): Array<Record<string, unknown>> {
  return issues.map(serializeOneIssue);
}

function serializeOneIssue(issue: z.ZodIssue): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(issue)) {
    if (key === 'unionErrors' && Array.isArray(value)) {
      out.unionErrors = value.map((entry: unknown) => {
        const subIssues =
          entry && typeof entry === 'object' && 'issues' in entry && Array.isArray(entry.issues)
            ? (entry.issues as readonly z.ZodIssue[])
            : [];
        return { issues: serializeZodIssues(subIssues) };
      });
      continue;
    }
    const sanitized = toPlainJsonValue(value);
    if (sanitized !== undefined) {
      out[key] = sanitized;
    }
  }
  return out;
}

function toPlainJsonValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => toPlainJsonValue(item) ?? null);
  }
  if (value && typeof value === 'object') {
    if (value instanceof Error) {
      return { name: value.name, message: value.message };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const child = toPlainJsonValue(v);
      if (child !== undefined) out[k] = child;
    }
    return out;
  }
  return undefined;
}

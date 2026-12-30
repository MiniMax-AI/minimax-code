/**
 * Read the referenced session out of a user message.
 *
 * Mirrors `packages/ui/src/mentions/session-reference.ts`, which serialises the
 * block the user picks in the composer.
 */

import { sshProjectIdFromRuntimeId } from '@mavis/shared/desktop-runtime';
import type { ReferenceTarget } from './types.js';
import { isRecord, readString } from './values.js';

const REFERENCE_PATTERN = /<session-reference>([^\n]*?)<\/session-reference>/gu;

export function readSessionReferenceTarget(content: string): ReferenceTarget | undefined {
  if (typeof content !== 'string' || !content.includes('<session-reference>')) return undefined;
  for (const match of content.matchAll(REFERENCE_PATTERN)) {
    const parsed = parseReferenceJson(match[1]);
    if (parsed) return parsed;
  }
  return undefined;
}

function parseReferenceJson(raw: string | undefined): ReferenceTarget | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return undefined;
    const sessionId = readString(value.id);
    if (!sessionId) return undefined;
    const source = readString(value.source);
    const runtimeId = source && sshProjectIdFromRuntimeId(source) ? source : undefined;
    return runtimeId ? { sessionId, runtimeId } : { sessionId };
  } catch {
    return undefined;
  }
}

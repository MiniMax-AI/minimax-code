import { LocalMemoryError, type LocalMemoryReadResult } from '../files/types.js';
import { emitResourceAmbiguityTelemetry, type SubagentTelemetryHost } from '../../agent/index.js';

export interface MemoryReadScope {
  canonicalName: string;
  sourceNames: readonly string[];
}

export interface MemorySourceCandidate<T> {
  sourceAgent: string;
  value: T;
}

export type MainMemoryResourceCandidate = MemorySourceCandidate<LocalMemoryReadResult>;

export function selectMainMemoryResource(
  candidates: readonly MainMemoryResourceCandidate[],
  canonicalName: string,
  telemetryHost?: SubagentTelemetryHost,
): MainMemoryResourceCandidate {
  const canonical = candidates.find(({ sourceAgent }) => sourceAgent === canonicalName);
  // An existing canonical file is authoritative, including an explicitly saved
  // empty value. Only a missing file may fall back to a compatible source.
  if (canonical?.value.updatedAt !== undefined) return canonical;

  const compatibleWithContent = candidates.filter(
    ({ sourceAgent, value }) => sourceAgent !== canonicalName && value.content.trim().length > 0,
  );
  const soleCompatibleWithContent = compatibleWithContent[0];
  if (compatibleWithContent.length === 1 && soleCompatibleWithContent) {
    return soleCompatibleWithContent;
  }
  if (compatibleWithContent.length > 1) {
    throwAmbiguousMemory(
      'main',
      compatibleWithContent.map(({ sourceAgent }) => sourceAgent),
      telemetryHost,
    );
  }

  const existing = candidates.find(({ value }) => value.updatedAt !== undefined);
  if (existing) return existing;
  if (canonical) return canonical;
  if (candidates[0]) return candidates[0];
  throw new LocalMemoryError('MEMORY_SOURCE_UNAVAILABLE', 'memory source unavailable');
}

export class AmbiguousAgentMemoryError extends LocalMemoryError {
  constructor(
    readonly resource: string,
    readonly sourceNames: readonly string[],
  ) {
    super(
      'AMBIGUOUS_AGENT_RESOURCE',
      `Memory ${resource} is ambiguous across sources: ${sourceNames.join(', ')}`,
    );
  }
}

export function readMemorySources<T>(
  sourceNames: readonly string[],
  read: (sourceAgent: string) => Promise<T>,
): Promise<Array<MemorySourceCandidate<T>>> {
  return Promise.all(
    sourceNames.map(async (sourceAgent) => ({
      sourceAgent,
      value: await read(sourceAgent),
    })),
  );
}

export function selectMemorySource<T>(
  candidates: readonly MemorySourceCandidate<T>[],
  canonicalName: string,
  resource: string,
  telemetryHost?: SubagentTelemetryHost,
): MemorySourceCandidate<T> | undefined {
  const canonical = candidates.find(({ sourceAgent }) => sourceAgent === canonicalName);
  if (canonical) return canonical;
  if (candidates.length <= 1) return candidates[0];
  throwAmbiguousMemory(
    resource,
    candidates.map(({ sourceAgent }) => sourceAgent),
    telemetryHost,
  );
}

export function mergeMemorySources<T>(
  candidates: readonly MemorySourceCandidate<T>[],
  canonicalName: string,
  keyOf: (value: T) => string,
  { resource, telemetryHost }: { resource: string; telemetryHost?: SubagentTelemetryHost },
): Array<MemorySourceCandidate<T>> {
  const merged = new Map<string, MemorySourceCandidate<T>>();
  for (const candidate of candidates) {
    const key = keyOf(candidate.value);
    const current = merged.get(key);
    if (!current) {
      merged.set(key, candidate);
      continue;
    }
    if (current.sourceAgent === candidate.sourceAgent) continue;
    if (current.sourceAgent === canonicalName) continue;
    if (candidate.sourceAgent === canonicalName) {
      merged.set(key, candidate);
      continue;
    }
    throwAmbiguousMemory(
      `${resource}:${key}`,
      [current.sourceAgent, candidate.sourceAgent],
      telemetryHost,
    );
  }
  return [...merged.values()];
}

/** @internal Exported only for focused tests. */
export function throwAmbiguousMemory(
  resource: string,
  sourceNames: readonly string[],
  telemetryHost?: SubagentTelemetryHost,
): never {
  emitResourceAmbiguityTelemetry(telemetryHost, 'memory', new Set(sourceNames).size);
  throw new AmbiguousAgentMemoryError(resource, [...new Set(sourceNames)]);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

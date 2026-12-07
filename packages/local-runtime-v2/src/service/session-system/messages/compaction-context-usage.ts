import {
  CONTEXT_USAGE_COMPONENT_KINDS,
  type ContextUsageComponent,
  type ContextUsageComponentKind,
  type ContextUsageSnapshot,
} from '@mavis/agent-core/protocol';

/**
 * Immediate post-compaction Context Usage estimate. Carried alongside the
 * compaction fact so Context Usage surfaces can drop right away instead of
 * waiting for the next provider-anchored turn.
 */
export interface SessionPostCompactionContextUsage extends ContextUsageSnapshot {
  readonly totalCountSource: 'LOCAL_ESTIMATE';
}

/** Reads the local estimate a committed compaction reports, or nothing when it is malformed. */
export function readPostCompactionContextUsage(
  value: unknown,
): SessionPostCompactionContextUsage | undefined {
  if (!isRecord(value)) return undefined;
  const contextWindowTokens = readNonNegativeNumber(value.contextWindowTokens);
  const usedTokens = readNonNegativeNumber(value.usedTokens);
  if (
    contextWindowTokens === undefined ||
    usedTokens === undefined ||
    value.totalCountSource !== 'LOCAL_ESTIMATE'
  ) {
    return undefined;
  }
  const components = readContextUsageComponents(value.components);
  if (!components) return undefined;
  return {
    contextWindowTokens,
    usedTokens,
    totalCountSource: 'LOCAL_ESTIMATE',
    components,
  };
}

function readContextUsageComponents(value: unknown): readonly ContextUsageComponent[] | undefined {
  if (!Array.isArray(value) || value.length !== CONTEXT_USAGE_COMPONENT_KINDS.length) {
    return undefined;
  }
  const components = value.flatMap((component): ContextUsageComponent[] => {
    if (!isRecord(component) || !isContextUsageComponentKind(component.kind)) return [];
    const tokens = readNonNegativeNumber(component.tokens);
    return tokens === undefined ? [] : [{ kind: component.kind, tokens }];
  });
  return components.length === CONTEXT_USAGE_COMPONENT_KINDS.length &&
    new Set(components.map((component) => component.kind)).size ===
      CONTEXT_USAGE_COMPONENT_KINDS.length
    ? components
    : undefined;
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isContextUsageComponentKind(value: unknown): value is ContextUsageComponentKind {
  return CONTEXT_USAGE_COMPONENT_KINDS.some((kind) => kind === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

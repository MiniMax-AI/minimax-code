import type { LocalModelConfig } from '../contracts.js';
import { readModelAccessMetadata } from '../model-access/projection.js';
import { failoverPlan, type FailoverMembershipDeps } from './pool-config.js';

function minimum(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? undefined : Math.min(a, b);
}
function mergeModel(a: LocalModelConfig, b: LocalModelConfig): LocalModelConfig {
  const context = minimum(a.limit?.context, b.limit?.context);
  const output = minimum(a.limit?.output, b.limit?.output);
  return {
    ...a,
    thinking: {
      ...a.thinking,
      effortOptions: [
        ...new Set([...(a.thinking?.effortOptions ?? []), ...(b.thinking?.effortOptions ?? [])]),
      ],
    },
    modalities: {
      ...a.modalities,
      input: [
        ...new Set([...(a.modalities?.input ?? ['text']), ...(b.modalities?.input ?? ['text'])]),
      ],
    },
    limit: { ...(context ? { context } : {}), ...(output ? { output } : {}) },
  };
}
/** Display union only. Every actual call rechecks one complete member capability matrix. */
export function poolCatalog(
  deps: FailoverMembershipDeps,
  key: string,
): Record<string, LocalModelConfig> {
  const tree = deps.config().custom_provider ?? {};
  const root = readModelAccessMetadata(tree[key])?.groupEntryKey ?? key;
  const plan = failoverPlan(deps, root);
  if (!plan?.grouped) return tree[key]?.models ?? {};
  const out = memberUnion(tree, root, plan.members);
  const preferences = tree[root]?.options?.modelAccess as
    | { modelEnabled?: Record<string, boolean>; modelOrder?: unknown }
    | undefined;
  for (const [id, model] of Object.entries(out))
    if (preferences?.modelEnabled?.[id] === false) model.enabled = false;
  const order = Array.isArray(preferences?.modelOrder)
    ? preferences.modelOrder.filter(
        (id): id is string => typeof id === 'string' && Object.hasOwn(out, id),
      )
    : [];
  return orderedCatalog(out, order);
}

/** Every member's models, less those deleted on the group root (another account may list them). */
function memberUnion(
  tree: NonNullable<ReturnType<FailoverMembershipDeps['config']>['custom_provider']>,
  root: string,
  members: readonly { readonly providerKey: string }[],
): Record<string, LocalModelConfig> {
  const out: Record<string, LocalModelConfig> = {};
  for (const member of members) addModels(out, tree[member.providerKey]?.models);
  for (const id of readModelAccessMetadata(tree[root])?.removedModels ?? []) delete out[id];
  return out;
}

function orderedCatalog(
  out: Record<string, LocalModelConfig>,
  order: readonly string[],
): Record<string, LocalModelConfig> {
  const ordered: Record<string, LocalModelConfig> = {};
  for (const id of [...order, ...Object.keys(out)]) {
    const model = out[id];
    if (model) ordered[id] = model;
  }
  return ordered;
}

function addModels(
  out: Record<string, LocalModelConfig>,
  models: Record<string, LocalModelConfig> = {},
): void {
  for (const [id, model] of Object.entries(models)) {
    const old = out[id];
    out[id] = old
      ? { ...mergeModel(old, model), enabled: old.enabled !== false || model.enabled !== false }
      : structuredClone(model);
  }
}

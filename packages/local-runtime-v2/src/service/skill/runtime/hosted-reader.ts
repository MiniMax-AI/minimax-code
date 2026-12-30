import type {
  HostedRuntimeSkillContext,
  HostedRuntimeSkillScope,
  LocalRuntimeSkillScope,
  RuntimeSkillCapability,
} from '../contracts.js';
import { resolveFeatureAwareBuiltinSkillNames } from './feature-owned-skills.js';

/** Keep list and catalog on one turn snapshot, independently for each hosted consumer. */
export function createHostedSkillReads(
  reads: Pick<RuntimeSkillCapability, 'listRuntimeSkills' | 'listCatalogEntries'>,
): Pick<RuntimeSkillCapability, 'listHostedRuntimeSkills' | 'listHostedCatalogEntries'> {
  const consumers = new WeakMap<
    HostedRuntimeSkillContext,
    WeakMap<HostedRuntimeSkillScope, LocalRuntimeSkillScope>
  >();
  const resolveScope = (
    scope: HostedRuntimeSkillScope,
    context: HostedRuntimeSkillContext,
  ): LocalRuntimeSkillScope => {
    let snapshots = consumers.get(context);
    if (!snapshots) {
      snapshots = new WeakMap();
      consumers.set(context, snapshots);
    }
    const existing = snapshots.get(scope);
    if (existing) return existing;
    const resolved = resolveHostedCatalogScope(scope, context);
    snapshots.set(scope, resolved);
    return resolved;
  };
  return {
    listHostedRuntimeSkills: (scope, context) =>
      reads.listRuntimeSkills(resolveScope(scope, context)),
    listHostedCatalogEntries: (scope, context) =>
      reads.listCatalogEntries(resolveScope(scope, context)),
  };
}

function resolveHostedCatalogScope(
  scope: HostedRuntimeSkillScope,
  context: HostedRuntimeSkillContext,
): LocalRuntimeSkillScope {
  const base = {
    agentName: scope.agentName,
    workspaceDir: scope.workspaceDir,
    ...(scope.computerUseActive === undefined
      ? {}
      : { computerUseActive: scope.computerUseActive }),
    ...(scope.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(scope.expectedAgentInstanceId
      ? { expectedAgentInstanceId: scope.expectedAgentInstanceId }
      : {}),
    ...(scope.skipAgentResolution ? { skipAgentResolution: true } : {}),
    ...(scope.allowedSkillNames === undefined
      ? {}
      : { allowedSkillNames: scope.allowedSkillNames }),
    ...(scope.allowedExtensionSkillNames === undefined
      ? {}
      : { allowedExtensionSkillNames: scope.allowedExtensionSkillNames }),
  };
  const selection = scope.agentPolicy ? resolveHostedSelection(scope, context) : {};
  return {
    ...base,
    ...selection,
  };
}

/**
 * The scope-owned capability gates `resolveFeatureAwareBuiltinSkillNames` reads.
 *
 * Split out of {@link resolveHostedSelection} so the assembly stays inside the
 * complexity budget; the conditional spreads, their key order and the
 * absent-key behaviour are unchanged.
 */
function buildScopeCapabilityGates(scope: HostedRuntimeSkillScope) {
  return {
    ...(scope.miniappAvailable === true ? { miniappAvailable: true } : {}),
    ...(scope.pluginRecommendationAvailable === true
      ? { pluginRecommendationAvailable: true }
      : {}),
    ...(scope.desktopManageAvailable === true ? { desktopManageAvailable: true } : {}),
    ...(scope.inlineActionsAvailable === true ? { inlineActionsAvailable: true } : {}),
    ...(scope.cronToolsAvailable === true ? { cronToolsAvailable: true } : {}),
    ...(scope.memoryToolsAvailable === true ? { memoryToolsAvailable: true } : {}),
    ...(scope.websiteToolsAvailable === true ? { websiteToolsAvailable: true } : {}),
    ...(scope.genUiToolsAvailable === true ? { genUiToolsAvailable: true } : {}),
  };
}

function resolveHostedSelection(
  scope: HostedRuntimeSkillScope,
  context: HostedRuntimeSkillContext,
): Pick<LocalRuntimeSkillScope, 'builtinSkillNames'> {
  const policy = scope.agentPolicy;
  if (!policy) return {};
  const restrictions = context.restrictions;
  const capabilities = restrictions.disableMavis
    ? { ...policy.capabilities, features: { ...policy.capabilities.features, mavis: false } }
    : policy.capabilities;
  return {
    builtinSkillNames: resolveFeatureAwareBuiltinSkillNames(capabilities, {
      computerUseActive: scope.computerUseActive === true,
      ...buildScopeCapabilityGates(scope),
      canonicalRole: policy.canonicalRole,
      builtinAgent: policy.builtinAgent,
      ...(policy.coordinator === true ? { coordinator: true } : {}),
      disabledSkillNames: restrictions.disabledBuiltinSkillNames,
      resumeCodexAvailable: restrictions.resumeCodexAvailable === true,
    }),
  };
}

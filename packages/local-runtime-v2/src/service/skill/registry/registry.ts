import type {
  LocalSkillRequestInput,
  LocalSkillRuntimeListInput,
  LocalSkillRegistryProvider,
  LocalSkillRegistryDiagnosticSink,
  LocalSkillRegistryDiagnosticEvent,
  LocalSkillEnabledStatePort,
  SkillRuntimeConfig as LocalRuntimeConfig,
} from '../contracts.js';

import { matchesAgentResourceInstance } from '@mavis/shared/local-runtime-agent-resource-instance';
import { type SkillEntry, type SkillRegistry, type SkillSourceRoot } from '@mavis/skills';

import {
  EXTENSION_CREATOR_SKILL_NAME,
  resolveDefaultInjectableBuiltinSkillNames,
} from '../runtime/feature-owned-skills.js';
import { readShippedBuiltinSkillNames } from './registry-family.js';
import { readConfiguredSkillRoots } from './roots.js';
import {
  deleteRegistrySkill,
  getRegistrySkillDetail,
  hasRegistryLocationUri,
  inferAgentNameFromConfiguredLocationUri,
  listRegistryRuntimeSkills,
  listRegistrySkillFiles,
  listRegistrySkillSummaries,
  readRegistrySkillByName,
  readRegistrySkillFile,
  resolveRegistrySkillIdentity,
  listRegistryCatalogEntries,
} from './registry-operations.js';

import {
  createRegistryHandle,
  inheritedRuntimeReadBetaFlags,
  normalizeAgentName,
  type RegistryHandle,
} from './registry-handle.js';
import {
  createAgentResourceScopeReader,
  withoutAgentResourceRoots,
} from './registry-agent-scope.js';
// The provider is process-scoped while workspace roots are session-scoped.
// Keep recent registries warm without retaining every historical session.
const MAX_CACHED_REGISTRY_HANDLES = 16;

export function createLocalSkillRegistryProvider(
  configGetter: () => LocalRuntimeConfig,
  rootsGetter?: (
    agentName?: string,
    workspaceDir?: string,
    compatibleAgentNames?: readonly string[],
  ) => SkillSourceRoot[],
  diagnosticSink?: LocalSkillRegistryDiagnosticSink,
  ports: {
    enabledState?: LocalSkillEnabledStatePort;
    readMcpServerNames?: () => Promise<Set<string>>;
    pluginExtensionAvailable?: boolean;
  } = {},
): LocalSkillRegistryProvider & {
  close(): void;
  /** Every discovered entry across all roots of the scope (winners and shadowed copies). */
  listAllEntries(scope?: LocalSkillRuntimeListInput): Promise<readonly SkillEntry[]>;
} {
  const {
    enabledState = createProcessLocalSkillEnabledState(),
    readMcpServerNames = async () => new Set<string>(),
    pluginExtensionAvailable = false,
  } = ports;
  const handles = new Map<string, RegistryHandle>();

  const emitDiagnostic = (event: LocalSkillRegistryDiagnosticEvent): void => {
    try {
      diagnosticSink?.(event);
    } catch {
      // Diagnostics are explicitly fail-open and never alter Skill behavior.
    }
  };

  function cacheHandle(rootsKey: string, handle: RegistryHandle): void {
    handles.delete(rootsKey);
    handles.set(rootsKey, handle);
    while (handles.size > MAX_CACHED_REGISTRY_HANDLES) {
      const oldest = handles.entries().next().value as [string, RegistryHandle] | undefined;
      if (!oldest) return;
      const [oldestKey, oldestHandle] = oldest;
      handles.delete(oldestKey);
      const startedAtMs = Date.now();
      emitDiagnostic({
        type: 'skill_registry_lru_close_begin',
        registryCacheCount: handles.size,
      });
      oldestHandle.close();
      emitDiagnostic({
        type: 'skill_registry_lru_close_end',
        registryCacheCount: handles.size,
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
    }
  }

  async function getHandleForAgent(
    scope: LocalSkillRuntimeListInput = {},
  ): Promise<RegistryHandle> {
    const {
      agentName,
      workspaceDir,
      compatibleAgentNames,
      excludeAgentResources = false,
      expectedAgentInstanceId,
    } = scope;
    const resolvedAgentName = normalizeAgentName(agentName);
    const configuredRoots =
      rootsGetter?.(resolvedAgentName, workspaceDir, compatibleAgentNames) ??
      readConfiguredSkillRoots(
        configGetter(),
        resolvedAgentName,
        workspaceDir,
        compatibleAgentNames,
      );
    const roots = excludeAgentResources
      ? withoutAgentResourceRoots(configuredRoots)
      : configuredRoots;
    const rootsKey = JSON.stringify([expectedAgentInstanceId, roots]);
    let handle = handles.get(rootsKey);
    if (!handle) {
      handle = createRegistryHandle(roots);
    }
    cacheHandle(rootsKey, handle);
    return handle;
  }

  async function getHandleForLocationUri(locationUri: string): Promise<RegistryHandle | undefined> {
    for (const [rootsKey, handle] of [...handles.entries()]) {
      const registry = await handle.registryPromise;
      if (hasRegistryLocationUri(registry, locationUri)) {
        if (handles.get(rootsKey) === handle) cacheHandle(rootsKey, handle);
        return handle;
      }
    }

    const defaultHandle = await getHandleForAgent(undefined);
    const defaultRegistry = await defaultHandle.registryPromise;
    if (hasRegistryLocationUri(defaultRegistry, locationUri)) return defaultHandle;

    const agentName = rootsGetter
      ? undefined
      : await inferAgentNameFromConfiguredLocationUri(configGetter(), locationUri);
    if (!agentName) return undefined;
    const agentHandle = await getHandleForAgent({ agentName });
    const agentRegistry = await agentHandle.registryPromise;
    return hasRegistryLocationUri(agentRegistry, locationUri) ? agentHandle : undefined;
  }

  async function resolveSkillHandle(
    input: LocalSkillRequestInput,
  ): Promise<RegistryHandle | undefined> {
    if (
      input.locationUri &&
      !input.workspaceDir &&
      !input.excludeAgentResources &&
      !input.expectedAgentInstanceId
    ) {
      const cached = await getHandleForLocationUri(input.locationUri);
      if (cached) return cached;
      return undefined;
    }
    const handle = await getHandleForAgent(input);
    if (
      input.locationUri &&
      !hasRegistryLocationUri(await handle.registryPromise, input.locationUri)
    ) {
      return undefined;
    }
    return handle;
  }

  const withAgentResourceScope = createAgentResourceScopeReader(() => configGetter().dataDir);

  async function refreshHandle(handle: RegistryHandle): Promise<void> {
    if (!handle.refreshPromise) {
      handle.refreshPromise = (async () => {
        try {
          const registry = await handle.registryPromise;
          await registry.refresh();
          handle.restartWatcher();
        } finally {
          handle.refreshPromise = undefined;
        }
      })();
    }
    return handle.refreshPromise;
  }

  async function refreshCachedHandles(): Promise<void> {
    // Shared roots must publish mutations to every warm workspace/Agent view,
    // including remote hosts where recursive watching is unavailable.
    await Promise.all([...handles.values()].map(refreshHandle));
  }

  return {
    ...createRegistryOperations({
      configGetter,
      getHandleForAgent,
      withAgentResourceScope,
      resolveSkillHandle,
      refreshCachedHandles,
      enabledState,
      readMcpServerNames,
      pluginExtensionAvailable,
    }),
    listAllEntries: async (scope) => {
      const registry = await (await getHandleForAgent(scope)).registryPromise;
      return (registry.getSnapshot() ?? (await registry.refresh())).entries;
    },
    close: () => {
      for (const handle of handles.values()) handle.close();
      handles.clear();
    },
  };
}

interface RegistryOperationsContext {
  configGetter(): LocalRuntimeConfig;
  getHandleForAgent(scope?: LocalSkillRuntimeListInput): Promise<RegistryHandle>;
  withAgentResourceScope: ReturnType<typeof createAgentResourceScopeReader>;
  resolveSkillHandle(input: LocalSkillRequestInput): Promise<RegistryHandle | undefined>;
  refreshCachedHandles(): Promise<void>;
  enabledState: LocalSkillEnabledStatePort;
  readMcpServerNames(): Promise<Set<string>>;
  pluginExtensionAvailable: boolean;
}
function createRegistryOperations(context: RegistryOperationsContext): LocalSkillRegistryProvider {
  const {
    configGetter,
    getHandleForAgent,
    withAgentResourceScope,
    resolveSkillHandle,
    refreshCachedHandles,
    enabledState,
    readMcpServerNames,
    pluginExtensionAvailable,
  } = context;
  const resolveInjectableBuiltinSkillNames = (
    registry: SkillRegistry,
    scope: {
      readonly agentName: string;
      readonly compatibleAgentNames?: readonly string[];
      readonly excludeAgentResources?: boolean;
      readonly injectableBuiltinSkillNames?: ReadonlySet<string>;
      readonly trustedBuiltin?: boolean;
    },
  ): ReadonlySet<string> | undefined => {
    const selected =
      scope.injectableBuiltinSkillNames ??
      resolveDefaultInjectableBuiltinSkillNames(
        readShippedBuiltinSkillNames(registry),
        configGetter(),
        scope,
      );
    // 同名的自定义 Agent Skill 可以覆盖内置副本，只对实际选中的内置技能应用宿主限制。
    if (
      pluginExtensionAvailable ||
      !registry
        .getAvailableSkills()
        .some(
          (entry) => entry.rootKind === 'builtin' && entry.name === EXTENSION_CREATOR_SKILL_NAME,
        )
    )
      return selected;
    const available = new Set(selected ?? readShippedBuiltinSkillNames(registry));
    available.delete(EXTENSION_CREATOR_SKILL_NAME);
    return available;
  };
  return {
    async listSkills(input, installedHubMetadataByLocationUri) {
      return withAgentResourceScope(input, async (scopedInput) => {
        const agentName = normalizeAgentName(scopedInput.agentName);
        const handle = await getHandleForAgent(scopedInput);
        const registry = await handle.registryPromise;
        const disabledLocationUris = await enabledState.getDisabledLocationUris();
        return listRegistrySkillSummaries(registry, {
          limit: scopedInput.limit,
          cursor: scopedInput.cursor,
          scope: scopedInput.scope,
          sourceType: scopedInput.sourceType,
          keyword: scopedInput.keyword,
          excludeBuiltin: scopedInput.excludeBuiltin,
          includeShadowed: scopedInput.includeShadowed,
          agentName,
          compatibleAgentNames: scopedInput.compatibleAgentNames,
          installedHubMetadataByLocationUri,
          disabledLocationUris,
          betaFlags: scopedInput.betaFlags,
          injectableBuiltinSkillNames: resolveInjectableBuiltinSkillNames(registry, {
            ...scopedInput,
            agentName,
          }),
        });
      });
    },
    async listRuntimeSkills(input = {}) {
      return withAgentResourceScope(input, async (scopedInput) => {
        const agentName = normalizeAgentName(scopedInput.agentName);
        const handle = await getHandleForAgent(scopedInput);
        const registry = await handle.registryPromise;
        const [mcpServerNames, disabledLocationUris] = await Promise.all([
          readMcpServerNames(),
          enabledState.getDisabledLocationUris(),
        ]);
        return listRegistryRuntimeSkills(registry, {
          agentName,
          compatibleAgentNames: scopedInput.compatibleAgentNames,
          betaFlags: scopedInput.betaFlags,
          injectableBuiltinSkillNames: resolveInjectableBuiltinSkillNames(registry, {
            ...scopedInput,
            agentName,
          }),
          allowedSkillNames: scopedInput.allowedSkillNames,
          allowedExtensionSkillNames: scopedInput.allowedExtensionSkillNames,
          mcpServerNames,
          disabledLocationUris,
        });
      });
    },
    async listCatalogEntries(input = {}) {
      return withAgentResourceScope(input, async (scopedInput) => {
        const agentName = normalizeAgentName(scopedInput.agentName);
        const handle = await getHandleForAgent(scopedInput);
        const registry = await handle.registryPromise;
        const [mcpServerNames, disabledLocationUris] = await Promise.all([
          readMcpServerNames(),
          enabledState.getDisabledLocationUris(),
        ]);
        return listRegistryCatalogEntries(registry, {
          agentName,
          compatibleAgentNames: scopedInput.compatibleAgentNames,
          injectableBuiltinSkillNames: resolveInjectableBuiltinSkillNames(registry, {
            ...scopedInput,
            agentName,
          }),
          allowedSkillNames: scopedInput.allowedSkillNames,
          allowedExtensionSkillNames: scopedInput.allowedExtensionSkillNames,
          betaFlags: scopedInput.betaFlags,
          mcpServerNames,
          disabledLocationUris,
        });
      });
    },
    async readSkillByName(name, options = {}) {
      return withAgentResourceScope(options, async (scopedOptions) => {
        const agentName = normalizeAgentName(scopedOptions.agentName);
        const handle = await getHandleForAgent(scopedOptions);
        const registry = await handle.registryPromise;
        const [mcpServerNames, disabledLocationUris] = await Promise.all([
          readMcpServerNames(),
          enabledState.getDisabledLocationUris(),
        ]);
        const skill = readRegistrySkillByName(registry, name, {
          agentName,
          compatibleAgentNames: scopedOptions.compatibleAgentNames,
          resourceAmbiguityTelemetry: scopedOptions.resourceAmbiguityTelemetry,
          disabledLocationUris,
          betaFlags: scopedOptions.betaFlags ?? inheritedRuntimeReadBetaFlags(registry),
          injectableBuiltinSkillNames: resolveInjectableBuiltinSkillNames(registry, {
            ...scopedOptions,
            agentName,
          }),
          allowedSkillNames: scopedOptions.allowedSkillNames,
          allowedExtensionSkillNames: scopedOptions.allowedExtensionSkillNames,
          mcpServerNames,
        });
        return skill;
      });
    },
    async getSkillDetail(input, options = {}) {
      return withAgentResourceScope(input, async (scopedInput) => {
        const handle = await resolveSkillHandle(scopedInput);
        if (!handle) return undefined;
        const registry = await handle.registryPromise;
        return getRegistrySkillDetail(registry, scopedInput, {
          ...options,
          disabledLocationUris: await enabledState.getDisabledLocationUris(),
        });
      });
    },
    async listSkillFiles(input) {
      return withAgentResourceScope(input, async (scopedInput) => {
        const handle = await resolveSkillHandle(scopedInput);
        if (!handle) return undefined;
        const registry = await handle.registryPromise;
        return listRegistrySkillFiles(registry, scopedInput);
      });
    },
    async readSkillFile(input) {
      return withAgentResourceScope(input, async (scopedInput) => {
        const handle = await resolveSkillHandle(scopedInput);
        if (!handle) return undefined;
        const registry = await handle.registryPromise;
        return readRegistrySkillFile(registry, scopedInput);
      });
    },
    async deleteSkill(input) {
      const handle = await resolveSkillHandle(input);
      if (!handle) return undefined;
      const registry = await handle.registryPromise;
      const identity = resolveRegistrySkillIdentity(registry, input);
      const deleted = await deleteRegistrySkill(registry, input);
      if (deleted && deleted !== 'protected') {
        if (identity) await enabledState.forget(identity.locationUri);
        await refreshCachedHandles();
      }
      return deleted;
    },
    async setSkillEnabled(input, enabled) {
      const identity = await resolveSkillIdentityForWrite({
        input,
        dataDir: configGetter().dataDir,
        resolveSkillHandle,
      });
      if (!identity) return undefined;
      await enabledState.setEnabled(identity.locationUri, enabled);
      return { ok: true, name: identity.name, enabled, locationUri: identity.locationUri };
    },
    async refresh(input = {}) {
      await getHandleForAgent(input);
      await refreshCachedHandles();
    },
  };
}

async function resolveSkillIdentityForWrite(args: {
  input: LocalSkillRequestInput;
  dataDir: string;
  resolveSkillHandle: (input: LocalSkillRequestInput) => Promise<RegistryHandle | undefined>;
}) {
  const { input, dataDir, resolveSkillHandle } = args;
  const resolveIdentityForScope = async (scopedInput: LocalSkillRequestInput) => {
    const handle = await resolveSkillHandle(scopedInput);
    if (!handle) return undefined;
    const registry = await handle.registryPromise;
    return resolveRegistrySkillIdentity(registry, scopedInput);
  };
  const expectedInstanceId = input.expectedAgentInstanceId;
  const instanceMatches = () =>
    expectedInstanceId
      ? matchesAgentResourceInstance(dataDir, input.agentName, expectedInstanceId)
      : Promise.resolve(true);

  // Verify the frozen agent instance before committing any write and never
  // replay a mutation after `enabledState.setEnabled` has already run.
  let scopedInput = input;
  if (expectedInstanceId && !input.excludeAgentResources && !(await instanceMatches())) {
    scopedInput = { ...input, excludeAgentResources: true };
  }
  const identity = await resolveIdentityForScope(scopedInput);
  if (expectedInstanceId && !scopedInput.excludeAgentResources && !(await instanceMatches())) {
    return resolveIdentityForScope({ ...input, excludeAgentResources: true });
  }
  return identity;
}

function createProcessLocalSkillEnabledState(): LocalSkillEnabledStatePort {
  const disabled = new Set<string>();
  return {
    getDisabledLocationUris: async () => new Set(disabled),
    setEnabled: async (locationUri, enabled) => {
      if (enabled) disabled.delete(locationUri);
      else disabled.add(locationUri);
    },
    forget: async (locationUri) => {
      disabled.delete(locationUri);
    },
  };
}

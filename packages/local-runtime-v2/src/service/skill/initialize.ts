import { join } from 'node:path';

import { isManagedRuntime } from '@mavis/config';
import { SkillEvolveService } from './evolve.service.js';
import { LocalSkillHubStore } from './management/hub-api.js';
import { createLocalSkillService } from './management/skill-service.js';
import { createHostedSkillReads } from './runtime/hosted-reader.js';
import { resolveFeatureAwareBuiltinSkillNames } from './runtime/feature-owned-skills.js';
import { readNativeSkill } from './runtime/native-reader.js';
import type {
  SkillRuntimeOptions,
  InitializedSkillSystem,
  RuntimeSkillCapability,
  SkillShareEntry,
} from './contracts.js';
import { createLocalSkillRegistryProvider } from './registry/registry.js';
import { officialHubLocationUris } from './registry/share-projection.js';
import { createRuntimeSkillReads } from './runtime/reads.js';
import {
  getBuiltinSkillsDirCandidates,
  isLocalBuiltinSkillEnabled,
  readLocalBuiltinSkill,
} from './assets/builtin.js';
import { seedBuiltinSkills } from './assets/seed-builtin.js';
import { resolveBuiltinSkillsDir } from './registry/roots.js';

/** Agents whose private Skills participate in Work Share conflict analysis. */
const SHARE_CONFLICT_AGENT_NAMES = ['mavis', 'main'] as const;

export function initializeSkillSystem(options: SkillRuntimeOptions): InitializedSkillSystem {
  const provider = createLocalSkillRegistryProvider(
    options.configGetter,
    options.skillRegistryRoots === undefined ? undefined : () => options.skillRegistryRoots ?? [],
    options.registryDiagnostics,
    {
      enabledState: options.enabledState,
      readMcpServerNames: options.readMcpServerNames,
      pluginExtensionAvailable: options.pluginExtensionAvailable,
    },
  );
  const listeners = new Set<() => void>();
  const work = new Set<Promise<unknown>>();
  let closed = false;
  let ready = false;
  let closePromise: Promise<void> | undefined;
  const run = async <T>(action: () => Promise<T>): Promise<T> => {
    if (closed) throw new Error('Skill runtime has been closed');
    const result = action();
    work.add(result);
    try {
      return await result;
    } finally {
      work.delete(result);
    }
  };
  const notifyRuntimeSkillsChanged = () => {
    for (const listener of listeners) listener();
  };
  const registry: RuntimeSkillCapability['registry'] = {
    listSkills: (...args) => run(() => provider.listSkills(...args)),
    listRuntimeSkills: (...args) => run(() => provider.listRuntimeSkills(...args)),
    listCatalogEntries: (...args) => run(() => provider.listCatalogEntries(...args)),
    readSkillByName: (...args) => run(() => provider.readSkillByName(...args)),
    getSkillDetail: (...args) => run(() => provider.getSkillDetail(...args)),
    listSkillFiles: (...args) => run(() => provider.listSkillFiles(...args)),
    readSkillFile: (...args) => run(() => provider.readSkillFile(...args)),
    deleteSkill: (...args) => run(() => provider.deleteSkill(...args)),
    setSkillEnabled: (...args) => run(() => provider.setSkillEnabled(...args)),
    refresh: (...args) => run(() => provider.refresh(...args)),
  };
  const reads = createRuntimeSkillReads(options, provider);
  const hostedReads = createHostedSkillReads(reads);
  const hasBuiltinSkill = async (name: string, agentName?: string) =>
    (await readLocalBuiltinSkill(name, agentName)) !== undefined;
  const runtime: RuntimeSkillCapability = {
    registry,
    withRegistry: (action) => run(() => action({ registry: provider, hasBuiltinSkill })),
    resolveBuiltinSkillNames: resolveFeatureAwareBuiltinSkillNames,
    readNativeSkill: (input) => run(() => readNativeSkill(reads, input)),
    listHostedRuntimeSkills: (...args) => run(() => hostedReads.listHostedRuntimeSkills(...args)),
    listHostedCatalogEntries: (...args) => run(() => hostedReads.listHostedCatalogEntries(...args)),
    listRuntimeSkills: (...args) => run(() => reads.listRuntimeSkills(...args)),
    listCatalogEntries: (...args) => run(() => reads.listCatalogEntries(...args)),
    readSkillByName: (...args) => run(() => reads.readSkillByName(...args)),
    setSkillEnabled: (input, enabled) =>
      run(async () => {
        const result = await provider.setSkillEnabled(input, enabled);
        if (result) notifyRuntimeSkillsChanged();
        return result;
      }),
    hasBuiltinSkill: (name, agentName) => run(() => hasBuiltinSkill(name, agentName)),
    onDidChangeRuntimeSkills: (listener) => {
      if (closed) throw new Error('Skill runtime has been closed');
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notifyRuntimeSkillsChanged,
  };
  const hub = new LocalSkillHubStore({
    remoteEnabled: () =>
      options.configGetter().skillHub?.enabled !== false &&
      process.env.__MAVIS_RUNTIME_MANAGED !== '0' &&
      (options.management.runtimeOwnerKind === 'electron' ||
        options.management.electronHost === true ||
        isManagedRuntime()),
    ...options.management.hub,
    dataDir: () => options.configGetter().dataDir,
  });
  const management = createLocalSkillService({
    ...options,
    ...options.management,
    runtime,
    skillHubStore: hub,
  });
  const evolve = new SkillEvolveService(
    () => options.configGetter().dataDir,
    options.management.hub.nowMs ?? Date.now,
  );
  const unbind = options.bindRuntime(runtime);
  return {
    runtime,
    management,
    evolve: (input) => run(() => evolve.execute(input)),
    installedIdentities: () => run(() => hub.getInstalledIdentities()),
    share: {
      get globalSkillsRoot() {
        return join(options.configGetter().dataDir, 'skills');
      },
      listEntries: () =>
        run(async () => {
          const seen = new Set<string>();
          const entries: SkillShareEntry[] = [];
          for (const agentName of SHARE_CONFLICT_AGENT_NAMES) {
            const scope = await readShareAgentScope(options, agentName);
            const scoped = await provider.listAllEntries({
              agentName: scope?.canonicalName ?? agentName,
              ...(scope?.compatibleNames ? { compatibleAgentNames: scope.compatibleNames } : {}),
            });
            for (const entry of scoped) {
              if (seen.has(entry.locationUri)) continue;
              seen.add(entry.locationUri);
              entries.push({
                name: entry.name,
                description: entry.description,
                locationUri: entry.locationUri,
                skillDir: entry.skillDir,
                rootId: entry.rootId,
                rootKind: entry.rootKind,
                ...(entry.rootScope ? { rootScope: entry.rootScope } : {}),
              });
            }
          }
          return entries;
        }),
      hubInstalledLocationUris: () =>
        run(async () => new Set((await hub.getInstalledGlobalMetadataByLocation()).keys())),
      officialHubInstalledLocationUris: () =>
        run(async () => officialHubLocationUris(await hub.getInstalledGlobalMetadataByLocation())),
      forgetHubInstall: (name) =>
        run(async () => {
          await hub.uninstall(name);
        }),
      refreshAfterWrite: () =>
        run(async () => {
          await provider.refresh();
          notifyRuntimeSkillsChanged();
        }),
    },
    ready: async () => {
      if (closed) throw new Error('Skill runtime has been closed');
      if (ready) return;
      seedBuiltinSkills({
        builtinSkillsDir: resolveBuiltinSkillsDir(options.configGetter()),
        sourceDirs: getBuiltinSkillsDirCandidates(),
        isSkillEnabled: isLocalBuiltinSkillEnabled,
      });
      ready = true;
    },
    close: () => {
      closePromise ??= (async () => {
        closed = true;
        await Promise.allSettled([...work]);
        try {
          provider.close();
        } finally {
          listeners.clear();
          unbind();
        }
      })();
      return closePromise;
    },
  };
}

/** Missing Agents still contribute their configured default roots to conflict analysis. */
async function readShareAgentScope(
  options: SkillRuntimeOptions,
  agentName: string,
): Promise<{ canonicalName: string; compatibleNames?: readonly string[] } | undefined> {
  try {
    return await options.resolveAgentReadScope?.(agentName);
  } catch {
    return undefined;
  }
}

import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { mcpServerLaunchConfig } from '../../mcp/config.js';
import { APPEARANCE_PACKAGE_SIZE_LIMITS } from '../appearance/size-limits.js';
import { readAgentPluginPackage } from './agent-plugin-reader.js';
import { readCompatiblePluginPackage } from './compatibility-reader.js';
import { canonicalizePluginRoot, pluginPathExists } from './filesystem.js';
import { readMiniMaxPluginPackage } from './minimax-reader.js';
import {
  computeMiniAppPackageDigests,
  computePluginDirectoryDigest,
  PluginPackageContractError,
  type PluginPackageSizeLimits,
} from './package-contract.js';
import { PluginReaderError } from './reader-errors.js';
import type {
  ExtensionCandidateRead,
  LocalPluginScanDiagnostic,
  LocalPluginScanResult,
  ReadPluginPackage,
  ScannedLocalPluginPackage,
  ScannedReadPluginPackage,
} from './types.js';

const LOCAL_PLUGIN_SCAN_CONCURRENCY = 4;

interface LocalPluginCandidate {
  readonly directoryName: string;
  readonly rootPath: string;
}

/**
 * Whether a package declares a capability the Desktop loads. Installing, importing, and listing
 * all use this one check, so a package that one path accepts is never rejected by another.
 */
export function hasSupportedCapability(plugin: ReadPluginPackage): boolean {
  return (
    plugin.apps.length > 0 ||
    plugin.skills.length > 0 ||
    plugin.mcpServers.length > 0 ||
    (plugin.hooks?.length ?? 0) > 0 ||
    (plugin.agents?.length ?? 0) > 0 ||
    Boolean(plugin.miniapp) ||
    Boolean(plugin.extension) ||
    Boolean(plugin.appearance)
  );
}

/**
 * Size limits for reading and digesting a package. A package whose appearance declaration is
 * valid as a whole gets `APPEARANCE_PACKAGE_SIZE_LIMITS`, also when every item of it was dropped:
 * the items are judged one by one (spec 1.6), not by the package scan. An invalid declaration
 * never widens the limits. `undefined` keeps the contract defaults. The official archive path
 * decides by the same condition (`parsePluginArchive`).
 */
export function pluginPackageSizeLimits(
  plugin: Pick<ReadPluginPackage, 'appearanceDeclarationValid'>,
): PluginPackageSizeLimits | undefined {
  return plugin.appearanceDeclarationValid ? APPEARANCE_PACKAGE_SIZE_LIMITS : undefined;
}

export function readMiniMaxPlugin(
  packageRoot: string,
  options: { source: 'OFFICIAL' | 'LOCAL_MINIMAX' },
): Promise<ReadPluginPackage> {
  return readMiniMaxPluginPackage(packageRoot, options);
}

/**
 * Reads an extension preview candidate once, with the reader install and the session overlay
 * use: manifest, declared `*.mcp.json`, Skills, agents and `hooks.json#modules`.
 */
export async function readExtensionCandidatePackage(
  candidateRoot: string,
): Promise<ExtensionCandidateRead> {
  let read: ReadPluginPackage;
  try {
    read = await readMiniMaxPluginPackage(candidateRoot, {
      source: 'LOCAL_MINIMAX',
      extensionCandidate: true,
    });
  } catch (error) {
    if (error instanceof PluginReaderError || error instanceof PluginPackageContractError) {
      return { ok: false, code: error.code, detail: error.detail };
    }
    throw error;
  }
  const plugin = withoutMiniAppContribution(read);
  return {
    ok: true,
    package: {
      name: read.name,
      ...(read.extension ? { extension: read.extension } : {}),
      mcpServers: read.mcpServers.map((server) => ({
        name: server.name,
        launch: mcpServerLaunchConfig(server),
      })),
      diagnostics: read.diagnostics,
      plugin: { ...plugin, source: 'LOCAL_PREVIEW' },
    },
  };
}

export async function readImportedPluginPackage(
  rootPath: string,
  options: { dataDir: string; createPluginData?: boolean },
): Promise<ReadPluginPackage> {
  const root = await canonicalizePluginRoot(rootPath, { rejectSymlink: true });
  const hasAgentPlugin = await pluginPathExists(root, 'plugin.json', 'file');
  let agentPluginError: unknown;
  if (hasAgentPlugin) {
    try {
      return await readAgentPluginPackage(root.path, {
        dataDir: options.dataDir,
        createPluginData: options.createPluginData ?? false,
      });
    } catch (error) {
      agentPluginError = error;
    }
  }
  const hasMiniMax = await pluginPathExists(root, '.minimax-plugin/plugin.json', 'file');
  const compatibleManifestPath = '.\u0063\u006c\u0061\u0075\u0064\u0065-plugin/plugin.json';
  const hasCompatible = await pluginPathExists(root, compatibleManifestPath, 'file');
  const hasCodex = await pluginPathExists(root, '.codex-plugin/plugin.json', 'file');
  if (hasMiniMax) return readMiniMaxPluginPackage(root.path, { source: 'LOCAL_MINIMAX' });
  if (hasCompatible) return readCompatiblePluginPackage(root.path);
  if (hasCodex) return readCompatiblePluginPackage(root.path, { kind: 'CODEX' });
  if (agentPluginError) throw agentPluginError;
  throw new PluginReaderError('PLUGIN_MANIFEST_MISSING', 'Plugin manifest is missing');
}

/** Reads and digests one Host-selected MiniMax package outside the installed-package catalog. */
export async function readLocalMiniMaxPluginPackage(
  packageRoot: string,
  options: {
    readonly rejectHardlinks?: boolean;
    readonly requireMiniApp?: boolean;
  } = {},
): Promise<ScannedLocalPluginPackage> {
  const root = await canonicalizePluginRoot(packageRoot, { rejectSymlink: true });
  const plugin = await readMiniMaxPluginPackage(root.path, {
    source: 'LOCAL_MINIMAX',
    requireMiniApp: options.requireMiniApp,
  });
  return digestScannedPackage(plugin, options);
}

/**
 * Reads a linked root in place. A manifest file in the directory wins; the
 * declared manifest applies only when the directory has none. Plugin data stays
 * under `dataDir`, never beside the linked directory.
 */
export async function readLinkedPluginPackage(
  rootPath: string,
  options: {
    readonly dataDir: string;
    readonly declaredManifest?: Readonly<Record<string, unknown>>;
  },
): Promise<ScannedLocalPluginPackage> {
  const root = await canonicalizePluginRoot(rootPath, { rejectSymlink: true });
  const detected = await detectLocalPluginPackage(root.path, root, options.dataDir);
  if (detected) return digestScannedPackage(detected);
  if (!options.declaredManifest) {
    throw new PluginReaderError('PLUGIN_MANIFEST_MISSING', 'Plugin manifest is missing');
  }
  return digestScannedPackage(
    await readCompatiblePluginPackage(root.path, { declaredManifest: options.declaredManifest }),
  );
}

export async function scanLocalPluginPackages(
  pluginsRoot: string,
  onSkippedDirectory?: () => void,
): Promise<LocalPluginScanResult> {
  try {
    await lstat(pluginsRoot);
  } catch (error) {
    if (isMissing(error)) return { plugins: [], diagnostics: [] };
    throw error;
  }
  const root = await canonicalizePluginRoot(pluginsRoot, { rejectSymlink: true });
  const candidates = await listLocalPluginCandidates(root.path, onSkippedDirectory);

  const plugins: ScannedLocalPluginPackage[] = [];
  const diagnostics: LocalPluginScanDiagnostic[] = [];
  const results = await mapWithConcurrency(
    candidates,
    LOCAL_PLUGIN_SCAN_CONCURRENCY,
    readLocalPluginCandidate,
  );
  for (const result of results) {
    if (result.plugin) plugins.push(result.plugin);
    if (result.diagnostic) diagnostics.push(result.diagnostic);
    if (!result.plugin && !result.diagnostic) onSkippedDirectory?.();
  }
  return { plugins, diagnostics };
}

async function listLocalPluginCandidates(
  rootPath: string,
  onSkippedDirectory?: () => void,
): Promise<LocalPluginCandidate[]> {
  const candidates: LocalPluginCandidate[] = [];
  for (const child of await readdir(rootPath, { withFileTypes: true })) {
    if (!child.isDirectory()) continue;
    const childPath = path.join(rootPath, child.name);
    try {
      const childStat = await lstat(childPath);
      if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
        onSkippedDirectory?.();
        continue;
      }
      candidates.push({ directoryName: child.name, rootPath: await realpath(childPath) });
    } catch {
      onSkippedDirectory?.();
    }
  }
  candidates.sort(
    (left, right) =>
      normalizePath(left.rootPath).localeCompare(normalizePath(right.rootPath)) ||
      left.directoryName.localeCompare(right.directoryName),
  );
  return candidates;
}

async function readLocalPluginCandidate(candidate: LocalPluginCandidate): Promise<{
  plugin?: ScannedLocalPluginPackage;
  diagnostic?: LocalPluginScanDiagnostic;
}> {
  try {
    const candidateRoot = await canonicalizePluginRoot(candidate.rootPath, {
      rejectSymlink: true,
    });
    const pluginPackage = await detectLocalPluginPackage(candidate.rootPath, candidateRoot);
    if (!pluginPackage) return {};
    return { plugin: await digestScannedPackage(pluginPackage) };
  } catch (error) {
    return {
      diagnostic: {
        code: localScanErrorCode(error),
        directoryName: candidate.directoryName,
      },
    };
  }
}

async function detectLocalPluginPackage(
  rootPath: string,
  root: Awaited<ReturnType<typeof canonicalizePluginRoot>>,
  dataDir = path.dirname(path.dirname(rootPath)),
): Promise<ReadPluginPackage | undefined> {
  if (await pluginPathExists(root, 'plugin.json', 'file')) {
    const agentPlugin = await tryReadAgentPluginPackage(rootPath, dataDir);
    if (agentPlugin) return agentPlugin;
  }
  const compatibleManifestPath = '.\u0063\u006c\u0061\u0075\u0064\u0065-plugin/plugin.json';
  const manifests = {
    hasMiniMax: await pluginPathExists(root, '.minimax-plugin/plugin.json', 'file'),
    hasCompatible: await pluginPathExists(root, compatibleManifestPath, 'file'),
    hasCodex: await pluginPathExists(root, '.codex-plugin/plugin.json', 'file'),
  };
  if (!manifests.hasMiniMax && !manifests.hasCompatible && !manifests.hasCodex) return undefined;
  return readCandidatePackage(rootPath, manifests);
}

async function digestScannedPackage(
  pluginPackage: ReadPluginPackage,
  options: { readonly rejectHardlinks?: boolean } = {},
): Promise<ScannedLocalPluginPackage> {
  const miniapp = pluginPackage.miniapp;
  const sizeLimits = pluginPackageSizeLimits(pluginPackage);
  if (miniapp) {
    const hasStdioMcp = pluginPackage.mcpServers.some(
      (server) => server.resolvedServer.transport.type === 'stdio',
    );
    const digests = await computeMiniAppPackageDigests(pluginPackage.rootPath, miniapp.artifacts, {
      ...options,
      ...(sizeLimits ? { sizeLimits } : {}),
      includeOrdinaryContentDigest: hasStdioMcp,
    });
    return {
      plugin: {
        ...pluginPackage,
        miniapp: {
          ...miniapp,
          contentDigest: digests.contentDigest,
          clientDigest: digests.clientDigest,
          nodeDigest: digests.nodeDigest,
        },
      },
      contentDigest: digests.ordinaryContentDigest ?? digests.contentDigest,
    };
  }
  const { contentDigest } = await computePluginDirectoryDigest(pluginPackage.rootPath, {
    pathPolicy: pluginPackage.manifestKind === 'MINIMAX' ? 'minimax-portable' : 'agent-plugin',
    ...(sizeLimits ? { sizeLimits } : {}),
    ...options,
  });
  return { plugin: withoutMiniAppContribution(pluginPackage), contentDigest };
}

function withoutMiniAppContribution(
  plugin: ReadPluginPackage,
): Omit<ScannedReadPluginPackage, 'miniapp'> {
  const copy = { ...plugin };
  delete copy.miniapp;
  return copy;
}

function localScanErrorCode(error: unknown): string {
  return error instanceof PluginReaderError || error instanceof PluginPackageContractError
    ? error.code
    : 'PLUGIN_SCAN_FAILED';
}

async function readCandidatePackage(
  rootPath: string,
  manifests: {
    readonly hasMiniMax: boolean;
    readonly hasCompatible: boolean;
    readonly hasCodex: boolean;
  },
): Promise<ReadPluginPackage> {
  if (manifests.hasMiniMax) {
    return readMiniMaxPluginPackage(rootPath, { source: 'LOCAL_MINIMAX' });
  }
  if (manifests.hasCompatible) return readCompatiblePluginPackage(rootPath);
  if (manifests.hasCodex) return readCompatiblePluginPackage(rootPath, { kind: 'CODEX' });
  throw new PluginReaderError('PLUGIN_MANIFEST_MISSING', 'Plugin manifest is missing');
}

async function tryReadAgentPluginPackage(
  rootPath: string,
  dataDir: string,
): Promise<ReadPluginPackage | undefined> {
  try {
    // A root plugin.json wins only after the Agent Plugins reader accepts the
    // complete portable manifest. An ordinary or malformed root plugin.json
    // therefore cannot shadow a valid MiniMax or compatible vendor manifest.
    return await readAgentPluginPackage(rootPath, {
      dataDir,
      createPluginData: true,
    });
  } catch {
    return undefined;
  }
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      const value = values[index];
      if (value !== undefined) results[index] = await mapper(value);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => worker()),
  );
  return results;
}

function normalizePath(value: string): string {
  return value.normalize('NFC').toLocaleLowerCase('en-US');
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

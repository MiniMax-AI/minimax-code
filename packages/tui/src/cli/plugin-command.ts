import os from 'node:os';
import path from 'node:path';
import { resolveTuiTelemetryPolicy } from '@mavis/config';
import {
  createMcodeBusinessTelemetry,
  type McodeBusinessTelemetry,
} from '../analytics/business-telemetry.js';
import { resolveMcodeAuthEnvironment } from '../auth/environment.js';
import { isVitestRuntime } from '../observability/vitest-runtime.js';

import { isBuiltInPluginMarketplace, parsePluginSelector, pluginIdKey } from '@mavis/shared';

import { McodePluginApplication } from '../plugin/application.js';
import {
  isPluginMarketplacesDisabled,
  MCODE_PLUGIN_MARKETPLACES_UNAVAILABLE,
  normalizeMcodePluginMarketplace,
  type McodePluginCatalog,
  type McodePluginCatalogFailure,
  type McodePluginCliRequest,
  type McodePluginMarketplace,
  type McodePluginMarketplaceView,
  type McodePluginView,
} from '../plugin/contract.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { createTuiRuntime, shutdownTuiRuntime } from '../runtime/lifecycle.js';
import { sanitizeTerminalText } from '../terminal-text.js';
import { formatTuiActionFailure, tuiErrorDiagnostic } from '../user-facing-failure.js';

type McodePluginCommandApplication = Pick<
  McodePluginApplication,
  | 'catalog'
  | 'install'
  | 'remove'
  | 'setEnabled'
  | 'refresh'
  | 'marketplaces'
  | 'addMarketplace'
  | 'removeMarketplace'
>;

interface McodePluginCommandContext {
  readonly application: McodePluginCommandApplication;
  readonly telemetry?: McodeBusinessTelemetry;
  readonly dataDir: string;
  shutdown(): Promise<void>;
}

export interface RunMcodePluginCommandOptions {
  readonly version: string;
  readonly request: McodePluginCliRequest;
  readonly lane?: string;
  readonly createContext?: (lane?: string) => Promise<McodePluginCommandContext>;
}

type PluginRequest<Action extends McodePluginCliRequest['action']> = Extract<
  McodePluginCliRequest,
  { action: Action }
>;

interface PluginTarget {
  readonly name: string;
  readonly marketplace?: McodePluginMarketplace;
}

const ADD_MARKETPLACE_HINTS: Readonly<Record<string, string>> = {
  PLUGIN_MARKETPLACE_SOURCE_INVALID:
    'Use owner/repo, an HTTPS or SSH Git URL without credentials, or a local folder path.',
  PLUGIN_MARKETPLACE_UNREACHABLE:
    'Check the address and run git ls-remote on it in this terminal; private repositories use your existing Git credentials.',
  PLUGIN_MARKETPLACE_REF_NOT_FOUND: 'Check the --ref branch, tag, or commit.',
  PLUGIN_MARKETPLACE_MANIFEST_NOT_FOUND:
    'The source needs .agents/plugins/marketplace.json or .\u0063\u006c\u0061\u0075\u0064\u0065-plugin/marketplace.json.',
};

export async function runMcodePluginCommand(
  options: RunMcodePluginCommandOptions,
): Promise<string> {
  const run = preparePluginRequest(options.request);
  const context = options.createContext
    ? await options.createContext(options.lane)
    : await createPluginCommandContext(options.version, options.lane);
  try {
    return await run(context);
  } catch (error) {
    // Builds without user-added marketplaces answer every marketplace call the same way.
    if (isPluginMarketplacesDisabled(error)) {
      throw new Error(MCODE_PLUGIN_MARKETPLACES_UNAVAILABLE, { cause: error });
    }
    throw error;
  } finally {
    await context.shutdown();
  }
}

/** Rejects malformed input before the Runtime starts. */
function preparePluginRequest(
  request: McodePluginCliRequest,
): (context: McodePluginCommandContext) => Promise<string> {
  switch (request.action) {
    case 'list':
      return (context) => listPlugins(context, request);
    case 'marketplace-list':
      return (context) => listMarketplaces(context, request.json);
    case 'marketplace-add':
      return (context) => addMarketplace(context, request);
    case 'marketplace-refresh':
      return (context) => refreshMarketplaces(context, request);
    case 'marketplace-remove':
      if (isBuiltInPluginMarketplace(request.name)) {
        throw new Error(`${request.name} is a built-in Plugin marketplace and can't be removed.`);
      }
      return (context) => removeMarketplace(context, request);
    default: {
      const target = parseSelector(request.selector, request.marketplace);
      return (context) => mutatePlugin(context, request, target);
    }
  }
}

async function listPlugins(
  context: McodePluginCommandContext,
  request: PluginRequest<'list'>,
): Promise<string> {
  if (request.available && isAddedMarketplace(request.marketplace)) {
    await requireAddedMarketplace(context, request.marketplace);
  }
  const catalog = await context.application.catalog({
    includeAvailable: Boolean(request.available),
    marketplace: request.marketplace,
  });
  if (request.json) {
    return JSON.stringify(
      {
        installed: catalog.installed.map(toCliPlugin),
        available: catalog.available.map(toCliPlugin),
        ...(catalog.failures.length
          ? {
              unavailableMarketplaces: catalog.failures.map((failure) => ({
                name: failure.marketplace,
                error: tuiErrorDiagnostic(failure.error),
              })),
            }
          : {}),
      },
      null,
      2,
    );
  }
  return [formatPluginRows(catalog), ...catalog.failures.map(formatCatalogFailure)]
    .filter(Boolean)
    .join('\n');
}

async function mutatePlugin(
  context: McodePluginCommandContext,
  request: PluginRequest<'add' | 'remove' | 'enable' | 'disable'>,
  target: PluginTarget,
): Promise<string> {
  const includeAvailable = request.action === 'add';
  if (includeAvailable && isAddedMarketplace(target.marketplace)) {
    await requireAddedMarketplace(context, target.marketplace);
  }
  const catalog = await context.application.catalog({
    includeAvailable,
    marketplace: target.marketplace,
  });
  const plugin = selectPlugin(
    includeAvailable ? [...catalog.installed, ...catalog.available] : catalog.installed,
    target,
    catalog.failures,
  );
  const result =
    request.action === 'add'
      ? await context.application.install(plugin)
      : request.action === 'remove'
        ? await context.application.remove(plugin)
        : await context.application.setEnabled(plugin, request.action === 'enable');
  if (request.action === 'add' && result.installed) {
    context.telemetry?.track('plugin_install', {
      install_entry: 'cli',
      entry: 'cli',
      source:
        plugin.marketplace === 'official' || plugin.marketplace === 'local'
          ? plugin.marketplace
          : 'custom',
      ...(plugin.marketplace === 'official' ? { plugin_id: plugin.name } : {}),
    });
  }
  return request.json ? JSON.stringify(toCliPlugin(result), null, 2) : formatPlugin(result);
}

async function listMarketplaces(
  context: McodePluginCommandContext,
  json: boolean | undefined,
): Promise<string> {
  const marketplaces = await context.application.marketplaces();
  if (json) {
    return JSON.stringify(
      marketplaces.map((marketplace) => toCliMarketplace(marketplace, context.dataDir)),
      null,
      2,
    );
  }
  return marketplaces
    .map((marketplace) => formatMarketplaceRow(marketplace, context.dataDir))
    .join('\n');
}

async function addMarketplace(
  context: McodePluginCommandContext,
  request: PluginRequest<'marketplace-add'>,
): Promise<string> {
  let result: Awaited<ReturnType<McodePluginCommandApplication['addMarketplace']>>;
  try {
    result = await context.application.addMarketplace({
      source: resolveMarketplaceSource(request.source),
      ...(request.ref ? { ref: request.ref } : {}),
      ...(request.sparsePaths?.length ? { sparsePaths: request.sparsePaths } : {}),
    });
  } catch (error) {
    const code = errorCode(error);
    throw new Error(
      formatTuiActionFailure(error, {
        summary: "Couldn't add the Plugin marketplace.",
        nextStep: code ? ADD_MARKETPLACE_HINTS[code] : undefined,
      }),
      { cause: error },
    );
  }
  const { marketplace, alreadyAdded } = result;
  if (request.json) {
    return JSON.stringify(
      { marketplace: toCliMarketplace(marketplace, context.dataDir), alreadyAdded },
      null,
      2,
    );
  }
  const name = sanitizeTerminalText(marketplace.name);
  if (alreadyAdded) return `Plugin marketplace ${name} is already added.`;
  return [
    `Added Plugin marketplace ${name} (${formatPluginCount(marketplace.pluginCount)}).`,
    `Browse it with: mcode plugin list --available --marketplace ${name}`,
  ].join('\n');
}

async function refreshMarketplaces(
  context: McodePluginCommandContext,
  request: PluginRequest<'marketplace-refresh'>,
): Promise<string> {
  // Listing first also stops a build without user-added marketplaces before any refresh.
  if (isAddedMarketplace(request.name)) await requireAddedMarketplace(context, request.name);
  else await context.application.marketplaces();
  const result = await context.application.refresh(
    request.name ? { marketplace: request.name } : {},
  );
  const refreshed = result.marketplaces;
  const catalogFailed = refreshed.some((marketplace) => marketplace.lastErrorCode);
  const upgradeFailed = result.failedPlugins.length > 0;
  if (request.json) {
    return JSON.stringify(
      {
        marketplace: request.name ?? 'all',
        refreshed: !catalogFailed,
        updatedPlugins: result.updatedPlugins,
        failedPlugins: result.failedPlugins,
        marketplaces: refreshed.map((marketplace) =>
          toCliMarketplace(marketplace, context.dataDir),
        ),
      },
      null,
      2,
    );
  }
  const builtIn =
    request.name === undefined
      ? ['Refreshed the official and local Plugin sources.']
      : isBuiltInPluginMarketplace(request.name)
        ? [`Refreshed the ${request.name} Plugin source.`]
        : [];
  const updatedLine = result.updatedPlugins.length
    ? [`Updated Plugins: ${result.updatedPlugins.map(sanitizeTerminalText).join(', ')}.`]
    : [];
  const upgradeFailureLines = result.failedPlugins.map(
    (failure) =>
      `Couldn't upgrade ${sanitizeTerminalText(failure.pluginId)}: ${sanitizeTerminalText(failure.errorCode)}`,
  );
  const lines = [
    ...builtIn,
    ...refreshed.map((marketplace) => {
      const name = sanitizeTerminalText(marketplace.name);
      return marketplace.lastErrorCode
        ? `Couldn't refresh ${name}: ${sanitizeTerminalText(marketplace.lastErrorCode)}. Its last catalog stays in use.`
        : `Refreshed ${name} (${formatPluginCount(marketplace.pluginCount)}).`;
    }),
    ...updatedLine,
    ...upgradeFailureLines,
  ];
  const output = lines.length ? lines.join('\n') : 'No Plugin marketplaces were refreshed.';
  if (catalogFailed || upgradeFailed) throw new Error(output);
  return output;
}

async function removeMarketplace(
  context: McodePluginCommandContext,
  request: PluginRequest<'marketplace-remove'>,
): Promise<string> {
  const { name } = request;
  const marketplace = await requireAddedMarketplace(context, name);
  if (!request.confirmed) {
    const installed = marketplace.installedPlugins.map(sanitizeTerminalText);
    throw new Error(
      [
        ...(installed.length
          ? [
              `Removing Plugin marketplace ${name} also uninstalls these Plugins:`,
              ...installed.map((pluginId) => `  ${pluginId}`),
            ]
          : [`No Plugins from ${name} are installed.`]),
        `Refusing to remove a Plugin marketplace without --yes. To continue, run: mcode plugin marketplace remove ${name} --yes`,
      ].join('\n'),
    );
  }
  const result = await context.application.removeMarketplace(name);
  if (request.json) return JSON.stringify({ marketplace: name, ...result }, null, 2);
  const uninstalled = result.uninstalledPlugins.map(sanitizeTerminalText).join(', ');
  if (!result.removed) {
    throw new Error(
      [
        `Couldn't remove Plugin marketplace ${name}; it is still added.`,
        ...(uninstalled ? [`Uninstalled: ${uninstalled}`] : []),
        ...result.failedPlugins.map(
          (failure) =>
            `Couldn't uninstall ${sanitizeTerminalText(failure.pluginId)}: ${sanitizeTerminalText(failure.errorCode)}`,
        ),
        `Retry with: mcode plugin marketplace remove ${name} --yes`,
      ].join('\n'),
    );
  }
  return uninstalled
    ? `Removed Plugin marketplace ${name} and uninstalled ${uninstalled}.`
    : `Removed Plugin marketplace ${name}.`;
}

/** User-added marketplaces must be listed by the Runtime; typos fail before any catalog call. */
async function requireAddedMarketplace(
  context: McodePluginCommandContext,
  name: McodePluginMarketplace,
): Promise<McodePluginMarketplaceView> {
  const marketplace = (await context.application.marketplaces()).find(
    (candidate) => candidate.name === name,
  );
  if (marketplace) return marketplace;
  throw new Error(
    `Plugin marketplace not found: ${name}. Run mcode plugin marketplace list to see added marketplaces.`,
  );
}

function isAddedMarketplace(
  marketplace: McodePluginMarketplace | undefined,
): marketplace is McodePluginMarketplace {
  return marketplace !== undefined && !isBuiltInPluginMarketplace(marketplace);
}

function toCliPlugin(plugin: McodePluginView) {
  return {
    pluginId: plugin.pluginId,
    name: plugin.name,
    displayName: plugin.displayName,
    marketplaceName: plugin.marketplace,
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.description ? { description: plugin.description } : {}),
    ...(plugin.author ? { author: plugin.author } : {}),
    installed: plugin.installed,
    enabled: plugin.enabled,
    ...(plugin.unavailableReason ? { unavailableReason: plugin.unavailableReason } : {}),
    capabilities: plugin.capabilities,
  };
}

function toCliMarketplace(
  marketplace: McodePluginMarketplaceView,
  dataDir: string,
): McodePluginMarketplaceView {
  if (marketplace.source.kind !== 'local' || marketplace.source.path) return marketplace;
  return { ...marketplace, source: { ...marketplace.source, path: localPluginRoot(dataDir) } };
}

function formatMarketplaceRow(marketplace: McodePluginMarketplaceView, dataDir: string): string {
  return [
    marketplace.name,
    marketplace.builtIn ? 'built-in' : marketplace.source.kind,
    marketplaceLocation(marketplace, dataDir),
    marketplace.pluginCount === undefined ? '-' : formatPluginCount(marketplace.pluginCount),
    marketplace.builtIn ? '-' : `auto-sync ${marketplace.autoUpdate ? 'on' : 'off'}`,
    marketplace.lastErrorCode ? `error ${marketplace.lastErrorCode}` : 'ok',
  ]
    .map(sanitizeTerminalText)
    .join('\t');
}

function marketplaceLocation(marketplace: McodePluginMarketplaceView, dataDir: string): string {
  const { source } = marketplace;
  if (source.kind === 'official') return 'MiniMax registry';
  if (source.kind === 'local') return source.path ?? localPluginRoot(dataDir);
  if (source.kind === 'directory') return source.path ?? '-';
  const ref = source.ref ? `#${source.ref}` : '';
  const sparse = source.sparsePaths?.length ? ` (sparse: ${source.sparsePaths.join(', ')})` : '';
  return `${source.url ?? '-'}${ref}${sparse}`;
}

function formatPluginCount(count: number | undefined): string {
  if (count === undefined) return 'plugin count unknown';
  return `${count} ${count === 1 ? 'plugin' : 'plugins'}`;
}

function localPluginRoot(dataDir: string): string {
  return path.join(dataDir, 'plugins');
}

function formatCatalogFailure(failure: McodePluginCatalogFailure): string {
  const name = sanitizeTerminalText(failure.marketplace);
  return formatTuiActionFailure(failure.error, {
    summary: `Couldn't list Plugin marketplace ${name}.`,
    nextStep: `Run mcode plugin marketplace refresh ${name} to retry.`,
  });
}

function formatPluginRows(catalog: Pick<McodePluginCatalog, 'installed' | 'available'>): string {
  return [...catalog.installed, ...catalog.available]
    .map((plugin) => {
      const marker = plugin.unavailableReason
        ? '[!]'
        : plugin.enabled
          ? '[*]'
          : plugin.installed
            ? '[-]'
            : '[ ]';
      const state = plugin.installed ? (plugin.enabled ? 'enabled' : 'disabled') : 'available';
      const availability =
        plugin.unavailableReason === 'FORBIDDEN_BY_CONFIG'
          ? ' (blocked locally by config)'
          : plugin.unavailableReason
            ? ` (unavailable: ${sanitizeTerminalText(plugin.unavailableReason)})`
            : '';
      return `${marker} ${sanitizeTerminalText(plugin.pluginId)}\t${state}${availability}`;
    })
    .join('\n');
}

function formatPlugin(plugin: McodePluginView): string {
  return formatPluginRows({
    installed: plugin.installed ? [plugin] : [],
    available: plugin.installed ? [] : [plugin],
  });
}

/**
 * Splits `<name>@<marketplace>` at the last `@`, so a Plugin whose name contains `@`
 * is addressed with its marketplace spelled out, e.g. `team@tools@local`.
 */
function parseSelector(
  selector: string,
  explicitMarketplace?: McodePluginMarketplace,
): PluginTarget {
  const parsed = parsePluginSelector(selector);
  if (!parsed.name) throw new Error(`Invalid Plugin selector: ${selector}`);
  let marketplace: McodePluginMarketplace | undefined;
  if (parsed.marketplace !== undefined) {
    marketplace = normalizeMcodePluginMarketplace(parsed.marketplace);
    if (!marketplace) {
      throw new Error(
        `Invalid Plugin selector: ${selector}. Use <plugin>@<marketplace>, where the marketplace is official, local, or an added marketplace name.`,
      );
    }
  }
  if (marketplace && explicitMarketplace && marketplace !== explicitMarketplace) {
    throw new Error(
      `Plugin selector marketplace conflicts with --marketplace ${explicitMarketplace}.`,
    );
  }
  return { name: parsed.name, marketplace: marketplace ?? explicitMarketplace };
}

function selectPlugin(
  plugins: readonly McodePluginView[],
  { name, marketplace }: PluginTarget,
  failures: readonly McodePluginCatalogFailure[],
): McodePluginView {
  const matches = plugins.filter(
    (plugin) =>
      (marketplace === undefined || plugin.marketplace === marketplace) &&
      pluginIdKey({ name, marketplace: plugin.marketplace }) === pluginIdKey(plugin),
  );
  if (matches.length === 0) {
    const unlisted = failures.map((failure) => sanitizeTerminalText(failure.marketplace));
    throw new Error(
      `Plugin not found: ${name}${marketplace ? `@${marketplace}` : ''}${
        unlisted.length ? `. Couldn't list these marketplaces: ${unlisted.join(', ')}` : ''
      }`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Plugin ${name} matches multiple marketplaces; use one of: ${matches
        .map((plugin) => sanitizeTerminalText(plugin.pluginId))
        .join(', ')}.`,
    );
  }
  return matches[0] as McodePluginView;
}

/** Local folder sources resolve against the shell's directory; Git sources pass through. */
function resolveMarketplaceSource(source: string): string {
  if (source === '~' || /^~[\\/]/u.test(source)) return path.join(os.homedir(), source.slice(1));
  if (/^\.\.?(?:[\\/]|$)/u.test(source)) return path.resolve(source);
  return source;
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return /\bPLUGIN_MARKETPLACE_[A-Z_]+\b/u.exec(tuiErrorDiagnostic(error))?.[0];
}

async function createPluginCommandContext(
  version: string = 'unknown',
  lane?: string,
): Promise<McodePluginCommandContext> {
  const dataDir = await prepareTuiDataDir();
  const runtime = await createTuiRuntime({
    dataDir,
    workspaceDir: process.cwd(),
    version,
    surface: 'headless',
    ...(lane ? { lane } : {}),
  });
  const telemetry =
    !isVitestRuntime() && resolveTuiTelemetryPolicy(path.join(dataDir, 'config.yaml')).usageEnabled
      ? createMcodeBusinessTelemetry({
          ...resolveMcodeAuthEnvironment(),
          version,
        })
      : undefined;
  return {
    telemetry,
    application: new McodePluginApplication(runtime.adapter),
    dataDir,
    shutdown: async () => {
      await Promise.all([shutdownTuiRuntime(runtime), telemetry?.flush()]);
    },
  };
}

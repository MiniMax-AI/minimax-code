import path from 'node:path';

import { readAppReference } from '../../app/reader.js';
import { readOfficialMcpFile } from '../../mcp/config.js';
import { readPluginSkill } from '../../skill/reader.js';
import {
  canonicalizePluginRoot,
  readPluginJsonObject,
  resolvePluginFile,
  type CanonicalPluginRoot,
} from './filesystem.js';
import { readMiniMaxPluginAgents } from './agent/minimax.js';
import {
  readOptionalAppearanceContribution,
  type AppearanceReadResult,
} from '../appearance/reader.js';
import { readOptionalMiniAppContribution } from './miniapp/reader.js';
import { PluginPackageContractError } from './package-contract.js';
import { ignoredManifestFieldDiagnostics, PluginReaderError, readerFail } from './reader-errors.js';
import { readMiniMaxExtension } from './hook/extension.js';
import { readPluginHooks } from './hook/reader.js';
import {
  MARKETPLACE_CATEGORY_NAMES,
  pluginHarnessSchema,
  type MarketplaceCategoryName,
  type PluginAppReference,
  type PluginHostBinding,
  type PluginHostBindingSurface,
  type PluginPackageSource,
  type PluginPostInstallAction,
  type PluginPostInstallBrowser,
  type PluginReaderDiagnostic,
  type ReadPluginPackage,
} from './types.js';

/** 只解析声明。可信来源、驱动版本和内容摘要由执行端独立校验。 */
async function readPluginHarness(root: CanonicalPluginRoot, reference: unknown) {
  if (reference === undefined) return undefined;
  if (reference !== 'harness.json') readerFail('MANIFEST_SCHEMA_INVALID', 'Expected harness.json');
  const { value } = await readPluginJsonObject(root, reference, { portable: true });
  const result = pluginHarnessSchema.safeParse(value);
  if (!result.success)
    readerFail('MANIFEST_SCHEMA_INVALID', 'Invalid harness.json or unpinned driver');
  return result.data;
}

const MANIFEST_PATH = '.minimax-plugin/plugin.json';
const PLUGIN_NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const MAX_PLUGIN_NAME_LENGTH = 80;
const SEMVER =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const ICON_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)$/u;
const APP_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.app\.json$/u;
const MCP_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.mcp\.json$/u;
const SKILL_PATH = /^skills\/[A-Za-z0-9._-]+\/SKILL\.md$/u;
const AGENT_PATH = /^agents\/[a-z][a-z0-9_-]*\.md$/u;
const HOOK_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.json$/u;
const HOST_BINDING_PATH = /^bindings\/[A-Za-z0-9._-]+\.binding\.json$/u;
const HOST_BINDING_IDENTIFIER = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const HOST_BINDING_FIELDS = new Set([
  '$schema',
  'schemaVersion',
  'bindingId',
  'logicalToolName',
  'hostCapability',
  'requiredSkills',
  'allowedSurfaces',
]);
const HOST_CAPABILITY_FIELDS = new Set(['id', 'version']);
const SUPPORTED_HOST_BINDING_SURFACES = new Set<PluginHostBindingSurface>(['interactive']);
const MANIFEST_FIELDS = new Set([
  '$schema',
  'schemaVersion',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'icon',
  'darkIcon',
  'category',
  'exampleQueries',
  'apps',
  'mcpServers',
  'skills',
  'hooks',
  'hostBindings',
  'agents',
  'harness',
  // Work Share reads and normalizes this display-only metadata from the verified
  // archive. It does not add any executable capability to the package reader.
  'showcase',
  'postInstall',
  // `appearance/appearance.json`; a client without this field ignores it (spec 1.5).
  'appearance',
]);

/** The manifest `name` rule; a name that passes it is also a safe path segment. */
export function isMiniMaxPluginName(name: string): boolean {
  return name.length <= MAX_PLUGIN_NAME_LENGTH && PLUGIN_NAME.test(name);
}

export async function readMiniMaxPluginPackage(
  packageRoot: string,
  options: {
    source: Extract<PluginPackageSource, 'OFFICIAL' | 'LOCAL_MINIMAX'>;
    requireMiniApp?: boolean;
    /**
     * An extension preview candidate: a declared hooks document counts as content even when it
     * or its `modules` is invalid, so the author gets that diagnostic instead of "no executable
     * capability".
     */
    extensionCandidate?: boolean;
  },
): Promise<ReadPluginPackage> {
  const root = await canonicalizePluginRoot(packageRoot, { rejectSymlink: true });
  const { path: manifestPath, value } = await readPluginJsonObject(root, MANIFEST_PATH, {
    portable: true,
  });
  const manifest = readManifest(value);
  const harness = await readPluginHarness(root, value.harness);
  const iconPath = await resolvePluginFile(root, manifest.icon, { portable: true });
  const darkIconPath = manifest.darkIcon
    ? await resolvePluginFile(root, manifest.darkIcon, { portable: true })
    : undefined;
  const appResult = await readManifestApps(root, manifest.apps, options.source);
  const apps = appResult.apps;
  const mcpGroups = await Promise.all(
    manifest.mcpServers.map((relativePath) => readOfficialMcpFile(root, relativePath)),
  );
  const mcpServers = mcpGroups.flatMap((group) => group.servers);
  assertUniqueNames(mcpServers, 'MCP', (server) => server.name);
  const skills = await Promise.all(
    manifest.skills.map((relativePath) =>
      readPluginSkill(root, relativePath, {
        portable: true,
        expectedName: path.posix.basename(path.posix.dirname(relativePath)),
      }),
    ),
  );
  assertUniqueNames(skills, 'Skill', (skill) => skill.name);
  const hostBindings = await readPluginHostBindings(root, manifest.hostBindings);
  assertHostBindingSkills(hostBindings, new Set(skills.map((skill) => skill.name)));
  const hookResult = await readPluginHooks(root, {
    pluginName: manifest.name,
    declared: manifest.hooks,
    sourceFormat: 'MINIMAX',
  });
  const extensionResult = await readMiniMaxExtension(root, hookResult.modules);
  const agentResult = await readMiniMaxPluginAgents(root, {
    pluginName: manifest.name,
    declared: manifest.agents,
    skills,
  });
  const miniAppDiagnostics: PluginReaderDiagnostic[] = [];
  const miniapp = await readOptionalMiniAppContribution(
    root.path,
    mcpServers.map((server) => server.name),
    () => miniAppDiagnostics.push({ code: 'MINIAPP_DECLARATION_UNREADABLE' }),
  );
  assertRequiredMiniApp(miniapp, options.requireMiniApp);
  const appearanceResult = await readOptionalAppearanceContribution(root, value.appearance);
  const postInstall = readPostInstall(value.postInstall, options.source);
  const capabilityCount =
    apps.length +
    mcpServers.length +
    skills.length +
    hostBindings.length +
    hookResult.hooks.length +
    agentResult.agents.length +
    Number(Boolean(harness));
  const declaredHooks =
    options.extensionCandidate && manifest.hooks.length > 0 ? manifest.hooks : undefined;
  assertExecutableCapability(
    capabilityCount,
    [miniapp, extensionResult.extension, declaredHooks, appearanceResult.appearance],
    appResult.diagnostics,
  );

  return {
    source: options.source,
    manifestKind: 'MINIMAX',
    rootPath: root.path,
    manifestPath,
    name: manifest.name,
    ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    iconPath,
    ...(darkIconPath ? { darkIconPath } : {}),
    category: manifest.category,
    exampleQueries: manifest.exampleQueries,
    hostCapabilities: resolveHostCapabilities(options.source, hostBindings),
    apps,
    mcpServers,
    skills,
    hostBindings,
    ...(harness ? { harness } : {}),
    hooks: hookResult.hooks,
    ...(extensionResult.extension ? { extension: extensionResult.extension } : {}),
    ...(agentResult.agents.length > 0 ? { agents: agentResult.agents } : {}),
    ...(miniapp ? { miniapp } : {}),
    ...appearanceFields(appearanceResult),
    ...optionalPostInstall(postInstall.action),
    diagnostics: [
      ...appResult.diagnostics,
      ...postInstall.diagnostics,
      ...hookResult.diagnostics,
      ...extensionResult.diagnostics,
      ...agentResult.diagnostics,
      ...miniAppDiagnostics,
      ...appearanceResult.diagnostics,
      ...ignoredManifestFieldDiagnostics(value, MANIFEST_FIELDS),
    ],
  };
}

function assertExecutableCapability(
  capabilityCount: number,
  contributions: readonly (object | undefined)[],
  appDiagnostics: readonly PluginReaderDiagnostic[],
): void {
  if (capabilityCount === 0 && contributions.every((contribution) => !contribution)) {
    failWithoutCapability(appDiagnostics);
  }
}

/** An App-only package whose every reference was skipped reports why, not just emptiness. */
function failWithoutCapability(appDiagnostics: readonly PluginReaderDiagnostic[]): never {
  const skippedApp = appDiagnostics[0];
  if (!skippedApp) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax Plugin has no executable capability');
  }
  readerFail(
    skippedApp.code,
    `MiniMax Plugin has no executable capability after skipping App reference ${skippedApp.name}`,
  );
}

/**
 * Official packages are release-validated, so a broken App reference rejects the package. A local
 * package keeps its other capabilities and records each skipped reference, including a repeated
 * provider, as a diagnostic.
 */
async function readManifestApps(
  root: CanonicalPluginRoot,
  relativePaths: readonly string[],
  source: Extract<PluginPackageSource, 'OFFICIAL' | 'LOCAL_MINIMAX'>,
): Promise<{ apps: PluginAppReference[]; diagnostics: PluginReaderDiagnostic[] }> {
  if (source === 'OFFICIAL') {
    return {
      apps: await Promise.all(
        relativePaths.map((relativePath) => readAppReference(root, relativePath)),
      ),
      diagnostics: [],
    };
  }
  const apps: PluginAppReference[] = [];
  const diagnostics: PluginReaderDiagnostic[] = [];
  for (const relativePath of relativePaths) {
    let app: PluginAppReference;
    try {
      app = await readAppReference(root, relativePath);
    } catch (error) {
      // Portable-path violations come from the package contract layer, not the reader.
      if (!(error instanceof PluginReaderError || error instanceof PluginPackageContractError)) {
        throw error;
      }
      diagnostics.push({ code: error.code, capability: 'APP', name: relativePath });
      continue;
    }
    if (apps.some(({ provider }) => provider === app.provider)) {
      diagnostics.push({ code: 'APP_PROVIDER_DUPLICATE', capability: 'APP', name: app.provider });
      continue;
    }
    apps.push(app);
  }
  return { apps, diagnostics };
}

function assertRequiredMiniApp(
  miniapp: ReadPluginPackage['miniapp'],
  required: boolean | undefined,
): void {
  if (required && !miniapp) {
    readerFail('MINIAPP_MCODE_SCHEMA_INVALID', 'package.json#mcode must declare a MiniApp');
  }
}

async function readPluginHostBindings(
  root: CanonicalPluginRoot,
  relativePaths: readonly string[],
): Promise<PluginHostBinding[]> {
  if (relativePaths.length === 0) return [];
  const bindings = await Promise.all(
    relativePaths.map(async (relativePath) => {
      const { value } = await readPluginJsonObject(root, relativePath, { portable: true });
      return readHostBinding(value, relativePath);
    }),
  );
  assertUniqueHostBindingValues(
    bindings.map((binding) => binding.bindingId),
    'bindingId',
  );
  assertUniqueHostBindingValues(
    bindings.map((binding) => binding.logicalToolName),
    'logicalToolName',
  );
  return bindings;
}

/** A Host Binding may only require Skills the same package declares. */
function assertHostBindingSkills(
  hostBindings: readonly PluginHostBinding[],
  skillNames: ReadonlySet<string>,
): void {
  const invalidBinding = hostBindings.find((binding) =>
    binding.requiredSkills.some((skill) => !skillNames.has(skill)),
  );
  if (invalidBinding) {
    readerFail(
      'HOST_BINDING_SKILL_MISSING',
      `Host Binding ${invalidBinding.bindingId} references an undeclared Skill`,
    );
  }
}

function readHostBinding(
  value: Readonly<Record<string, unknown>>,
  sourcePath: string,
): PluginHostBinding {
  if (
    Object.keys(value).some((key) => !HOST_BINDING_FIELDS.has(key)) ||
    (value.$schema !== undefined && typeof value.$schema !== 'string') ||
    value.schemaVersion !== 1
  ) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', 'Host Binding must use strict schemaVersion 1');
  }
  const bindingId = readHostBindingIdentifier(value.bindingId, 'bindingId');
  const logicalToolName = readHostBindingIdentifier(value.logicalToolName, 'logicalToolName');
  const hostCapability = readHostCapability(value.hostCapability);
  const requiredSkills = readUniqueHostBindingIdentifiers(value.requiredSkills, 'requiredSkills');
  if (requiredSkills.length === 0) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', 'requiredSkills must not be empty');
  }
  const allowedSurfaces = readAllowedHostBindingSurfaces(value.allowedSurfaces);
  return {
    schemaVersion: 1,
    bindingId,
    logicalToolName,
    hostCapability,
    requiredSkills,
    allowedSurfaces,
    sourcePath,
  };
}

function readHostCapability(value: unknown): { readonly id: string; readonly version: number } {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !HOST_CAPABILITY_FIELDS.has(key)) ||
    !Number.isSafeInteger(value.version) ||
    (value.version as number) < 1
  ) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', 'hostCapability is invalid');
  }
  return {
    id: readHostBindingIdentifier(value.id, 'hostCapability.id'),
    version: value.version as number,
  };
}

function readAllowedHostBindingSurfaces(value: unknown): PluginHostBindingSurface[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (surface) =>
        typeof surface !== 'string' || !SUPPORTED_HOST_BINDING_SURFACES.has(surface as never),
    ) ||
    new Set(value).size !== value.length
  ) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', 'allowedSurfaces is invalid');
  }
  return value as PluginHostBindingSurface[];
}

function readUniqueHostBindingIdentifiers(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', `${label} must be a string array`);
  }
  const identifiers = (value as string[]).map((item) => readHostBindingIdentifier(item, label));
  if (new Set(identifiers).size !== identifiers.length) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', `${label} contains a duplicate`);
  }
  return identifiers;
}

function readHostBindingIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > 128 || !HOST_BINDING_IDENTIFIER.test(value)) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', `${label} is invalid`);
  }
  return value;
}

function assertUniqueHostBindingValues(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    readerFail('HOST_BINDING_SCHEMA_INVALID', `Host Binding contains duplicate ${label}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface MiniMaxManifest {
  readonly name: string;
  readonly displayName?: string;
  readonly version: string;
  readonly description: string;
  readonly author: string;
  readonly icon: string;
  readonly darkIcon?: string;
  readonly category: MarketplaceCategoryName;
  readonly exampleQueries: string[];
  readonly apps: string[];
  readonly mcpServers: string[];
  readonly skills: string[];
  readonly hooks: string[];
  readonly hostBindings: string[];
  readonly agents: string[];
}

function readManifest(value: Record<string, unknown>): MiniMaxManifest {
  assertManifestEnvelope(value);
  const identity = readManifestIdentity(value);
  const icon = readManifestIcon(value.icon);
  const darkIcon =
    value.darkIcon === undefined ? undefined : readManifestIcon(value.darkIcon, 'darkIcon');
  const category = readManifestCategory(value.category);
  const exampleQueries = readExampleQueries(value.exampleQueries);
  const capabilities = readManifestCapabilities(value);
  const agents =
    value.agents === undefined ? [] : referenceArray(value.agents, 'agents', AGENT_PATH);
  return {
    ...identity,
    icon,
    ...(darkIcon ? { darkIcon } : {}),
    category,
    exampleQueries,
    ...capabilities,
    agents,
  };
}

function assertManifestEnvelope(value: Record<string, unknown>): void {
  // Host capabilities are granted only through Host Bindings, never by a manifest claim.
  if (Object.hasOwn(value, 'hostCapabilities')) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax manifest cannot declare host capabilities');
  }
  if (
    (value.$schema !== undefined && typeof value.$schema !== 'string') ||
    value.schemaVersion !== 1
  ) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax manifest schemaVersion must be 1');
  }
}

function readManifestIdentity(
  value: Record<string, unknown>,
): Pick<MiniMaxManifest, 'name' | 'displayName' | 'version' | 'description' | 'author'> {
  const name = requiredString(value.name, 'name');
  if (!isMiniMaxPluginName(name)) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax Plugin name is invalid');
  }
  const version = requiredString(value.version, 'version');
  if (version.length > 128 || !SEMVER.test(version)) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax Plugin version is not semver');
  }
  const displayName = optionalString(value.displayName, 'displayName');
  const description = requiredString(value.description, 'description');
  const author = requiredString(value.author, 'author');
  return {
    name,
    ...(displayName ? { displayName } : {}),
    version,
    description,
    author,
  };
}

function readManifestIcon(value: unknown, label = 'icon'): string {
  const icon = requiredString(value, label);
  if (icon.length > 512 || !ICON_PATH.test(icon)) {
    readerFail('MANIFEST_SCHEMA_INVALID', `MiniMax Plugin ${label} path is invalid`);
  }
  return icon;
}

function readManifestCategory(category: unknown): MarketplaceCategoryName {
  if (
    typeof category !== 'string' ||
    !MARKETPLACE_CATEGORY_NAMES.includes(category as MarketplaceCategoryName)
  ) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax Plugin category is invalid');
  }
  return category as MarketplaceCategoryName;
}

function readExampleQueries(value: unknown): string[] {
  const exampleQueries = stringArray(value, 'exampleQueries');
  if (exampleQueries.some((query) => !query.trim())) {
    readerFail('MANIFEST_SCHEMA_INVALID', 'MiniMax Plugin example query is blank');
  }
  return exampleQueries;
}

function readManifestCapabilities(
  value: Record<string, unknown>,
): Pick<MiniMaxManifest, 'apps' | 'mcpServers' | 'skills' | 'hooks' | 'hostBindings'> {
  const apps = referenceArray(value.apps, 'apps', APP_PATH);
  const mcpServers = referenceArray(value.mcpServers, 'mcpServers', MCP_PATH);
  const skills = referenceArray(value.skills, 'skills', SKILL_PATH);
  const hooks = value.hooks === undefined ? [] : referenceArray(value.hooks, 'hooks', HOOK_PATH);
  const hostBindings =
    value.hostBindings === undefined
      ? []
      : referenceArray(value.hostBindings, 'hostBindings', HOST_BINDING_PATH);
  return { apps, mcpServers, skills, hooks, hostBindings };
}

function referenceArray(value: unknown, label: string, pattern: RegExp): string[] {
  const items = uniqueStringArray(value, label);
  if (items.some((item) => item.length > 512 || !pattern.test(item))) {
    readerFail('MANIFEST_SCHEMA_INVALID', `${label} contains an invalid path`);
  }
  return items;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    readerFail('MANIFEST_SCHEMA_INVALID', `${label} must be a string array`);
  }
  return value as string[];
}

function uniqueStringArray(value: unknown, label: string): string[] {
  const items = stringArray(value, label);
  if (new Set(items).size !== items.length) {
    readerFail('MANIFEST_SCHEMA_INVALID', `${label} contains a duplicate`);
  }
  return items;
}

function requiredString(value: unknown, label: string): string {
  const parsed = optionalString(value, label);
  if (!parsed) readerFail('MANIFEST_SCHEMA_INVALID', `${label} is required`);
  return parsed;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    readerFail('MANIFEST_SCHEMA_INVALID', `${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertUniqueNames<T>(
  values: readonly T[],
  label: string,
  nameOf: (value: T) => string,
): void {
  const names = values.map(nameOf);
  if (new Set(names).size !== names.length) {
    readerFail('MANIFEST_SCHEMA_INVALID', `MiniMax Plugin contains duplicate ${label} names`);
  }
}

function resolveHostCapabilities(
  source: PluginPackageSource,
  bindings: readonly PluginHostBinding[],
): ReadPluginPackage['hostCapabilities'] {
  return source === 'OFFICIAL' &&
    bindings.some(
      (binding) =>
        binding.hostCapability.id === 'computer.use' && binding.hostCapability.version === 1,
    )
    ? ['computer-use']
    : [];
}

const POST_INSTALL_FIELDS: Readonly<Record<PluginPostInstallAction['type'], ReadonlySet<string>>> =
  {
    openUrl: new Set(['type', 'label', 'url', 'browser']),
    openSettings: new Set(['type', 'label', 'page']),
  };
const POST_INSTALL_LABEL_MAX = 40;
const POST_INSTALL_URL_MAX = 2048;
/** A named browser only opens that vendor's extension store. */
const POST_INSTALL_BROWSER_HOSTS: Readonly<Record<PluginPostInstallBrowser, string>> = {
  chrome: 'chromewebstore.google.com',
  edge: 'microsoftedge.microsoft.com',
};

/** The appearance keys of the package; an absent one contributes no key. */
function appearanceFields(
  result: AppearanceReadResult,
): Pick<ReadPluginPackage, 'appearance' | 'appearanceDeclarationValid'> {
  return {
    ...(result.appearance ? { appearance: result.appearance } : {}),
    ...(result.declarationValid ? { appearanceDeclarationValid: true } : {}),
  };
}

/** An absent action contributes no key, so every projection stays exact-optional. */
function optionalPostInstall(action: PluginPostInstallAction | undefined): {
  readonly postInstall?: PluginPostInstallAction;
} {
  return action ? { postInstall: action } : {};
}

/**
 * `postInstall` sends the user to an external page from a button that looks like part of the
 * install, so only an official package may declare it: a local or imported package never reaches
 * that projection, and its declaration is dropped with a diagnostic. Within that boundary it is an
 * optional convenience, so a malformed declaration never blocks installation: it is dropped and
 * reported too. Only https URLs are accepted, and a named browser is limited to its own extension
 * store host. `openSettings` names one Host settings page and carries no URL.
 */
function readPostInstall(
  value: unknown,
  source: Extract<PluginPackageSource, 'OFFICIAL' | 'LOCAL_MINIMAX'>,
): {
  action?: PluginPostInstallAction;
  diagnostics: PluginReaderDiagnostic[];
} {
  if (value === undefined) return { diagnostics: [] };
  if (source !== 'OFFICIAL') {
    return { diagnostics: [{ code: 'POST_INSTALL_SOURCE_IGNORED', name: 'postInstall' }] };
  }
  const action = parsePostInstall(value);
  return action
    ? { action, diagnostics: [] }
    : { diagnostics: [{ code: 'POST_INSTALL_INVALID_IGNORED', name: 'postInstall' }] };
}

function parsePostInstall(value: unknown): PluginPostInstallAction | undefined {
  if (!isRecord(value)) return undefined;
  const { type } = value;
  if (type !== 'openUrl' && type !== 'openSettings') return undefined;
  if (Object.keys(value).some((key) => !POST_INSTALL_FIELDS[type].has(key))) return undefined;
  const label = postInstallLabel(value.label);
  if (!label) return undefined;
  if (type === 'openSettings') {
    return value.page === 'browser' ? { type, label, page: 'browser' } : undefined;
  }
  return parseOpenUrlPostInstall(value, label);
}

function parseOpenUrlPostInstall(
  value: Record<string, unknown>,
  label: string,
): PluginPostInstallAction | undefined {
  const url = postInstallUrl(value.url);
  if (!url) return undefined;
  if (value.browser === undefined) return { type: 'openUrl', label, url: url.href };
  const browser = postInstallBrowser(value.browser);
  if (!browser || url.hostname !== POST_INSTALL_BROWSER_HOSTS[browser]) return undefined;
  return { type: 'openUrl', label, url: url.href, browser };
}

function postInstallLabel(value: unknown): string | undefined {
  const label = typeof value === 'string' ? value.trim() : '';
  return label && label.length <= POST_INSTALL_LABEL_MAX ? label : undefined;
}

function postInstallUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > POST_INSTALL_URL_MAX) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  return url.protocol === 'https:' && !url.username && !url.password ? url : undefined;
}

function postInstallBrowser(value: unknown): PluginPostInstallBrowser | undefined {
  return value === 'chrome' || value === 'edge' ? value : undefined;
}

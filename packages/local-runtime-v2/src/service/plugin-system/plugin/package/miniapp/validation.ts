import path from 'node:path';

import {
  MINIAPP_DEVICE_ACCESS_ITEMS,
  MINIAPP_PERMISSION_DOMAINS,
  MINIAPP_CAPABILITY_BY_LEGACY_AGENT_ACCESS,
  isMiniAppDeviceAccessItem,
  isMiniAppHostAccess,
  isMiniAppLegacyAgentAccess,
  isMiniAppPermissionItem,
  miniAppCapabilityForGrant,
  validateMiniAppFileHandlers,
  validateMiniAppSurfaceWindow,
  type MiniAppAgentCapability,
  type MiniAppDeviceAccessItem,
  type MiniAppFileHandler,
  type MiniAppHostAccess,
} from '@mavis/shared/miniapp-surface';

import { MINIAPP_AGENT_MAX_CONCURRENCY } from '../../../../miniapp/index.js';

import {
  isRecord,
  resolvePluginDirectory,
  resolvePluginFile,
  type CanonicalPluginRoot,
} from '../filesystem.js';
import { validatePluginPortablePath } from '../package-contract.js';
import { PluginReaderError, readerFail } from '../reader-errors.js';
import type {
  MiniAppArtifacts,
  MiniAppContribution,
  MiniAppMcpEndpoint,
  MiniAppProcessRuntime,
  MiniAppSurfaceWindow,
} from '../types.js';
import { isMiniAppRuntimePayloadExcludedPath, isPathCoveredByRoots } from './path.js';
import { parseMcodeEngineRequirement } from './engines.js';

const MINIAPP_FIELDS = new Set([
  'schemaVersion',
  'artifacts',
  'runtime',
  'surface',
  'mcpEndpoints',
  'hostConnectorAccess',
  'permissions',
  'agentAccess',
  'agentConcurrency',
  'engines',
  'toolAccess',
  'deviceAccess',
  'hostAccess',
  'fileHandlers',
]);
const ARTIFACT_FIELDS = new Set(['client', 'node']);
const PROCESS_RUNTIME_FIELDS = new Set(['kind', 'entry', 'lifecycle']);
const SURFACE_FIELDS = new Set(['path', 'window', 'widget']);
const MCP_ENDPOINT_FIELDS = new Set(['server', 'path']);
const HOST_CONNECTOR_ACCESS_FIELDS = new Set(['providers']);
const ENGINES_FIELDS = new Set(['mcode']);
const MCP_SERVER = /^[a-zA-Z0-9_-]{1,128}$/u;

export async function readMiniAppManifest(
  root: CanonicalPluginRoot,
  value: Record<string, unknown>,
  mcpServerNames: readonly string[],
  payloadDirectory: 'liveboard' | 'miniapp',
): Promise<Omit<MiniAppContribution, 'manifestPath'>> {
  const unsupported = Object.keys(value).filter((key) => !MINIAPP_FIELDS.has(key));
  if (unsupported.length > 0) {
    miniAppFail(
      'MANIFEST_FIELD_UNSUPPORTED',
      `Mini App manifest field(s) not supported by this MCode version: ${unsupported.sort().join(', ')}. Update MCode or remove the field.`,
    );
  }
  if (value.schemaVersion !== 1) {
    miniAppFail('MANIFEST_SCHEMA_INVALID', 'Mini App manifest must use strict schemaVersion 1');
  }
  const artifacts = await readArtifacts(root, value.artifacts, payloadDirectory);
  const runtime = await readRuntime(root, value.runtime, artifacts);
  const surface = readSurface(value.surface);
  const mcpEndpoints = readMcpEndpoints(value.mcpEndpoints, mcpServerNames);
  const access = readPermissions(value);
  const agentAccess = access.agentAccess;
  const agentConcurrency = readAgentConcurrency(value.agentConcurrency);
  const engines = readEngines(value.engines);
  const toolAccess = access.toolAccess;
  const deviceAccess = access.deviceAccess;
  const hostAccess = access.hostAccess;
  const fileHandlers = readFileHandlers(value.fileHandlers);
  return {
    artifacts,
    runtime,
    surface,
    mcpEndpoints,
    ...definedFields({
      hostConnectorAccess:
        access.connectors === undefined ? undefined : { providers: [...access.connectors] },
      agentAccess,
      agentConcurrency,
      engines,
      toolAccess,
      deviceAccess,
      hostAccess,
      fileHandlers,
    }),
  };
}

/** Keeps only the optional manifest fields that were declared. */
function definedFields<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, field]) => field !== undefined),
  ) as Partial<T>;
}

async function readArtifacts(
  root: CanonicalPluginRoot,
  value: unknown,
  payloadDirectory: 'liveboard' | 'miniapp',
): Promise<MiniAppArtifacts> {
  if (!isRecord(value) || hasUnknownField(value, ARTIFACT_FIELDS)) {
    miniAppFail('ARTIFACTS_INVALID', 'artifacts must be an object');
  }
  const client = await readArtifactRoots(root, value.client, 'artifacts.client', payloadDirectory);
  const node = await readArtifactRoots(root, value.node, 'artifacts.node', payloadDirectory);
  return { client, node };
}

async function readArtifactRoots(
  root: CanonicalPluginRoot,
  value: unknown,
  label: string,
  payloadDirectory: 'liveboard' | 'miniapp',
): Promise<string[]> {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== 'string')
  ) {
    miniAppFail('ARTIFACTS_INVALID', `${label} must be a non-empty string array`);
  }
  const roots = (value as string[]).map((item) => normalizePluginPath(item, label));
  if (new Set(roots).size !== roots.length) {
    miniAppFail('ARTIFACTS_INVALID', `${label} contains a duplicate`);
  }
  for (const artifactRoot of roots) {
    if (!artifactRoot.startsWith(`${payloadDirectory}/`)) {
      miniAppFail('ARTIFACTS_INVALID', `${label} must stay under ${payloadDirectory}/`);
    }
    if (isMiniAppRuntimePayloadExcludedPath(artifactRoot)) {
      miniAppFail('ARTIFACTS_EXCLUDED', `${artifactRoot} is excluded from runtime payloads`);
    }
    await resolveFileOrDirectory(root, artifactRoot);
  }
  return roots;
}

async function readRuntime(
  root: CanonicalPluginRoot,
  value: unknown,
  artifacts: MiniAppArtifacts,
): Promise<MiniAppProcessRuntime> {
  if (!isRecord(value)) miniAppFail('RUNTIME_INVALID', 'runtime must be an object');
  if (value.kind === 'process') {
    return readProcessRuntime(root, value, artifacts);
  }
  miniAppFail('RUNTIME_INVALID', 'runtime.kind must be process');
}

async function readProcessRuntime(
  root: CanonicalPluginRoot,
  value: Record<string, unknown>,
  artifacts: MiniAppArtifacts,
): Promise<MiniAppProcessRuntime> {
  if (hasUnknownField(value, PROCESS_RUNTIME_FIELDS)) {
    miniAppFail('RUNTIME_INVALID', 'process runtime contains an unknown field');
  }
  const entry = normalizePluginPath(value.entry, 'runtime.entry');
  if (!/\.(?:[cm]?js)$/u.test(entry)) {
    miniAppFail('RUNTIME_INVALID', 'process runtime entry must end in .js, .mjs, or .cjs');
  }
  await resolveDeclaredFile(root, entry);
  if (!isPathCoveredByRoots(entry, artifacts.node)) {
    miniAppFail('RUNTIME_ENTRY_NOT_ARTIFACT', 'process entry must be covered by node artifacts');
  }
  const lifecycle = value.lifecycle ?? 'on-demand';
  if (lifecycle !== 'on-demand' && lifecycle !== 'background') {
    miniAppFail('RUNTIME_INVALID', 'process lifecycle is invalid');
  }
  // `background` was briefly documented before Host admission shipped. Keep
  // accepting the spelling at the reader seam without exporting runtime policy.
  return { kind: 'process', entry, lifecycle: 'on-demand' };
}

function readSurface(value: unknown): MiniAppContribution['surface'] {
  if (!isRecord(value) || hasUnknownField(value, SURFACE_FIELDS)) {
    miniAppFail('SURFACE_INVALID', 'surface must contain only path and optional window/widget');
  }
  const route = normalizeRoutePath(value.path, 'surface.path');
  const window = readSurfaceWindow(value.window);
  const base = { path: route, ...(window ? { window } : {}) };
  const widget = readSurfaceWidget(value.widget);
  return { ...base, ...(widget ? { widget } : {}) };
}

function readSurfaceWidget(widget: unknown): NonNullable<MiniAppContribution['surface']>['widget'] {
  if (widget === undefined) return undefined;
  if (
    !isRecord(widget) ||
    hasUnknownField(widget, new Set(['kind', 'size'])) ||
    (widget.kind !== 'display' && widget.kind !== 'interactive') ||
    (widget.size !== 'small' && widget.size !== 'medium')
  ) {
    miniAppFail('SURFACE_INVALID', 'widget must declare its kind and supported size');
  }
  return { kind: widget.kind, size: widget.size };
}

/**
 * Defaults, position, `parent`, `title`, and close behavior are applied by the
 * Electron side; this reader only enforces the shared `surface.window` rule set.
 */
function readSurfaceWindow(value: unknown): MiniAppSurfaceWindow | undefined {
  if (value === undefined) return undefined;
  const result = validateMiniAppSurfaceWindow(value);
  if (!result.ok) miniAppFail('SURFACE_INVALID', result.reason);
  return result.value;
}

function readMcpEndpoints(value: unknown, mcpServerNames: readonly string[]): MiniAppMcpEndpoint[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    miniAppFail('MCP_ENDPOINTS_INVALID', 'mcpEndpoints must be an array');
  }
  const knownServers = new Set(mcpServerNames);
  const serverKeys = new Set<string>();
  const pathKeys = new Set<string>();
  return value.map((item) => {
    if (
      !isRecord(item) ||
      hasUnknownField(item, MCP_ENDPOINT_FIELDS) ||
      typeof item.server !== 'string' ||
      !MCP_SERVER.test(item.server)
    ) {
      miniAppFail('MCP_ENDPOINTS_INVALID', 'MCP endpoint is invalid');
    }
    const routePath = normalizeRoutePath(item.path, 'mcpEndpoints.path');
    if (!knownServers.has(item.server)) {
      miniAppFail(
        'MCP_ENDPOINTS_INVALID',
        `MCP server ${item.server} is not declared by the Plugin`,
      );
    }
    if (serverKeys.has(item.server) || pathKeys.has(routePath)) {
      miniAppFail('MCP_ENDPOINTS_INVALID', 'MCP endpoint server and path must be unique');
    }
    serverKeys.add(item.server);
    pathKeys.add(routePath);
    return { server: item.server, path: routePath };
  });
}

/** The manifest fields that together express the same permission set as `permissions`. */
const LEGACY_ACCESS_FIELDS = [
  'agentAccess',
  'toolAccess',
  'deviceAccess',
  'hostAccess',
  'hostConnectorAccess',
] as const;

interface ResolvedAccess {
  readonly agentAccess: MiniAppAgentCapability[] | undefined;
  readonly toolAccess: 'call'[] | undefined;
  readonly deviceAccess: MiniAppDeviceAccessItem[] | undefined;
  readonly hostAccess: MiniAppHostAccess[] | undefined;
  /** Connector providers; also the `connector:<provider>` permission items. */
  readonly connectors: readonly string[] | undefined;
}

/**
 * The vocabulary of one `permissions` group, read from the shared table: the same answer
 * `parseMiniAppPermissionId` judges the `<group>:<item>` switch by, so a manifest cannot declare
 * a switch the Host refuses to read.
 */
function owns(group: string): (item: unknown) => boolean {
  return (item) => typeof item === 'string' && isMiniAppPermissionItem(group, item);
}

/** One capability per declared group, in the order the shared table lists them. */
function readGrantedCapabilities(
  groups: ReadonlyMap<string, readonly string[]>,
): MiniAppAgentCapability[] {
  const capabilities: MiniAppAgentCapability[] = [];
  for (const group of MINIAPP_PERMISSION_DOMAINS) {
    for (const item of groups.get(group) ?? []) {
      const capability = miniAppCapabilityForGrant(group, item);
      if (capability) capabilities.push(capability);
    }
  }
  return capabilities;
}

function readPermissions(manifest: Record<string, unknown>): ResolvedAccess {
  const value = manifest.permissions;
  if (value === undefined) {
    return {
      agentAccess: readAgentAccess(manifest.agentAccess),
      toolAccess: readToolAccess(manifest.toolAccess),
      deviceAccess: readDeviceAccess(manifest.deviceAccess),
      hostAccess: readHostAccess(manifest.hostAccess),
      connectors: readConnectorAccess(manifest),
    };
  }
  assertPermissionsReplacesLegacyFields(manifest);
  if (!isRecord(value)) {
    miniAppFail('PERMISSIONS_INVALID', 'permissions must be a grouped object');
  }
  const groups = readDeclaredPermissionGroups(value);
  // One capability per declared group, so `{}` still means "declared, grants nothing".
  const capabilities = readGrantedCapabilities(groups);
  return {
    agentAccess:
      value.agent === undefined && value.session === undefined ? undefined : capabilities,
    toolAccess: groups.get('tool') as 'call'[] | undefined,
    deviceAccess: groups.get('device') as MiniAppDeviceAccessItem[] | undefined,
    hostAccess: groups.get('host') as MiniAppHostAccess[] | undefined,
    connectors: groups.get('connector'),
  };
}

/** `permissions` and the legacy fields are two spellings of one set; a manifest picks one. */
function assertPermissionsReplacesLegacyFields(manifest: Record<string, unknown>): void {
  const declared = LEGACY_ACCESS_FIELDS.filter((field) => manifest[field] !== undefined);
  if (declared.length > 0) {
    miniAppFail(
      'PERMISSIONS_INVALID',
      `permissions replaces ${declared.join(', ')}; declare one spelling or the other`,
    );
  }
}

/**
 * Every declared group, validated once; each resolved field is assembled from this result rather
 * than handed back to the legacy readers, whose error codes belong to the older fields. Groups
 * absent from the manifest are absent here too.
 */
function readDeclaredPermissionGroups(
  value: Record<string, unknown>,
): ReadonlyMap<string, readonly string[]> {
  for (const group of Object.keys(value)) {
    if (!(MINIAPP_PERMISSION_DOMAINS as readonly string[]).includes(group)) {
      miniAppFail('PERMISSIONS_INVALID', `permissions contains an unknown group: ${group}`);
    }
  }
  const groups = new Map<string, readonly string[]>();
  for (const group of MINIAPP_PERMISSION_DOMAINS) {
    const declared = value[group];
    const items =
      group === 'connector'
        ? readPermissionGroupProviders(declared)
        : readPermissionGroup(group, declared, owns(group));
    if (items) groups.set(group, items);
  }
  return groups;
}

/**
 * `permissions.connector`: a list of provider ids, which is exactly what the
 * `hostConnectorAccess` provider list holds, so the provider rules are read from that one
 * translator. A value that is not a list is handed over as-is and fails those rules, which keeps
 * the older `{ providers: [...] }` shape from being accepted here.
 */
function readPermissionGroupProviders(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const providers = Array.isArray(value) ? value : { providers: value };
  return readPermissionProviders({ providers }, 'PERMISSIONS_INVALID');
}

/**
 * One `permissions.<group>` list: every item must belong to the group, and duplicates are
 * rejected. `isOwnItem` is the group's own vocabulary, so a valid item of another group fails
 * here rather than being silently accepted.
 */
function readPermissionGroup(
  group: string,
  value: unknown,
  isOwnItem: (item: unknown) => boolean,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    miniAppFail('PERMISSIONS_INVALID', `permissions.${group} must be an array`);
  }
  const items = new Set<string>();
  for (const item of value) {
    if (!isOwnItem(item)) {
      miniAppFail(
        'PERMISSIONS_INVALID',
        `permissions.${group} contains an unknown item: ${JSON.stringify(item)}`,
      );
    }
    if (items.has(item as string)) {
      miniAppFail('PERMISSIONS_INVALID', `permissions.${group} contains a duplicate: ${item}`);
    }
    items.add(item as string);
  }
  return [...items];
}

function readConnectorAccess(manifest: Record<string, unknown>): readonly string[] | undefined {
  const declared = manifest.hostConnectorAccess;
  return declared === undefined
    ? undefined
    : readPermissionProviders(declared, 'HOST_CONNECTOR_ACCESS_INVALID');
}

function readPermissionProviders(
  value: unknown,
  code: 'PERMISSIONS_INVALID' | 'HOST_CONNECTOR_ACCESS_INVALID' = 'PERMISSIONS_INVALID',
): string[] {
  // `null` is a declaration too: an author wrote the key and meant something, so it is rejected
  // rather than read as "absent".
  if (!isRecord(value)) {
    miniAppFail(code, 'connector access must be an object with providers');
  }
  for (const key of Object.keys(value)) {
    if (!HOST_CONNECTOR_ACCESS_FIELDS.has(key)) {
      miniAppFail(code, `connector access contains an unknown key: ${key}`);
    }
  }
  if (!Array.isArray(value.providers)) {
    miniAppFail(code, 'connector access providers must be an array');
  }
  const providers: string[] = [];
  for (const provider of value.providers) {
    if (typeof provider !== 'string' || !isMiniAppPermissionItem('connector', provider)) {
      miniAppFail(
        code,
        `connector access providers contains an invalid provider: ${JSON.stringify(provider)}`,
      );
    }
    if (providers.includes(provider)) {
      miniAppFail(code, `connector access providers contains a duplicate: ${provider}`);
    }
    providers.push(provider);
  }
  return providers;
}

/**
 * `agentAccess` as published Hosts accepted it: `["session.run", "session.read"]`. The names are
 * translated here and nowhere else — `session.run` meant what `agent.run` means now. Nothing is
 * reported: reader diagnostics mean a skipped component to every consumer, and nothing is skipped.
 */
function readAgentAccess(value: unknown): MiniAppAgentCapability[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    miniAppFail(
      'AGENT_ACCESS_INVALID',
      'agentAccess may only contain session.run and session.read',
    );
  }
  if (!value.every(isMiniAppLegacyAgentAccess)) {
    miniAppFail(
      'AGENT_ACCESS_INVALID',
      'agentAccess may only contain session.run and session.read',
    );
  }
  const capabilities = value.map((item) => MINIAPP_CAPABILITY_BY_LEGACY_AGENT_ACCESS[item]);
  return [...new Set(capabilities)];
}

/** Allowed without `agentAccess`, where it has no effect. */
function readAgentConcurrency(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MINIAPP_AGENT_MAX_CONCURRENCY
  ) {
    miniAppFail(
      'AGENT_CONCURRENCY_INVALID',
      `agentConcurrency must be an integer from 1 to ${MINIAPP_AGENT_MAX_CONCURRENCY}`,
    );
  }
  return value;
}

function readEngines(value: unknown): { mcode: string } | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    hasUnknownField(value, ENGINES_FIELDS) ||
    typeof value.mcode !== 'string' ||
    parseMcodeEngineRequirement(value.mcode) === undefined
  ) {
    miniAppFail('ENGINES_INVALID', 'engines.mcode must be ">=MAJOR.MINOR.PATCH"');
  }
  return { mcode: value.mcode.trim() };
}

/** `toolAccess` grants one ability, like `agentAccess`; which tools may run is the Host's rules. */
function readToolAccess(value: unknown): 'call'[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((capability) => capability !== 'call')) {
    miniAppFail('TOOL_ACCESS_INVALID', 'toolAccess may only contain call');
  }
  return [...new Set(value as 'call'[])];
}

/** Host behavior the page may observe; each declaration has its own user switch. */
function readHostAccess(value: unknown): MiniAppHostAccess[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(isMiniAppHostAccess)) {
    miniAppFail('HOST_ACCESS_INVALID', 'hostAccess may only contain navigation.read');
  }
  return [...new Set(value)];
}

/** `deviceAccess` lists the device permissions the page may hold, each a user switch. */
function readDeviceAccess(value: unknown): MiniAppDeviceAccessItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(isMiniAppDeviceAccessItem)) {
    miniAppFail(
      'DEVICE_ACCESS_INVALID',
      `deviceAccess may only contain ${MINIAPP_DEVICE_ACCESS_ITEMS.join(', ')}`,
    );
  }
  return [...new Set(value)];
}

/**
 * `fileHandlers` declares which file extensions open this Mini App and at which page. Paths get
 * the `surface.path` normalization (trim, leading `/`); every rule after that is the shared
 * `validateMiniAppFileHandlers` the Main broker also applies, so a handler kept here passes there.
 */
function readFileHandlers(value: unknown): MiniAppFileHandler[] | undefined {
  if (value === undefined) return undefined;
  const result = validateMiniAppFileHandlers(withNormalizedHandlerPaths(value));
  if (!result.ok) {
    miniAppFail(
      result.kind === 'path' ? 'ROUTE_PATH_INVALID' : 'FILE_HANDLERS_INVALID',
      result.reason,
    );
  }
  return result.value;
}

/** Normalizes only string paths; anything malformed is left for the shared validator to name. */
function withNormalizedHandlerPaths(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item: unknown) => {
    if (!isRecord(item) || typeof item.path !== 'string') return item;
    const route = item.path.trim();
    return { ...item, path: route && !route.startsWith('/') ? `/${route}` : route };
  });
}

async function resolveFileOrDirectory(
  root: CanonicalPluginRoot,
  relativePath: string,
): Promise<void> {
  try {
    await resolvePluginFile(root, relativePath, { portable: true });
    return;
  } catch (error) {
    if (
      !(error instanceof PluginReaderError) ||
      !['PLUGIN_FILE_INVALID', 'PLUGIN_FILE_NOT_FOUND', 'PLUGIN_PATH_NOT_FOUND'].includes(
        error.code,
      )
    ) {
      miniAppFail('ARTIFACTS_INVALID', `${relativePath} is not a valid artifact path`);
    }
  }
  try {
    await resolvePluginDirectory(root, relativePath);
  } catch (error) {
    miniAppFail('ARTIFACTS_INVALID', `${relativePath} is not a valid artifact path`);
  }
}

async function resolveDeclaredFile(root: CanonicalPluginRoot, relativePath: string): Promise<void> {
  try {
    await resolvePluginFile(root, relativePath, { portable: true });
  } catch {
    miniAppFail('RUNTIME_INVALID', `${relativePath} is not a valid runtime file`);
  }
}

function normalizePluginPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\\')) {
    miniAppFail('PATH_INVALID', `${label} must be a plugin-relative path`);
  }
  const withoutDot = value.trim().replace(/^\.\//u, '');
  const normalized = path.posix.normalize(withoutDot);
  try {
    validatePluginPortablePath(normalized);
  } catch {
    miniAppFail('PATH_INVALID', `${label} must be a canonical portable path`);
  }
  if (normalized !== withoutDot) {
    miniAppFail('PATH_INVALID', `${label} must be canonical`);
  }
  return normalized;
}

function normalizeRoutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    miniAppFail('ROUTE_PATH_INVALID', `${label} must be a non-empty route path`);
  }
  const route = value.trim();
  assertRouteIsHostRelative(route, label);
  const withSlash = route.startsWith('/') ? route : `/${route}`;
  if (path.posix.normalize(withSlash) !== withSlash) {
    miniAppFail('ROUTE_PATH_INVALID', `${label} must be canonical`);
  }
  return withSlash;
}

function assertRouteIsHostRelative(route: string, label: string): void {
  const hasOrigin = route.includes('://') || route.startsWith('//');
  const hasTransportSyntax = route.includes('\\') || route.includes('?') || route.includes('#');
  if (hasOrigin || hasTransportSyntax) {
    miniAppFail('ROUTE_PATH_INVALID', `${label} must not contain an origin, query, or fragment`);
  }
}

function hasUnknownField(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Object.keys(value).some((key) => !fields.has(key));
}

function miniAppFail(code: string, detail: string): never {
  readerFail(`MINIAPP_${code}`, detail);
}

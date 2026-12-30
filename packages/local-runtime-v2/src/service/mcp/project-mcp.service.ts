import { isLoopbackHost, type McpPrivateNetworkPolicy } from '@mavis/mcp';
import type { GlobalEventInput } from '@mavis/shared/global-events';
import type { McpConnectionPool } from '@mavis/mcp/runtime/connection-pool';
import type { McpConnectionTokenOverrides, McpRuntimeLogger } from '@mavis/mcp/runtime/types';
import type {
  LocalMcpRuntimeContext,
  LocalMcpServerConfig,
  ProjectMcpApprovalInput,
  ProjectMcpPreview,
  ProjectMcpRevokeResult,
  ProjectMcpServerPreview,
  ProjectMcpServerStatus,
} from './contracts.js';
import { ProjectMcpApprovalError } from './errors.js';
import { ProjectMcpApprovalRepository } from './project-mcp-approval.repository.js';
import {
  expandProjectMcpServerTemplate,
  isReservedProjectMcpName,
  projectMcpDigest,
  readProjectMcpConfig,
  resolveProjectWorkspaceRoot,
  type ProjectMcpDocument,
  type ProjectMcpEntry,
} from './project-config.js';
import { configToTransportConfig, normalizeServerName } from './runtime/config.js';

interface ProjectEntryResolution {
  readonly approved: boolean;
  readonly config: LocalMcpServerConfig;
  readonly target: string;
  readonly expansionError?: string;
}

interface ProjectSnapshot {
  document: ProjectMcpDocument;
  effectiveSignature: string;
  sessionId: string;
  /** Caller-visible workspace spelling; `document.root` is its realpath. */
  workspaceRoot: string;
  entries: Map<string, ProjectEntryResolution>;
  servers: Record<string, LocalMcpServerConfig>;
  statuses: Map<string, { status: 'available' | 'error'; error?: string }>;
  active: boolean;
}

/** Where a project server comes from; OAuth namespaces it by the workspace realpath. */
export interface ProjectMcpAuthSource {
  serverName: string;
  sessionId: string;
  workspaceRoot: string;
  realRoot: string;
  configPath: string;
  canAuthorize?: () => Promise<boolean>;
}

interface ProjectConfigBinding {
  readonly snapshot: ProjectSnapshot;
  readonly name: string;
  readonly approved: boolean;
  readonly entryDigest?: string;
  readonly connectionKey?: string;
  readonly controller?: AbortController;
  active: boolean;
}

export interface ProjectMcpRuntimeOptions {
  readonly nowMs?: () => number;
  readonly logger?: McpRuntimeLogger;
  readonly publishGlobalEvent?: (event: GlobalEventInput<'mcp.project_updated'>) => void;
  readonly onApprovalInvalidated?: (target: {
    realRoot: string;
    serverName: string;
  }) => Promise<unknown> | unknown;
}

/** Caller serializes resolve/clear/approve/revoke with the MCP owner's mutation queue. */
export class ProjectMcpRuntime {
  private readonly approvals: ProjectMcpApprovalRepository;
  private readonly snapshots = new Map<string, ProjectSnapshot>();
  private readonly bindings = new WeakMap<LocalMcpServerConfig, ProjectConfigBinding>();
  private readonly lastRealRoots = new Map<string, string>();
  private readonly logger: McpRuntimeLogger | undefined;
  private readonly publishGlobalEvent: ProjectMcpRuntimeOptions['publishGlobalEvent'];
  private readonly onApprovalInvalidated: ProjectMcpRuntimeOptions['onApprovalInvalidated'];

  constructor(
    dataDir: () => string,
    private readonly pool?: McpConnectionPool,
    options?: ProjectMcpRuntimeOptions,
  ) {
    this.approvals = new ProjectMcpApprovalRepository(dataDir, options?.nowMs, options?.logger);
    this.logger = options?.logger;
    this.publishGlobalEvent = options?.publishGlobalEvent;
    this.onApprovalInvalidated = options?.onApprovalInvalidated;
  }

  async resolve(context?: LocalMcpRuntimeContext): Promise<Record<string, LocalMcpServerConfig>> {
    if (!context?.workspaceRoot || !context.sessionId) return {};
    const document = await readProjectMcpConfig(context.workspaceRoot);
    const approvedByServer =
      document.entries.length > 0 ? await this.approvals.readProject(document.root) : {};
    const resolvedEntries = resolveDocumentEntries(document, approvedByServer);
    const effectiveSignature = computeEffectiveSignature(document, resolvedEntries);

    const current = this.snapshots.get(context.sessionId);
    if (
      current?.document.root === document.root &&
      current.effectiveSignature === effectiveSignature
    ) {
      return current.servers;
    }
    if (current && current.document.root === document.root) {
      await this.reconcileSnapshot({
        snapshot: current,
        document,
        effectiveSignature,
        resolvedEntries,
      });
      return current.servers;
    }
    await this.clearSnapshot(context.sessionId);
    const snapshot = this.createSnapshot({
      sessionId: context.sessionId,
      workspaceRoot: context.workspaceRoot,
      document,
      effectiveSignature,
      resolvedEntries,
    });
    this.snapshots.set(context.sessionId, snapshot);
    return snapshot.servers;
  }

  private createSnapshot(input: {
    sessionId: string;
    workspaceRoot: string;
    document: ProjectMcpDocument;
    effectiveSignature: string;
    resolvedEntries: ReadonlyMap<string, ProjectEntryResolution>;
  }): ProjectSnapshot {
    const { sessionId, workspaceRoot, document, effectiveSignature, resolvedEntries } = input;
    const snapshot: ProjectSnapshot = {
      document,
      effectiveSignature,
      sessionId,
      workspaceRoot,
      entries: new Map(),
      servers: Object.create(null),
      statuses: new Map(),
      active: true,
    };
    for (const entry of document.entries) {
      if (isReservedProjectMcpName(entry.name)) continue;
      const resolved = resolvedEntries.get(entry.name);
      if (resolved) this.bindSnapshotEntry(snapshot, entry, resolved);
    }
    return snapshot;
  }

  private bindSnapshotEntry(
    snapshot: ProjectSnapshot,
    entry: ProjectMcpEntry,
    resolved: ProjectEntryResolution,
  ): void {
    snapshot.entries.set(entry.name, resolved);
    snapshot.servers[entry.name] = resolved.config;
    let connectionKey: string | undefined;
    let controller: AbortController | undefined;
    if (resolved.approved && resolved.config.enabled) {
      const entrySignature = projectEntrySignature(entry, resolved);
      connectionKey = `project:${projectMcpDigest(
        JSON.stringify([snapshot.sessionId, snapshot.document.root, entrySignature, entry.name]),
      )}`;
      controller = new AbortController();
    }
    this.bindings.set(resolved.config, {
      snapshot,
      name: entry.name,
      approved: resolved.approved,
      ...(entry.entryDigest ? { entryDigest: entry.entryDigest } : {}),
      ...(connectionKey ? { connectionKey } : {}),
      ...(controller ? { controller } : {}),
      active: true,
    });
  }

  /** Updates only entries whose signature changed, keeping sibling calls and connections alive. */
  private async reconcileSnapshot(input: {
    snapshot: ProjectSnapshot;
    document: ProjectMcpDocument;
    effectiveSignature: string;
    resolvedEntries: ReadonlyMap<string, ProjectEntryResolution>;
  }): Promise<void> {
    const { snapshot, document, effectiveSignature, resolvedEntries } = input;
    const disconnects = [
      ...this.evictRemovedSnapshotEntries(snapshot, document),
      ...this.reconcileDocumentEntries(snapshot, document, resolvedEntries),
    ];
    snapshot.document = document;
    snapshot.effectiveSignature = effectiveSignature;
    if (disconnects.length > 0) await Promise.allSettled(disconnects);
  }

  private evictRemovedSnapshotEntries(
    snapshot: ProjectSnapshot,
    document: ProjectMcpDocument,
  ): Promise<unknown>[] {
    const nextNames = new Set(
      document.entries
        .filter((entry) => !isReservedProjectMcpName(entry.name))
        .map((entry) => entry.name),
    );
    const disconnects: Promise<unknown>[] = [];
    for (const oldName of [...snapshot.entries.keys()]) {
      if (!nextNames.has(oldName)) {
        const wasApproved = snapshot.entries.get(oldName)?.approved === true;
        disconnects.push(...this.evictSnapshotEntry(snapshot, oldName));
        if (wasApproved) {
          disconnects.push(...this.invalidateEntryOAuth(snapshot.document.root, oldName));
        }
      }
    }
    return disconnects;
  }

  private reconcileDocumentEntries(
    snapshot: ProjectSnapshot,
    document: ProjectMcpDocument,
    resolvedEntries: ReadonlyMap<string, ProjectEntryResolution>,
  ): Promise<unknown>[] {
    const previousEntries = new Map(
      snapshot.document.entries.map((entry) => [entry.name, entry] as const),
    );
    const disconnects: Promise<unknown>[] = [];
    for (const entry of document.entries) {
      if (isReservedProjectMcpName(entry.name)) continue;
      const nextResolved = resolvedEntries.get(entry.name);
      if (!nextResolved) continue;
      const prevEntry = previousEntries.get(entry.name);
      const prevResolved = snapshot.entries.get(entry.name);
      if (isSameEntryState(prevEntry, prevResolved, entry, nextResolved)) continue;
      const oauthInvalidated =
        prevResolved?.approved === true &&
        (!nextResolved.approved ||
          !nextResolved.config.enabled ||
          prevEntry?.entryDigest !== entry.entryDigest);
      disconnects.push(...this.evictSnapshotEntry(snapshot, entry.name));
      if (oauthInvalidated) {
        disconnects.push(...this.invalidateEntryOAuth(snapshot.document.root, entry.name));
      }
      this.bindSnapshotEntry(snapshot, entry, nextResolved);
    }
    return disconnects;
  }

  private invalidateEntryOAuth(realRoot: string, serverName: string): Promise<unknown>[] {
    if (!this.onApprovalInvalidated) return [];
    return [Promise.resolve(this.onApprovalInvalidated({ realRoot, serverName }))];
  }

  private evictSnapshotEntry(snapshot: ProjectSnapshot, serverName: string): Promise<unknown>[] {
    const previousConfig = snapshot.servers[serverName];
    const previousBinding = previousConfig ? this.bindings.get(previousConfig) : undefined;
    if (previousBinding) {
      previousBinding.active = false;
      previousBinding.controller?.abort();
    }
    snapshot.statuses.delete(serverName);
    snapshot.entries.delete(serverName);
    delete snapshot.servers[serverName];
    const connectionKey = previousBinding?.connectionKey;
    return connectionKey && this.pool ? [this.pool.disconnect(serverName, { connectionKey })] : [];
  }

  async inspect(context: LocalMcpRuntimeContext): Promise<ProjectMcpPreview> {
    if (!context.workspaceRoot) {
      throw new Error('Project MCP inspection requires a workspace.');
    }
    if (context.sessionId) {
      await this.resolve(context);
      const snapshot = this.snapshots.get(context.sessionId);
      if (!snapshot) throw new Error('Project MCP inspection requires a session and workspace.');
      return buildPreviewFromDocument(snapshot.document, snapshot.entries, snapshot.statuses);
    }
    const document = await readProjectMcpConfig(context.workspaceRoot);
    const approvedByServer =
      document.entries.length > 0 ? await this.approvals.readProject(document.root) : {};
    const resolvedEntries = resolveDocumentEntries(document, approvedByServer);
    return buildPreviewFromDocument(document, resolvedEntries);
  }

  async approve(input: ProjectMcpApprovalInput): Promise<ProjectMcpServerPreview> {
    const document = await readProjectMcpConfig(input.workspaceRoot);
    this.lastRealRoots.set(input.workspaceRoot, document.root);
    if (document.digest === 'missing') {
      throw new ProjectMcpApprovalError(
        404,
        `No project .mcp.json found in ${document.root}.`,
        'MCP_PROJECT_CONFIG_NOT_FOUND',
      );
    }
    if (document.error) {
      throw new ProjectMcpApprovalError(400, document.error, 'MCP_PROJECT_CONFIG_INVALID');
    }
    const entry = requireApprovableEntry(document, input);
    await this.approvals.approve(document.root, entry.name, entry.entryDigest!);
    await this.refreshRootSnapshots(document.root);
    const preview = await this.inspect({
      workspaceRoot: input.workspaceRoot,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    const updated = preview.servers.find((server) => server.name === entry.name);
    if (!updated) {
      throw new ProjectMcpApprovalError(
        404,
        `Project MCP server "${entry.name}" could not be loaded after approval.`,
        'MCP_PROJECT_SERVER_NOT_FOUND',
      );
    }
    return updated;
  }

  async revoke(input: ProjectMcpApprovalInput): Promise<ProjectMcpRevokeResult> {
    const realRoot = await resolveProjectWorkspaceRoot(input.workspaceRoot);
    this.lastRealRoots.set(input.workspaceRoot, realRoot);
    const targetName = normalizeServerName(input.serverName);
    const revoked = await this.approvals.revoke(realRoot, targetName);
    if (revoked) {
      await Promise.allSettled([
        this.refreshRootSnapshots(realRoot),
        ...this.invalidateEntryOAuth(realRoot, targetName),
      ]);
    }
    const preview = await this.inspect({
      workspaceRoot: input.workspaceRoot,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    const server = preview.servers.find((candidate) => candidate.name === targetName);
    return { revoked, ...(server ? { server } : {}) };
  }

  publishUpdated(
    input: ProjectMcpApprovalInput,
    serverName: string,
    action: 'approved' | 'revoked',
  ): void {
    const realRoot = this.lastRealRoots.get(input.workspaceRoot);
    try {
      this.publishGlobalEvent?.({
        type: 'mcp.project_updated',
        payload: {
          workspaceRoot: input.workspaceRoot,
          ...(realRoot ? { realRoot } : {}),
          serverName,
          action,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        },
      });
    } catch {
      this.logger?.warn('mcp.project.publish_failed');
    }
  }

  async isEntryApproved(
    realRoot: string,
    serverName: string,
    expectedEntryDigest: string,
  ): Promise<boolean> {
    const [document, approvedByServer] = await Promise.all([
      readProjectMcpConfig(realRoot),
      this.approvals.readProject(realRoot),
    ]);
    if (document.error || document.root !== realRoot) return false;
    const entry = document.entries.find((candidate) => candidate.name === serverName);
    return Boolean(
      entry &&
      entry.template?.enabled !== false &&
      isApprovedProjectEntry(entry, approvedByServer, expectedEntryDigest),
    );
  }

  isPendingApproval(config: LocalMcpServerConfig | undefined): boolean {
    const binding = config ? this.bindings.get(config) : undefined;
    if (
      !binding ||
      !binding.active ||
      !binding.snapshot.active ||
      binding.snapshot.servers[binding.name] !== config
    ) {
      return false;
    }
    const entry = binding.snapshot.document.entries.find((item) => item.name === binding.name);
    if (!entry) return false;
    return (
      projectEntryStatus(entry, binding.snapshot.entries.get(binding.name)).status ===
      'pending_approval'
    );
  }

  overrides(config: LocalMcpServerConfig): McpConnectionTokenOverrides | undefined {
    const binding = this.bindings.get(config);
    if (!binding) return undefined;
    if (!isCurrentActiveBinding(binding, config)) {
      throw new Error('Project MCP configuration is not approved or no longer active.');
    }
    const { snapshot, name, connectionKey } = binding;
    const transport = configToTransportConfig(config);
    if (!transport) throw new Error('Invalid project MCP transport.');
    return {
      connectionKey,
      serverOverride: {
        name,
        enabled: true,
        transport:
          transport.type === 'stdio'
            ? { ...transport, cwd: snapshot.document.root, envPolicy: 'minimal' }
            : {
                ...transport,
                protectHeadersOnRedirect: true,
                privateNetworkPolicy: projectRemoteNetworkPolicy(transport.url),
              },
        workspaceRoot: snapshot.document.root,
        ...(config.timeout ? { timeout: config.timeout } : {}),
      },
    };
  }

  authSource(config: LocalMcpServerConfig): ProjectMcpAuthSource | undefined {
    const binding = this.bindings.get(config);
    if (!binding || !isCurrentActiveBinding(binding, config)) return undefined;
    const { snapshot, name, entryDigest } = binding;
    const realRoot = snapshot.document.root;
    return {
      serverName: name,
      sessionId: snapshot.sessionId,
      workspaceRoot: snapshot.workspaceRoot,
      realRoot,
      configPath: snapshot.document.path,
      canAuthorize: () =>
        entryDigest ? this.isEntryApproved(realRoot, name, entryDigest) : Promise.resolve(false),
    };
  }

  signal(config: LocalMcpServerConfig): AbortSignal | undefined {
    const binding = this.bindings.get(config);
    if (!binding) return undefined;
    if (!isCurrentActiveBinding(binding, config)) {
      return binding.controller?.signal.aborted ? binding.controller.signal : AbortSignal.abort();
    }
    return binding.controller!.signal;
  }

  record(config: LocalMcpServerConfig | undefined, error?: string): boolean {
    const binding = config ? this.bindings.get(config) : undefined;
    if (!binding || !config) return false;
    if (isCurrentActiveBinding(binding, config)) {
      binding.snapshot.statuses.set(
        binding.name,
        error ? { status: 'error', error } : { status: 'available' },
      );
    }
    return true;
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.clearSnapshot(sessionId);
  }

  private async refreshRootSnapshots(realRoot: string): Promise<void> {
    const matching = [...this.snapshots.values()].filter(
      (snapshot) => snapshot.document.root === realRoot,
    );
    await Promise.all(
      matching.map((snapshot) =>
        this.resolve({ sessionId: snapshot.sessionId, workspaceRoot: snapshot.workspaceRoot }),
      ),
    );
  }

  private async clearSnapshot(sessionId: string): Promise<void> {
    const current = this.snapshots.get(sessionId);
    if (!current) return;
    current.active = false;
    this.snapshots.delete(sessionId);
    const disconnects = [...current.entries.keys()].flatMap((name) =>
      this.evictSnapshotEntry(current, name),
    );
    if (disconnects.length > 0) await Promise.allSettled(disconnects);
  }
}

function requireApprovableEntry(
  document: ProjectMcpDocument,
  input: ProjectMcpApprovalInput,
): ProjectMcpEntry {
  const targetName = normalizeServerName(input.serverName);
  const entry = document.entries.find((candidate) => candidate.name === targetName);
  if (!entry) {
    throw new ProjectMcpApprovalError(
      404,
      `Project MCP server "${targetName}" was not found in ${document.path}.`,
      'MCP_PROJECT_SERVER_NOT_FOUND',
    );
  }
  if (entry.error || !entry.entryDigest || !entry.template) {
    throw new ProjectMcpApprovalError(
      400,
      `Cannot approve invalid project MCP server "${entry.name}": ${entry.error ?? 'Invalid configuration.'}`,
      'MCP_PROJECT_SERVER_INVALID',
    );
  }
  if (input.expectedEntryDigest && entry.entryDigest !== input.expectedEntryDigest) {
    throw new ProjectMcpApprovalError(
      409,
      `Project MCP server "${entry.name}" changed in ${document.path} while awaiting confirmation. Refresh and review the updated configuration before approving.`,
      'MCP_PROJECT_CONFIG_CHANGED',
    );
  }
  return entry;
}

function isCurrentActiveBinding(
  binding: ProjectConfigBinding,
  config: LocalMcpServerConfig,
): boolean {
  return Boolean(
    binding.active &&
    binding.snapshot.active &&
    binding.approved &&
    config.enabled !== false &&
    binding.snapshot.servers[binding.name] === config &&
    binding.connectionKey &&
    binding.controller &&
    !binding.controller.signal.aborted,
  );
}

function isSameEntryState(
  prevEntry: ProjectMcpEntry | undefined,
  prevResolved: ProjectEntryResolution | undefined,
  nextEntry: ProjectMcpEntry,
  nextResolved: ProjectEntryResolution,
): boolean {
  return Boolean(
    prevEntry &&
    prevResolved &&
    projectEntrySignature(prevEntry, prevResolved) ===
      projectEntrySignature(nextEntry, nextResolved),
  );
}

function isApprovedProjectEntry(
  entry: ProjectMcpEntry,
  approvedByServer: Readonly<Record<string, string>>,
  expectedEntryDigest?: string,
): boolean {
  if (
    isReservedProjectMcpName(entry.name) ||
    entry.error ||
    !entry.template ||
    !entry.entryDigest
  ) {
    return false;
  }
  if (expectedEntryDigest !== undefined && entry.entryDigest !== expectedEntryDigest) {
    return false;
  }
  return approvedByServer[entry.name] === entry.entryDigest;
}

function resolveDocumentEntries(
  document: ProjectMcpDocument,
  approvedByServer: Readonly<Record<string, string>>,
): Map<string, ProjectEntryResolution> {
  const out = new Map<string, ProjectEntryResolution>();
  for (const entry of document.entries) {
    out.set(entry.name, resolveSingleDocumentEntry(entry, approvedByServer));
  }
  return out;
}

function resolveSingleDocumentEntry(
  entry: ProjectMcpEntry,
  approvedByServer: Readonly<Record<string, string>>,
): ProjectEntryResolution {
  if (entry.error || !entry.template) {
    return {
      approved: false,
      config: { enabled: false, builtin: false, configured: true },
      target: entry.previewTarget,
    };
  }
  const approved = isApprovedProjectEntry(entry, approvedByServer);
  if (entry.template.enabled === false || !approved) {
    // Never read or expand process.env while the project server is disabled or unapproved.
    return {
      approved,
      config: unexpandedDisabledConfig(entry),
      target: entry.previewTarget,
    };
  }
  return expandApprovedEntry(entry, entry.template);
}

function expandApprovedEntry(
  entry: ProjectMcpEntry,
  template: NonNullable<ProjectMcpEntry['template']>,
): ProjectEntryResolution {
  try {
    const expanded = expandProjectMcpServerTemplate(template);
    return {
      approved: true,
      config: expanded,
      target: (expanded.command ?? remoteTarget(expanded.url)) || entry.previewTarget,
    };
  } catch (error) {
    return {
      approved: true,
      config: unexpandedDisabledConfig(entry),
      target: entry.previewTarget,
      expansionError: error instanceof Error ? error.message : 'Invalid MCP server.',
    };
  }
}

function unexpandedDisabledConfig(entry: ProjectMcpEntry): LocalMcpServerConfig {
  const type = entry.template?.type;
  return {
    ...(type ? { type } : {}),
    ...(entry.template?.type === 'stdio' ? { command: entry.template.command } : {}),
    enabled: false,
    builtin: false,
    configured: true,
  };
}

function projectEntrySignature(
  entry: ProjectMcpEntry,
  resolved: ProjectEntryResolution | undefined,
): string {
  return projectMcpDigest(
    JSON.stringify([
      entry.name,
      entry.entryDigest ?? null,
      entry.error ?? null,
      resolved?.approved ?? false,
      resolved?.expansionError ?? null,
      resolved?.approved ? resolved.config : null,
    ]),
  );
}

function computeEffectiveSignature(
  document: ProjectMcpDocument,
  resolvedEntries: ReadonlyMap<string, ProjectEntryResolution>,
): string {
  const summary = document.entries.map((entry) =>
    projectEntrySignature(entry, resolvedEntries.get(entry.name)),
  );
  return projectMcpDigest(JSON.stringify([document.root, document.digest, summary]));
}

function buildPreviewFromDocument(
  document: ProjectMcpDocument,
  resolvedEntries: ReadonlyMap<string, ProjectEntryResolution>,
  runtimeStatuses?: ReadonlyMap<string, { status: 'available' | 'error'; error?: string }>,
): ProjectMcpPreview {
  return {
    root: document.root,
    path: document.path,
    digest: document.digest,
    ...(document.error ? { error: document.error } : {}),
    servers: document.entries.map((entry) => {
      const resolved = resolvedEntries.get(entry.name);
      const status = projectEntryStatus(entry, resolved, runtimeStatuses?.get(entry.name));
      return {
        name: entry.name,
        transport: entry.template?.type ?? 'none',
        target: resolved?.target ?? entry.previewTarget,
        status: status.status,
        approved: resolved?.approved ?? false,
        ...(entry.entryDigest ? { entryDigest: entry.entryDigest } : {}),
        referencedEnvVars: [...entry.referencedEnvVars],
        ...(status.error ? { error: status.error } : {}),
      };
    }),
  };
}

function projectEntryStatus(
  entry: ProjectMcpEntry,
  resolved: ProjectEntryResolution | undefined,
  runtimeStatus?: { status: 'available' | 'error'; error?: string },
): { status: ProjectMcpServerStatus; error?: string } {
  if (entry.error) return { status: 'error', error: entry.error };
  if (entry.template?.enabled === false) return { status: 'disabled' };
  if (!resolved?.approved) return { status: 'pending_approval' };
  if (resolved.expansionError) return { status: 'error', error: resolved.expansionError };
  return runtimeStatus ?? { status: 'configured' };
}

function projectRemoteNetworkPolicy(rawUrl: string): McpPrivateNetworkPolicy {
  try {
    const parsed = new URL(rawUrl);
    if (isLoopbackHost(parsed.hostname)) {
      return { mode: 'deny', allowedLoopbackOrigin: parsed.origin };
    }
  } catch {
    /* Let transport URL validation reject malformed URLs. */
  }
  return { mode: 'deny' };
}

function remoteTarget(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

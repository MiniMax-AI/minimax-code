import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import type { McpRuntimeLogger } from '@mavis/mcp/runtime/types';
import { replaceFileAtomically } from '../../infra/file/jsonl.js';

const STATE_VERSION = 1;
const DEFAULT_MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_PROJECTS = 500;
const MAX_SERVERS_PER_PROJECT = 256;

interface ProjectApprovalMap {
  /** Chronological insertion order (oldest -> newest), immune to JS integer-index key sorting. */
  servers: Map<string, string>;
  updatedAtMs: number;
}

interface InMemoryState {
  /** Map keyed by canonical workspace root. */
  projects: Map<string, ProjectApprovalMap>;
}

interface PersistedProject {
  servers: Record<string, string>;
  serverOrder?: string[];
  updatedAtMs: number;
}

interface PersistedState {
  version: typeof STATE_VERSION;
  projects: Record<string, PersistedProject>;
}

/**
 * Local, per-dataDir trust store mapping `(realWorkspaceRoot, serverName) -> approvedEntryDigest`.
 * Never writes inside the project repository; corrupt or unreadable files fail closed (empty).
 */
export class ProjectMcpApprovalRepository {
  private cache: { readonly fingerprint: string; readonly state: InMemoryState } | undefined;

  constructor(
    private readonly dataDir: () => string,
    private readonly nowMs: () => number = Date.now,
    private readonly logger?: McpRuntimeLogger,
    private readonly maxStateBytes: number = DEFAULT_MAX_STATE_BYTES,
  ) {}

  private resolvePaths(): { directoryPath: string; filePath: string } {
    const directoryPath = path.join(path.resolve(this.dataDir()), 'mcp');
    return {
      directoryPath,
      filePath: path.join(directoryPath, 'project-approvals.json'),
    };
  }

  async readProject(realWorkspaceRoot: string): Promise<Readonly<Record<string, string>>> {
    const project = (await this.readState()).projects.get(realWorkspaceRoot);
    if (!project) return {};
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [name, digest] of project.servers) {
      out[name] = digest;
    }
    return out;
  }

  async approve(realWorkspaceRoot: string, serverName: string, entryDigest: string): Promise<void> {
    await this.withLock(async (assertHeld) => {
      this.cache = undefined;
      const state = cloneState(await this.readState());
      const servers = new Map(state.projects.get(realWorkspaceRoot)?.servers ?? []);
      servers.delete(serverName);
      servers.set(serverName, entryDigest);
      while (servers.size > MAX_SERVERS_PER_PROJECT) {
        const oldestName = servers.keys().next().value;
        if (oldestName === undefined) break;
        servers.delete(oldestName);
      }
      state.projects.set(realWorkspaceRoot, {
        servers,
        updatedAtMs: this.nowMs(),
      });
      pruneProjects(state);
      const serialized = serializeWithinByteBudget(
        state,
        realWorkspaceRoot,
        serverName,
        this.maxStateBytes,
      );
      const { filePath } = this.resolvePaths();
      assertHeld();
      await replaceFileAtomically(filePath, serialized);
      this.cache = undefined;
    });
  }

  async revoke(realWorkspaceRoot: string, serverName: string): Promise<boolean> {
    return this.withLock(async (assertHeld) => {
      this.cache = undefined;
      const state = cloneState(await this.readState());
      const previous = state.projects.get(realWorkspaceRoot);
      if (!previous || !previous.servers.has(serverName)) return false;
      const servers = new Map(previous.servers);
      servers.delete(serverName);
      if (servers.size === 0) {
        state.projects.delete(realWorkspaceRoot);
      } else {
        state.projects.set(realWorkspaceRoot, {
          servers,
          updatedAtMs: this.nowMs(),
        });
      }
      const serialized = serializeState(state);
      if (Buffer.byteLength(serialized, 'utf8') > this.maxStateBytes) {
        throw new Error('Project MCP approval state exceeds size limit.');
      }
      const { filePath } = this.resolvePaths();
      assertHeld();
      await replaceFileAtomically(filePath, serialized);
      this.cache = undefined;
      return true;
    });
  }

  private async readState(): Promise<InMemoryState> {
    const { filePath } = this.resolvePaths();
    let fingerprint: string;
    try {
      const info = await stat(filePath);
      fingerprint = `${filePath}:${info.ino}:${info.size}:${info.mtimeMs}`;
      if (info.size > this.maxStateBytes) return this.corrupt('size');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      return this.corrupt('stat');
    }
    if (this.cache?.fingerprint === fingerprint) return this.cache.state;
    try {
      const state = parseState(JSON.parse(await readFile(filePath, 'utf8')));
      if (!state) return this.corrupt('schema');
      this.cache = { fingerprint, state };
      return state;
    } catch {
      return this.corrupt('parse');
    }
  }

  private corrupt(reason: string): InMemoryState {
    this.logger?.warn('mcp.project.approvals_unreadable', { reason });
    return emptyState();
  }

  private async ensureDirectory(directoryPath: string): Promise<void> {
    await mkdir(directoryPath, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(directoryPath, 0o700);
  }

  private async withLock<T>(operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
    const { directoryPath } = this.resolvePaths();
    await this.ensureDirectory(directoryPath);
    let compromised: Error | undefined;
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(directoryPath, {
        realpath: false,
        stale: 10_000,
        retries: { retries: 100, factor: 1, minTimeout: 50, maxTimeout: 50 },
        // Override proper-lockfile's default timer throw so a lost lock fails the call cleanly.
        onCompromised: (error) => {
          compromised = error;
          this.logger?.warn('mcp.project.approvals_lock_compromised', {
            code: (error as NodeJS.ErrnoException | undefined)?.code,
          });
        },
      });
      return await operation(() => {
        if (compromised) {
          throw new Error('Project MCP approval lock was lost.', { cause: compromised });
        }
      });
    } finally {
      try {
        await release?.();
      } catch {
        /* Preserve the operation outcome if lock cleanup fails. */
      }
    }
  }
}

function emptyState(): InMemoryState {
  return { projects: new Map() };
}

function cloneState(state: InMemoryState): InMemoryState {
  const projects = new Map<string, ProjectApprovalMap>();
  for (const [root, project] of state.projects) {
    projects.set(root, {
      servers: new Map(project.servers),
      updatedAtMs: project.updatedAtMs,
    });
  }
  return { projects };
}

function parseState(value: unknown): InMemoryState | undefined {
  if (!isRecord(value) || value.version !== STATE_VERSION || !isRecord(value.projects)) {
    return undefined;
  }
  const projects = new Map<string, ProjectApprovalMap>();
  for (const [key, raw] of Object.entries(value.projects)) {
    const project = parseProject(raw);
    if (project) projects.set(key, project);
  }
  return { projects };
}

function parseProject(value: unknown): ProjectApprovalMap | undefined {
  if (!isRecord(value) || !isRecord(value.servers)) return undefined;
  return {
    servers: collectOrderedServers(value.servers, value.serverOrder),
    updatedAtMs: typeof value.updatedAtMs === 'number' ? value.updatedAtMs : 0,
  };
}

function collectOrderedServers(
  rawServers: Record<string, unknown>,
  rawOrder: unknown,
): Map<string, string> {
  const servers = new Map<string, string>();
  const order = Array.isArray(rawOrder) ? rawOrder : [];
  for (const candidate of order) {
    if (typeof candidate === 'string' && Object.hasOwn(rawServers, candidate)) {
      const digest = rawServers[candidate];
      if (isValidDigest(digest)) servers.set(candidate, digest);
    }
  }
  for (const [serverName, digest] of Object.entries(rawServers)) {
    if (!servers.has(serverName) && isValidDigest(digest)) {
      servers.set(serverName, digest);
    }
  }
  return servers;
}

function isValidDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function pruneProjects(state: InMemoryState): void {
  if (state.projects.size <= MAX_PROJECTS) return;
  const sorted = [...state.projects.entries()].sort(
    ([, left], [, right]) => left.updatedAtMs - right.updatedAtMs,
  );
  for (const [key] of sorted.slice(0, state.projects.size - MAX_PROJECTS)) {
    state.projects.delete(key);
  }
}

function serializeState(state: InMemoryState): string {
  const projects: Record<string, PersistedProject> = Object.create(null) as Record<
    string,
    PersistedProject
  >;
  for (const [root, project] of state.projects) {
    const servers: Record<string, string> = Object.create(null) as Record<string, string>;
    const serverOrder: string[] = [];
    for (const [name, digest] of project.servers) {
      servers[name] = digest;
      serverOrder.push(name);
    }
    projects[root] = {
      servers,
      ...(serverOrder.some(isIntegerIndexKey) ? { serverOrder } : {}),
      updatedAtMs: project.updatedAtMs,
    };
  }
  const persisted: PersistedState = { version: STATE_VERSION, projects };
  return `${JSON.stringify(persisted, null, 2)}\n`;
}

function isIntegerIndexKey(key: string): boolean {
  if (!/^(?:0|[1-9]\d*)$/u.test(key)) return false;
  const parsed = Number(key);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed < 0xffffffff;
}

function serializeWithinByteBudget(
  state: InMemoryState,
  activeProjectKey: string,
  activeServerName: string,
  maxBytes: number,
): string {
  let serialized = serializeState(state);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized;

  const otherProjectKeys = [...state.projects.entries()]
    .filter(([key]) => key !== activeProjectKey)
    .sort(([, left], [, right]) => left.updatedAtMs - right.updatedAtMs)
    .map(([key]) => key);
  for (const key of otherProjectKeys) {
    state.projects.delete(key);
    serialized = serializeState(state);
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized;
  }

  const activeServers = state.projects.get(activeProjectKey)?.servers;
  if (activeServers) {
    for (const name of [...activeServers.keys()]) {
      if (name === activeServerName) continue;
      activeServers.delete(name);
      serialized = serializeState(state);
      if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized;
    }
  }

  throw new Error('Project MCP approval entry exceeds the maximum persisted state size.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

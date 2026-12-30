import type { LocalMcpService } from '../runtime/local-mcp.service.js';
import type {
  ListLocalMcpServersInput,
  ListLocalMcpServersResult,
  LocalMcpServerSummary,
} from '@mavis/protocol/local';

import type {
  LocalMcpPublicServerCapability,
  LocalMcpPublicServerStatus,
  LocalMcpRuntimeContext,
  LocalMcpSessionServer,
  ProjectMcpApprovalInput,
  ProjectMcpPreview,
  ProjectMcpRevokeResult,
  ProjectMcpServerPreview,
} from '../contracts.js';

type LocalMcpInspectionOwner = Pick<
  LocalMcpService,
  | 'listBuiltinPublicServerCapabilities'
  | 'listPublicServerStatuses'
  | 'configureSessionServers'
  | 'clearSessionServers'
  | 'inspectProjectMcp'
  | 'getSessionMcpServers'
> &
  Partial<Pick<LocalMcpService, 'approveProjectMcpServer' | 'revokeProjectMcpServer'>>;

export interface ListMcpCapabilitiesReq {
  context?: LocalMcpRuntimeContext;
  keyword?: string;
}

export interface ListMcpCapabilitiesResp {
  servers: LocalMcpPublicServerCapability[];
}

export class LocalMcpPublicFacade {
  constructor(private readonly owner: LocalMcpInspectionOwner) {}

  async listLocalMcpServers(req: ListLocalMcpServersInput): Promise<ListLocalMcpServersResult> {
    const keyword = req.keyword?.trim().toLocaleLowerCase();
    const servers = await this.owner.listPublicServerStatuses();
    return {
      servers: servers
        .filter((server) => !keyword || server.name.toLocaleLowerCase().includes(keyword))
        .map(toPublicSummary),
    };
  }

  async listMcpCapabilities(req: ListMcpCapabilitiesReq): Promise<ListMcpCapabilitiesResp> {
    const keyword = req.keyword?.trim().toLocaleLowerCase();
    const [builtin, configuredStatuses] = await Promise.all([
      this.owner.listBuiltinPublicServerCapabilities(),
      this.owner.listPublicServerStatuses(),
    ]);
    const project = req.context ? await this.owner.inspectProjectMcp(req.context) : undefined;
    const session = req.context?.sessionId
      ? this.owner.getSessionMcpServers(req.context.sessionId)
      : undefined;
    const projected: LocalMcpPublicServerCapability[] = (project?.servers ?? []).map((server) => ({
      name: server.name,
      sourceKind: 'configured',
      sourceScope: 'project',
      managed: false,
      transport:
        server.transport === 'streamable-http' ? 'http' : publicTransport(server.transport),
      enabled:
        server.status !== 'disabled' &&
        server.status !== 'error' &&
        server.status !== 'pending_approval',
      status: server.status,
      available: server.status === 'available',
      tools: [],
      description: project?.path,
      ...(server.target ? { target: server.target } : {}),
      ...(server.entryDigest ? { entryDigest: server.entryDigest } : {}),
      ...(server.referencedEnvVars?.length
        ? { referencedEnvVars: [...server.referencedEnvVars] }
        : {}),
      ...(server.error ? { error: server.error } : {}),
    }));
    const client: LocalMcpPublicServerCapability[] = Object.entries(session ?? {}).map(
      ([name, config]) => ({
        name,
        sourceKind: 'configured',
        sourceScope: 'session',
        managed: false,
        transport: publicTransport(config.type),
        enabled: true,
        status: 'configured',
        available: false,
        tools: [],
      }),
    );
    const overrides = new Set([...projected, ...client].map((server) => server.name));
    const sessionNames = new Set(client.map((server) => server.name));
    const configured = [
      ...configuredStatuses
        .filter((server) => !overrides.has(server.name))
        .map(toConfiguredCapability),
      ...projected.filter((server) => !sessionNames.has(server.name)),
      ...client,
    ];
    return {
      servers: [...builtin, ...configured].flatMap((server) => filterCapability(server, keyword)),
    };
  }

  inspectProjectMcp(context: LocalMcpRuntimeContext): Promise<ProjectMcpPreview> {
    return this.owner.inspectProjectMcp(context);
  }

  inspectProjectMcpWorkspace(workspaceRoot: string): Promise<ProjectMcpPreview> {
    return this.owner.inspectProjectMcp({ workspaceRoot });
  }

  approveProjectMcpServer(input: ProjectMcpApprovalInput): Promise<ProjectMcpServerPreview> {
    if (!this.owner.approveProjectMcpServer) {
      throw new Error('Project MCP approval is unavailable in this runtime.');
    }
    return this.owner.approveProjectMcpServer(input);
  }

  revokeProjectMcpServer(input: ProjectMcpApprovalInput): Promise<ProjectMcpRevokeResult> {
    if (!this.owner.revokeProjectMcpServer) {
      throw new Error('Project MCP approval revocation is unavailable in this runtime.');
    }
    return this.owner.revokeProjectMcpServer(input);
  }

  configureSessionServers(input: {
    sessionId: string;
    servers: readonly LocalMcpSessionServer[];
  }): Promise<void> {
    return this.owner.configureSessionServers(input.sessionId, input.servers);
  }

  clearSessionServers(sessionId: string): Promise<void> {
    return this.owner.clearSessionServers(sessionId);
  }
}

function toConfiguredCapability(
  server: LocalMcpPublicServerStatus,
): LocalMcpPublicServerCapability {
  return {
    ...server,
    sourceKind: 'configured',
    managed: false,
    tools: [],
  };
}

function filterCapability(
  server: LocalMcpPublicServerCapability,
  keyword: string | undefined,
): LocalMcpPublicServerCapability[] {
  if (!keyword || server.name.toLocaleLowerCase().includes(keyword)) return [server];
  const tools = server.tools.filter(
    (tool) =>
      tool.name.toLocaleLowerCase().includes(keyword) ||
      tool.description?.toLocaleLowerCase().includes(keyword),
  );
  return tools.length > 0 ? [{ ...server, tools }] : [];
}

function toPublicSummary(server: LocalMcpPublicServerStatus): LocalMcpServerSummary {
  return {
    name: server.name,
    enabled: server.enabled,
    transport: server.transport,
    ...(server.description ? { description: server.description } : {}),
    configJson: JSON.stringify({
      status: server.status,
      available: server.available,
      ...(server.error ? { error: server.error } : {}),
    }),
  };
}

function publicTransport(type?: string): LocalMcpPublicServerStatus['transport'] {
  if (type === 'streamable-http') return 'http';
  return type === 'stdio' || type === 'http' || type === 'sse' ? type : 'none';
}

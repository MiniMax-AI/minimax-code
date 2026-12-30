import type { RuntimeTool, ToolResult } from '@mavis/agent-core/tools';
import { configuredMcpNameKey, type McpNameRegistry } from '@mavis/mcp';
import type {
  LocalMcpCallOptions,
  LocalMcpCallResult,
  LocalMcpNativeToolInfo,
  LocalMcpRuntimeContext,
  LocalMcpServerConfig,
  LocalMcpToolInfo,
} from '../contracts.js';
import { withMcpProgrammatic } from '../tools/programmatic-result.js';
import { mapMcpContent } from '../tools/result-mapping.js';
import { isBuiltinMatrixConfig, BUILTIN_MATRIX_WEB_SEARCH_TOOL_NAME } from './builtin-matrix.js';
import { buildNativeToolName, inferTransport, readRecord } from './config.js';
import { toTypeSchema } from './settings-config.js';

export function buildRuntimeToolsFromNative(
  nativeTools: LocalMcpNativeToolInfo[],
  context: LocalMcpRuntimeContext | undefined,
  callTool: (
    server: string,
    toolName: string,
    args: Record<string, unknown>,
    options: LocalMcpCallOptions,
  ) => Promise<LocalMcpCallResult>,
): RuntimeTool[] {
  return nativeTools.map((tool) => {
    const def = {
      name: tool.nativeName,
      description:
        tool.description ?? `Call MCP tool ${tool.toolName} on local MCP server ${tool.server}.`,
      schema: toTypeSchema(tool.inputSchema),
    };
    return {
      def,
      impl: {
        execute: async (_ctx, input, signal): Promise<ToolResult> => {
          if (signal?.aborted) {
            throw new Error(`MCP tool aborted: ${tool.server}/${tool.toolName}`);
          }
          const result = await callTool(tool.server, tool.toolName, readRecord(input) ?? {}, {
            context,
            signal,
          });
          const mapped = mapMcpContent(result);
          return withMcpProgrammatic(result, {
            tool_name: def.name,
            text: mapped.text,
            content: mapped.content,
            ...(result.isError !== undefined ? { isError: result.isError } : {}),
            details: { mcp: result, server: tool.server, tool: tool.toolName },
            output: { mcp: result },
          });
        },
      },
      source: tool.source,
    };
  });
}

export function reserveConfiguredServerNames(
  registry: McpNameRegistry,
  servers: Readonly<Record<string, LocalMcpServerConfig>>,
  onError: (server: string, error: string) => void,
): ReadonlySet<string> {
  const invalid = new Set<string>();
  const assigned = registry.assignServers(
    Object.entries(servers)
      .filter(([server, config]) => !isBuiltinMatrixConfig(server, config))
      .map(([name]) => ({ key: configuredMcpNameKey(name), name })),
  );
  for (const server of Object.keys(servers)) {
    const error = assigned.errors.get(configuredMcpNameKey(server));
    if (error) {
      onError(server, error);
      invalid.add(server);
    }
  }
  return invalid;
}

export function projectNativeTools(input: {
  server: string;
  config: LocalMcpServerConfig;
  rawTools: LocalMcpToolInfo[];
  registry: McpNameRegistry;
  matrixWebSearchOnly: boolean;
  onError: (error: string) => void;
}): LocalMcpNativeToolInfo[] {
  const { server, config, rawTools, registry } = input;
  const matrix = isBuiltinMatrixConfig(server, config);
  // Live Matrix advertises every tool even when mcode-tools owns media generation.
  const tools =
    matrix && input.matrixWebSearchOnly
      ? rawTools.filter((tool) => tool.name === BUILTIN_MATRIX_WEB_SEARCH_TOOL_NAME)
      : rawTools;
  const names = matrix
    ? undefined
    : registry.assignTools(
        configuredMcpNameKey(server),
        tools.map((tool) => tool.name),
      );
  for (const error of names?.errors.values() ?? []) input.onError(error);
  return tools.flatMap((tool) => {
    const nativeName = matrix
      ? buildNativeToolName(server, tool.name, config)
      : names?.names.get(tool.name);
    return nativeName
      ? [
          {
            ...tool,
            server,
            toolName: tool.name,
            nativeName,
            transport: inferTransport(config),
            builtin: config.builtin === true,
            configured: config.configured !== false,
            source: nativeSource(matrix, config),
          },
        ]
      : [];
  });
}

function nativeSource(
  matrix: boolean,
  config: LocalMcpServerConfig,
): LocalMcpNativeToolInfo['source'] {
  if (matrix) return 'builtin-matrix';
  return config.builtin === true ? 'builtin' : 'configured';
}

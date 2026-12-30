import type { AgentToolMode } from '@mavis/protocol';
import type {
  ConnectorActionState,
  ConnectorConnectionView,
} from '@mavis/protocol/local';

import { PluginSystemCloudTransportError } from '../cloud-transport.js';
import { isRecord } from '../plugin/package/filesystem.js';

interface ConnectedConnectorTool {
  readonly provider: string;
  readonly providerDisplayName?: string;
  readonly providerLogoUrl?: string;
  readonly providerToolName: string;
  readonly runtimeToolName: string;
  readonly description?: string;
  readonly inputSchemaJson: string;
  readonly outputSchemaJson?: string;
  readonly agentToolMode?: AgentToolMode;
}

interface ConnectorProviderFailure {
  readonly provider: string;
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}

/** The catalog fields a Plugin App row shows: identity, branding, and user connection state. */
export interface ConnectorCatalogEntry {
  readonly provider: string;
  readonly displayName?: string;
  readonly logoUrl?: string;
  readonly status?: string;
  readonly connection?: ConnectorConnectionView;
  readonly actions?: ConnectorActionState;
}

export interface ConnectedConnectorToolsResult {
  readonly tools: readonly ConnectedConnectorTool[];
  readonly providerFailures: readonly ConnectorProviderFailure[];
  readonly partial: boolean;
}

export interface CallConnectorToolResult {
  readonly resultJson?: string;
  readonly isError?: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly latencyMs?: number;
  readonly providerUsageJson?: string;
}

/** Validates a CloudConnectorService tool-list DTO; snake_case and camelCase are both accepted. */
export function readConnectedToolsResponse(payload: unknown): ConnectedConnectorToolsResult {
  const record = requireRecord(payload, 'Connector tools response');
  return freeze({
    tools: freeze(readArray(record, 'tools', 'tools').map(readTool)),
    providerFailures: freeze(
      readArray(record, 'provider_failures', 'providerFailures').map(readProviderFailure),
    ),
    partial: requireBoolean(record, 'partial', 'partial'),
  });
}

/** Validates a CloudConnectorService tool-call DTO without inventing absent optional fields. */
export function readToolCallResponse(payload: unknown): CallConnectorToolResult {
  const record = requireRecord(payload, 'Connector tool call response');
  return freeze({
    ...optionalString(record, 'result_json', 'resultJson', 'resultJson'),
    ...optionalBoolean(record, 'is_error', 'isError', 'isError'),
    ...optionalString(record, 'error_code', 'errorCode', 'errorCode'),
    ...optionalString(record, 'error_message', 'errorMessage', 'errorMessage'),
    ...optionalNumber(record, 'latency_ms', 'latencyMs', 'latencyMs'),
    ...optionalString(record, 'provider_usage_json', 'providerUsageJson', 'providerUsageJson'),
  });
}

function readTool(value: unknown): ConnectedConnectorTool {
  const record = requireRecord(value, 'Connector tool');
  // agent_tool_mode 是 optional，也可能显式返回 null；这两种情况都交给后续逻辑按 inline 处理。
  return freeze({
    provider: requireString(record, 'provider', 'provider'),
    ...optionalString(
      record,
      'provider_display_name',
      'providerDisplayName',
      'providerDisplayName',
    ),
    ...optionalString(record, 'provider_logo_url', 'providerLogoUrl', 'providerLogoUrl'),
    providerToolName: requireString(record, 'provider_tool_name', 'providerToolName'),
    runtimeToolName: requireString(record, 'runtime_tool_name', 'runtimeToolName'),
    ...optionalString(record, 'description', 'description', 'description'),
    inputSchemaJson: requireString(record, 'input_schema_json', 'inputSchemaJson'),
    ...optionalString(record, 'output_schema_json', 'outputSchemaJson', 'outputSchemaJson'),
    ...optionalAgentToolMode(record),
  });
}

function optionalAgentToolMode(
  record: Record<string, unknown>,
): Partial<Pick<ConnectedConnectorTool, 'agentToolMode'>> {
  const value = field(record, 'agent_tool_mode', 'agentToolMode');
  // optional 枚举的 null 与缺省含义相同；未知数字继续交给 runtime 按 INLINE 兼容。
  if (value === undefined || value === null) return {};
  if (typeof value !== 'number' || !Number.isInteger(value)) invalid('agent_tool_mode');
  return { agentToolMode: value as AgentToolMode };
}

/** Validates a CloudConnectorService catalog DTO; only the App projection fields are kept. */
export function readConnectorListResponse(payload: unknown): readonly ConnectorCatalogEntry[] {
  const record = requireRecord(payload, 'Connector list response');
  const connectors = field(record, 'connectors', 'connectors');
  if (connectors === undefined || connectors === null) return freeze([]);
  if (!Array.isArray(connectors)) invalid('connectors');
  return freeze(connectors.map(readConnectorCatalogEntry));
}

function readConnectorCatalogEntry(value: unknown): ConnectorCatalogEntry {
  const record = requireRecord(value, 'Connector');
  const connection = field(record, 'connection', 'connection');
  const actions = field(record, 'actions', 'actions');
  return freeze({
    provider: requireString(record, 'provider', 'provider'),
    ...optionalString(record, 'display_name', 'displayName', 'displayName'),
    ...optionalString(record, 'logo_url', 'logoUrl', 'logoUrl'),
    ...optionalString(record, 'status', 'status', 'status'),
    // Desktop HTTP encoding reads only camelCase field names, so nested views are rebuilt here.
    ...(connection === undefined || connection === null
      ? {}
      : { connection: readConnectionView(requireRecord(connection, 'connection')) }),
    ...(actions === undefined || actions === null
      ? {}
      : { actions: readActionState(requireRecord(actions, 'actions')) }),
  });
}

function readConnectionView(record: Record<string, unknown>): ConnectorConnectionView {
  return freeze({
    ...optionalString(record, 'status', 'status', 'status'),
    ...optionalNumber(record, 'connected_at_ms', 'connectedAtMs', 'connectedAtMs'),
    ...optionalNumber(record, 'expires_at_ms', 'expiresAtMs', 'expiresAtMs'),
    ...optionalNumber(record, 'last_used_at_ms', 'lastUsedAtMs', 'lastUsedAtMs'),
    ...optionalString(record, 'status_reason', 'statusReason', 'statusReason'),
  });
}

function readActionState(record: Record<string, unknown>): ConnectorActionState {
  return freeze({
    ...optionalBoolean(record, 'can_connect', 'canConnect', 'canConnect'),
    ...optionalBoolean(record, 'can_disconnect', 'canDisconnect', 'canDisconnect'),
    ...optionalString(record, 'connect_button_text', 'connectButtonText', 'connectButtonText'),
    ...optionalString(record, 'disabled_reason', 'disabledReason', 'disabledReason'),
  });
}

function readProviderFailure(value: unknown): ConnectorProviderFailure {
  const record = requireRecord(value, 'Connector provider failure');
  return freeze({
    provider: requireString(record, 'provider', 'provider'),
    code: requireString(record, 'code', 'code'),
    message: requireString(record, 'message', 'message'),
    ...optionalBoolean(record, 'retryable', 'retryable', 'retryable'),
  });
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(label);
  return value;
}

function field(record: Record<string, unknown>, snake: string, camel: string): unknown {
  return record[snake] ?? record[camel];
}

function readArray(record: Record<string, unknown>, snake: string, camel: string): unknown[] {
  const value = field(record, snake, camel);
  if (!Array.isArray(value)) invalid(snake);
  return value;
}

function requireString(record: Record<string, unknown>, snake: string, camel: string): string {
  const value = field(record, snake, camel);
  if (typeof value !== 'string') invalid(snake);
  return value;
}

function requireBoolean(record: Record<string, unknown>, snake: string, camel: string): boolean {
  const value = field(record, snake, camel);
  if (typeof value !== 'boolean') invalid(snake);
  return value;
}

function optionalString(
  record: Record<string, unknown>,
  snake: string,
  camel: string,
  output: string,
): Record<string, string> {
  const value = field(record, snake, camel);
  // 可选字段的 null 与缺省含义相同，避免把服务端空值误判为非法响应。
  if (value === undefined || value === null) return {};
  if (typeof value !== 'string') invalid(snake);
  return { [output]: value };
}

function optionalBoolean(
  record: Record<string, unknown>,
  snake: string,
  camel: string,
  output: string,
): Record<string, boolean> {
  const value = field(record, snake, camel);
  if (value === undefined || value === null) return {};
  if (typeof value !== 'boolean') invalid(snake);
  return { [output]: value };
}

function optionalNumber(
  record: Record<string, unknown>,
  snake: string,
  camel: string,
  output: string,
): Record<string, number> {
  const value = field(record, snake, camel);
  if (value === undefined || value === null) return {};
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(snake);
  return { [output]: value };
}

function invalid(label: string): never {
  throw new PluginSystemCloudTransportError('RESPONSE_INVALID', `${label} is invalid`);
}

function freeze<T extends object>(value: T): Readonly<T> {
  return Object.freeze(value);
}

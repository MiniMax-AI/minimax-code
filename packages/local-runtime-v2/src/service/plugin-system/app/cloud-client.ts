import type {
  ConnectorCredentialSnapshot,
  HostProcessConnectorCloudClient,
} from '../../host-connector-system/index.js';
import type { PluginSystemCloudTransport } from '../cloud-transport.js';
import {
  readConnectedToolsResponse,
  readConnectorListResponse,
  readToolCallResponse,
  type CallConnectorToolResult,
  type ConnectedConnectorToolsResult,
  type ConnectorCatalogEntry,
} from './cloud-client-response.js';

const CONNECTOR_BASE = '/minimax-cloud/api/v1/connectors';
// Host-process callers list tools before an interactive Mini App action, so
// keep discovery short enough that a slow Cloud dependency fails visibly.
const CONNECTOR_TOOL_LIST_TIMEOUT_MS = 5_000;
// Plugin detail stays usable without Cloud, so catalog enrichment gives up quickly.
const CONNECTOR_CATALOG_TIMEOUT_MS = 5_000;
const CONNECTOR_TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1000;

interface CallConnectorToolInput {
  readonly provider: string;
  readonly providerToolName: string;
  readonly runtimeToolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly signal?: AbortSignal;
}

/** Existing CloudConnectorService client used by the Host-process Connector Gateway. */
export class ConnectorCloudClient {
  constructor(private readonly transport: PluginSystemCloudTransport) {}

  /** Explicit credential adapter reserved for the Host-process Connector boundary. */
  asHostProcessClient(): HostProcessConnectorCloudClient {
    return {
      listConnectedTools: (input) => this.requestConnectedTools(input.credential, input.signal),
      callTool: (input) => this.requestToolCall(input, input.credential, input.onDispatch),
    };
  }

  /** Enabled Connector catalog with the signed-in user's connection state. */
  async listConnectors(): Promise<readonly ConnectorCatalogEntry[]> {
    const payload = await this.transport.request({
      method: 'GET',
      path: CONNECTOR_BASE,
      query: { include_status: true },
      auth: 'required',
      timeoutMs: CONNECTOR_CATALOG_TIMEOUT_MS,
    });
    return readConnectorListResponse(payload);
  }

  private async requestConnectedTools(
    credential: ConnectorCredentialSnapshot,
    signal?: AbortSignal,
  ): Promise<ConnectedConnectorToolsResult> {
    const payload = await this.transport.request({
      method: 'POST',
      path: `${CONNECTOR_BASE}/connected-tools/list`,
      auth: 'required',
      authContext: credential,
      timeoutMs: CONNECTOR_TOOL_LIST_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    return readConnectedToolsResponse(payload);
  }

  private async requestToolCall(
    input: CallConnectorToolInput,
    credential: ConnectorCredentialSnapshot,
    onDispatch?: () => void,
  ): Promise<CallConnectorToolResult> {
    const argumentsJson = JSON.stringify(input.arguments);
    const payload = await this.transport.request({
      method: 'POST',
      path: `${CONNECTOR_BASE}/tools/call`,
      auth: 'required',
      authContext: credential,
      timeoutMs: CONNECTOR_TOOL_CALL_TIMEOUT_MS,
      body: {
        provider: input.provider,
        provider_tool_name: input.providerToolName,
        runtime_tool_name: input.runtimeToolName,
        arguments_json: argumentsJson,
        session_id: input.sessionId,
        turn_id: input.turnId,
        tool_call_id: input.toolCallId,
        request_id: input.requestId,
        trace_id: input.traceId,
      },
      ...(onDispatch ? { onDispatch } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return readToolCallResponse(payload);
  }
}

import type { McpCallOutcome, McpResult } from '../sdk/contracts/context.js';
import { logger } from '../../../infra/logging/logger.js';
import type {
  AuditDomain,
  AuditStatus,
  ExtensionAuditRecord,
  ExtensionAuditSink,
  ExtensionInvocation,
  ExtensionInvocationTable,
  ExtensionServiceErrorCode,
} from '../contracts.js';
import { ExtensionServiceError } from '../errors.js';

/** Filled by a call body; turned into the audit row whether the call succeeds or fails. */
export interface AuditDetail {
  agent?: ExtensionAuditRecord['agent'];
  errorKind?: ExtensionAuditRecord['errorKind'];
  model?: string;
  usage?: ExtensionAuditRecord['usage'];
  reason?: string;
  mcp?: ExtensionAuditRecord['mcp'];
  mcpResult?: McpResult;
  http?: ExtensionAuditRecord['http'];
  dispatch?: McpCallOutcome;
  /** Overrides `ok` for a call that returned without effect (dropped, provider error). */
  status?: Exclude<AuditStatus, 'ok'>;
}

export interface CallDescriptor {
  readonly callId: string;
  readonly domain: AuditDomain;
  readonly method: string;
}

/** Refusals by policy, as opposed to failures while doing the work. */
const REJECTION_CODES: ReadonlySet<ExtensionServiceErrorCode> = new Set([
  'INVOCATION_SETTLED',
  'INVOCATION_UNKNOWN',
  'ACTIVATION_RETIRED',
  'STATE_WRITE_IN_RENDER',
  'PERMISSION_DENIED',
  'PERMISSION_REQUIRED',
  'CANCELLED',
  'MCP_CALL_RATE_LIMITED',
  'HTTP_FETCH_RATE_LIMITED',
  'GESTURE_QUEUE_FULL',
  'GESTURE_REQUIRED',
  'AGENT_CONCURRENCY_LIMIT',
  'COMMAND_UNKNOWN',
  'COMMAND_ARGS_TOO_LONG',
  'COMMAND_BUSY',
  'COMMAND_PAUSED',
  'COMMAND_RETIRED',
]);

/**
 * Entry of every cross-thread `ctx` call: identity comes from the host's Invocation table keyed
 * by the host-issued call id, and every attempt (including refused ones) leaves one audit row.
 */
export class CallBoundary {
  constructor(
    private readonly invocations: ExtensionInvocationTable,
    private readonly audit: ExtensionAuditSink,
  ) {}

  resolve(callId: string): ExtensionInvocation {
    const found = this.invocations.lookup(callId);
    if (found.status === 'active') return found.invocation;
    throw new ExtensionServiceError('INVOCATION_UNKNOWN', 'unknown call id');
  }

  async run<T>(
    call: CallDescriptor,
    body: (invocation: ExtensionInvocation, detail: AuditDetail) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    const detail: AuditDetail = {};
    let invocation: ExtensionInvocation | undefined;
    try {
      invocation = this.resolve(call.callId);
      const result = await body(invocation, detail);
      this.write({ call, invocation, detail, startedAt });
      return result;
    } catch (error) {
      this.write({ call, invocation, detail, startedAt, error });
      throw error;
    }
  }

  runSync<T>(call: CallDescriptor, body: (invocation: ExtensionInvocation) => T): T {
    const startedAt = Date.now();
    let invocation: ExtensionInvocation | undefined;
    try {
      invocation = this.resolve(call.callId);
      const result = body(invocation);
      this.write({ call, invocation, detail: {}, startedAt });
      return result;
    } catch (error) {
      this.write({ call, invocation, detail: {}, startedAt, error });
      throw error;
    }
  }

  private write(input: {
    readonly call: CallDescriptor;
    readonly invocation: ExtensionInvocation | undefined;
    readonly detail: AuditDetail;
    readonly startedAt: number;
    readonly error?: unknown;
  }): void {
    const { call, invocation, detail, error } = input;
    const stampedAt = Date.now();
    const code = auditCode(error);
    const origin = invocation?.origin;
    this.audit.record({
      origin: origin
        ? {
            pluginId: origin.pluginId,
            source: origin.source,
            artifactDigest: origin.artifactDigest,
            sessionId: origin.sessionId,
            slot: origin.slot,
            key: origin.key,
          }
        : null,
      callId: call.callId,
      domain: call.domain,
      method: call.method,
      ...auditDetailFields(detail),
      outcome: {
        status: auditStatus(detail, error, code),
        ...(code ? { code } : {}),
        ...(detail.dispatch ? { dispatch: detail.dispatch } : {}),
        stampedAt,
      },
      durationMs: stampedAt - input.startedAt,
    });
  }
}

function auditDetailFields(
  detail: AuditDetail,
): Partial<
  Pick<
    ExtensionAuditRecord,
    'agent' | 'model' | 'usage' | 'reason' | 'errorKind' | 'mcp' | 'mcpResult' | 'http'
  >
> {
  return {
    ...(detail.agent ? { agent: detail.agent } : {}),
    ...(detail.model ? { model: detail.model } : {}),
    ...(detail.usage ? { usage: detail.usage } : {}),
    ...(detail.reason ? { reason: detail.reason } : {}),
    ...(detail.errorKind ? { errorKind: detail.errorKind } : {}),
    ...(detail.mcp ? { mcp: detail.mcp } : {}),
    ...(detail.mcpResult ? { mcpResult: detail.mcpResult } : {}),
    ...(detail.http ? { http: detail.http } : {}),
  };
}

export function auditCode(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return error instanceof ExtensionServiceError ? error.code : 'INTERNAL';
}

export function auditStatus(
  detail: AuditDetail,
  error: unknown,
  code: string | undefined,
): AuditStatus {
  if (error === undefined) return detail.status ?? 'ok';
  return REJECTION_CODES.has(code as ExtensionServiceErrorCode) ? 'rejected' : 'error';
}

/**
 * Structured log row, the same grade as the Host Connector audit. MCP result content stays out
 * of the log (it can carry user data); only its shape is kept.
 */
export const loggerAuditSink: ExtensionAuditSink = {
  record(entry) {
    logger.info(
      {
        ...originLogFields(entry.origin),
        call_id: entry.callId,
        domain: entry.domain,
        method: entry.method,
        ...(entry.agent
          ? { agent_type: entry.agent.agentType, agent_id: entry.agent.agentId ?? null }
          : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.usage ? { usage: entry.usage } : {}),
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.errorKind ? { error_kind: entry.errorKind } : {}),
        ...mcpLogFields(entry),
        ...httpLogFields(entry.http),
        outcome: entry.outcome.status,
        outcome_code: entry.outcome.code ?? null,
        outcome_dispatch: entry.outcome.dispatch ?? null,
        outcome_stamped_at: entry.outcome.stampedAt,
        duration_ms: entry.durationMs,
      },
      'plugin-extension.audit',
    );
  },
};

function originLogFields(origin: ExtensionAuditRecord['origin']): Record<string, string | null> {
  if (!origin) return { plugin_id: null, session_id: null };
  return {
    plugin_id: origin.pluginId,
    plugin_source: origin.source,
    artifact_digest: origin.artifactDigest,
    session_id: origin.sessionId,
    slot: origin.slot,
    site_key: origin.key,
  };
}

function mcpLogFields(entry: ExtensionAuditRecord): Record<string, unknown> {
  if (!entry.mcp) return {};
  return {
    mcp_server: entry.mcp.server,
    mcp_tool: entry.mcp.tool,
    mcp_assigned_name: entry.mcp.assignedName ?? null,
    mcp_target_plugin: entry.mcp.targetPlugin ?? null,
    ...(entry.mcpResult
      ? {
          mcp_result_is_error: entry.mcpResult.isError === true,
          mcp_result_items: entry.mcpResult.content.length,
        }
      : {}),
  };
}

function httpLogFields(http: ExtensionAuditRecord['http']): Record<string, unknown> {
  if (!http) return {};
  return {
    http_method: http.method,
    http_host: http.host,
    http_status: http.status ?? null,
    http_bytes: http.bytes ?? null,
  };
}

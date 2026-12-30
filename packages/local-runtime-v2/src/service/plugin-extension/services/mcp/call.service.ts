import type { Json } from '@mavis/shared/plugin-extension';
import type { McpToolRuleSubject } from '@mavis/permission';

import type { McpResult } from '../../sdk/contracts/context.js';
import { validateMcpCallArgs } from '../../sdk/prompt-suggestion.js';
import { pluginMcpRuleSubject } from '../../../turn-system/index.js';

import type {
  ExtensionInvocation,
  McpCallRequest,
  McpPermissionDecider,
  McpServerTarget,
  McpTargetCatalog,
  McpToolDescription,
} from '../../contracts.js';
import { ExtensionServiceError } from '../../errors.js';
import type { AuditDetail, CallBoundary } from '../call-boundary.js';
import { EXTENSION_QUOTAS, PerPluginRateLimiter } from '../quota.js';
import { resolveMcpServer } from './resolution.js';

export interface McpCallServiceDeps {
  readonly boundary: CallBoundary;
  readonly targets: McpTargetCatalog;
  readonly permission: McpPermissionDecider;
  readonly nowMs?: () => number;
}

interface ValidatedMcpCall {
  readonly server: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, Json>>;
  readonly signal?: AbortSignal;
}

/**
 * `ctx.mcp.call`: quota → name resolution → generation lease → permission (same rules as the
 * agent, identity `(owner plugin, server, tool)`) → dispatch. Everything before the owner's
 * dispatch is `not_dispatched`; the outcome after it is whatever the owner stamped.
 */
export class ExtensionMcpCallService {
  private readonly quota: PerPluginRateLimiter;

  constructor(private readonly deps: McpCallServiceDeps) {
    this.quota = new PerPluginRateLimiter(EXTENSION_QUOTAS.mcpCall, deps.nowMs);
  }

  async call(callId: string, input: McpCallRequest): Promise<McpResult> {
    return this.deps.boundary.run(
      { callId, domain: 'mcp', method: 'call' },
      async (invocation, detail) => {
        detail.mcp = { server: String(input.server), tool: String(input.tool) };
        detail.dispatch = 'not_dispatched';
        const request = readRequest(input, invocation);
        if (!this.quota.tryTake(invocation.origin.pluginId)) {
          throw notDispatched('MCP_CALL_RATE_LIMITED', 'mcp.call exceeded 60 per minute');
        }
        const target = resolveMcpServer(
          invocation.origin,
          request.server,
          await this.listTargets(invocation.origin.sessionId),
        );
        detail.mcp = {
          ...detail.mcp,
          assignedName: target.assignedName,
          ...(target.owner.kind === 'plugin'
            ? { targetPlugin: target.owner.activation.pluginId }
            : {}),
        };
        this.lease(target);
        try {
          return await this.authorizeAndDispatch({ invocation, target, request, detail });
        } finally {
          this.deps.targets.release(target);
        }
      },
    );
  }

  private async listTargets(sessionId: string): Promise<readonly McpServerTarget[]> {
    try {
      return await this.deps.targets.list(sessionId);
    } catch {
      throw notDispatched('MCP_CALL_FAILED', 'the MCP server inventory is unavailable');
    }
  }

  private lease(target: McpServerTarget): void {
    try {
      this.deps.targets.retain(target);
    } catch {
      throw notDispatched('MCP_CALL_FAILED', 'the MCP server generation is no longer available');
    }
  }

  private async authorizeAndDispatch(input: {
    readonly invocation: ExtensionInvocation;
    readonly target: McpServerTarget;
    readonly request: ValidatedMcpCall;
    readonly detail: AuditDetail;
  }): Promise<McpResult> {
    const { invocation, target, request, detail } = input;
    let described;
    try {
      described = await this.deps.targets.describeTool(target, request.tool);
    } catch {
      described = undefined;
    }
    if (!described) {
      throw notDispatched(
        'MCP_CALL_FAILED',
        `MCP tool "${request.tool}" not found on "${request.server}"`,
      );
    }
    await this.authorize(invocation, target, request, described);
    if (request.signal?.aborted)
      throw notDispatched('MCP_CALL_FAILED', 'mcp.call aborted before dispatch');
    let dispatched;
    try {
      dispatched = await this.deps.targets.dispatch({
        caller: invocation.origin.pluginId,
        target,
        tool: request.tool,
        args: request.args,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch {
      dispatched = { status: 'unknown_after_dispatch' as const, message: 'MCP dispatch failed' };
    }
    if (dispatched.status !== 'returned') {
      detail.dispatch = dispatched.status;
      throw new ExtensionServiceError('MCP_CALL_FAILED', dispatched.message, dispatched.status);
    }
    detail.mcpResult = dispatched.result;
    if (dispatched.result.isError === true) {
      detail.dispatch = 'provider_reported';
      detail.status = 'error';
    } else {
      delete detail.dispatch;
    }
    return dispatched.result;
  }

  private async authorize(
    invocation: ExtensionInvocation,
    target: McpServerTarget,
    request: ValidatedMcpCall,
    described: McpToolDescription,
  ): Promise<void> {
    let behavior;
    try {
      behavior = await this.deps.permission.decide({
        sessionId: invocation.origin.sessionId,
        toolRuntimeName: described.runtimeName,
        args: request.args,
        subject: ruleSubject(target, request.tool),
      });
    } catch {
      throw notDispatched('PERMISSION_REQUIRED', 'the permission check failed');
    }
    if (behavior === 'deny')
      throw notDispatched('PERMISSION_DENIED', 'denied by a permission rule');
    if (behavior === 'allow') return;
    // A drawing asks like any Invocation. Its signal ends with the drawing (render deadline or a
    // newer drawing), which withdraws the card and settles the call with `CANCELLED`.
    await this.awaitApproval(invocation, request, described.runtimeName);
  }

  private async awaitApproval(
    invocation: ExtensionInvocation,
    request: ValidatedMcpCall,
    toolRuntimeName: string,
  ): Promise<void> {
    if (request.signal?.aborted)
      throw notDispatched('CANCELLED', 'cancelled before the authorization card was shown');
    let decision: 'allow' | 'deny';
    try {
      decision = await this.deps.permission.approve({
        sessionId: invocation.origin.sessionId,
        pluginId: invocation.origin.pluginId,
        callId: invocation.callId,
        toolRuntimeName,
        args: request.args,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch {
      if (request.signal?.aborted)
        throw notDispatched('CANCELLED', 'cancelled while waiting for authorization');
      throw notDispatched('PERMISSION_REQUIRED', 'the authorization request failed');
    }
    if (request.signal?.aborted)
      throw notDispatched('CANCELLED', 'cancelled while waiting for authorization');
    if (decision !== 'allow')
      throw notDispatched('PERMISSION_DENIED', 'denied by the user or the wait was ended');
  }
}

/** Rule identity: the server's owning activation (not the caller), its declared name and the tool. */
function ruleSubject(target: McpServerTarget, tool: string): McpToolRuleSubject {
  if (target.owner.kind === 'configured')
    return { server: target.server, tool, inheritAllow: true };
  return pluginMcpRuleSubject(target.owner.activation, target.server, tool);
}

function readRequest(
  input: {
    readonly server: unknown;
    readonly tool: unknown;
    readonly args?: unknown;
    readonly signal?: AbortSignal;
  },
  invocation: ExtensionInvocation,
): ValidatedMcpCall {
  const { server, tool, args } = validateMcpCallArgs(input.server, input.tool, input.args);
  const signals = [input.signal, invocation.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  return { server, tool, args, ...(signal ? { signal } : {}) };
}

function notDispatched(
  code: ConstructorParameters<typeof ExtensionServiceError>[0],
  message: string,
): ExtensionServiceError {
  return new ExtensionServiceError(code, message, 'not_dispatched');
}

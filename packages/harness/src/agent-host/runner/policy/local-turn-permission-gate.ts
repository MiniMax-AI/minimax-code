import type { PiBeforeToolCallHook, PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import type { PluginHookPermissionUpdate } from '@mavis/plugin-hooks';
import { needsAssignmentProjectApproval } from '@mavis/agent-tools/namespaced-tools';
import { withPermissionWriteTarget } from '@mavis/agent-tools/tool-policy';

import type { SessionContext } from '../../../contracts/session.js';
import type { AgentHostChannelContext } from '../../preparation/contracts.js';
import { assertAgentHostCapabilityAvailable } from '../../empty-dependencies.js';
import type { AgentHostMcpRuleSubject } from '../contracts.js';
import { observePtcChildPermission, type PtcMetrics } from '../ptc/ptc-observability.js';
import {
  applySideSessionApprovalRequirement,
  SIDE_SESSION_APPROVAL_REASON,
  sideSessionRequiresApproval,
} from './tool-call-gate/side-session-approval.js';
import {
  applyPermissionExecutionPlan as applyExecutionPlan,
  applyPermissionHookUpdatedInput,
  clearPermissionHookRewriteTracking,
  logPluginHookInputRewrite,
  markPermissionGateChecked,
  readMutableRecord,
  snapshotToolArgs,
} from './tool-call-gate/hook-input-rewrite.js';
import {
  canPluginAutoApprove,
  preToolHookAllowsWithoutApproval,
  toPluginBlock,
  type PluginPermissionDecision,
  type PreToolPermissionRequest,
} from './tool-call-gate/permission-auto-approval.js';
import {
  readPermissionToolRequest,
  type PermissionToolRequest,
} from './tool-call-gate/permission-tool-request.js';
import { createShellReadinessGuard } from './tool-call-gate/shell-readiness-guard.js';
import {
  deriveRuleContents,
  validateApprovalDecision,
  validatePermissionDecision,
  type LocalTurnPermissionDecision,
  type LocalTurnPermissionExecutionPlan,
  type LocalTurnPermissionRuleMatcher,
} from '../permission-decision-contract.js';

export type { LocalTurnPermissionDecision };

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];

/** What this gate hands Pi to stop a call before it executes. */
type PermissionGateBlock = {
  readonly block: true;
  readonly reason: string;
  readonly terminateAgent?: boolean;
  readonly blockedBy: 'permission';
};

/**
 * A Host answer for a name this Turn does not offer (`RuntimeTool.answersWithoutRunning`)
 * executes nothing. Without this the gate would ask the user to approve a call the Host has
 * already refused: an `ask` rule naming `bash` or a Peek Session reached the card and held the
 * Turn there. The tool is read from the same context Pi resolved it into, so a catalog tool of
 * the same name never matches.
 */
function answeredWithoutRunning(context: BeforeToolCallContext): boolean {
  // A call inside run_code keeps the gate it always had: the name is offered there.
  if (context.parentToolCallId !== undefined) return false;
  const tool = context.context?.tools?.find(
    (candidate) => candidate.name === context.toolCall.name,
  );
  return Reflect.get(tool ?? {}, 'answersWithoutRunning') === true;
}

/**
 * The host-resolved identity of a Plugin MCP tool, for this gate's rule matching. Absent for
 * tools that are not Plugin MCP tools, or when this Turn captured no subjects.
 */

function mcpRuleSubjectFor(
  subjects: ReadonlyMap<string, AgentHostMcpRuleSubject> | undefined,
  toolName: string,
): { readonly trustedMcpRuleSubject?: AgentHostMcpRuleSubject } {
  const subject = subjects?.get(toolName);
  return subject ? { trustedMcpRuleSubject: subject } : {};
}

/** The approval owner threw outside an abort: no user answer exists, so the call fails closed. */
const CONFIRMATION_UNAVAILABLE = 'confirmationUnavailable';
type ApprovalOutcome = 'allowOnce' | 'allowAlways' | 'deny' | typeof CONFIRMATION_UNAVAILABLE;

export interface LocalTurnPermissionDecisionSource {
  check(input: {
    readonly permissionMode?: 'default' | 'auto' | 'bypassPermissions' | 'off';
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentName: string;
    readonly model: string;
    readonly toolName: string;
    readonly toolInput: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
    readonly channelContext?: AgentHostChannelContext;
    readonly trustedExactWritePaths: readonly string[];
    /**
     * Host-issued directories the active Session owns and may READ, e.g. the
     * Session's own recoverable tool-output artifacts.
     */
    readonly sessionOwnedReadablePaths?: readonly string[];
    /** The Turn's frozen additional Project folders; file and Bash checks treat them as working directories. */
    readonly trustedWorkspaceRoots?: readonly string[];
    /** First validated plan's setting; recheck input/rules while keeping this call's policy. */
    readonly nativeDeleteSnapshot?: boolean;
    /** Host-resolved identity of a Plugin MCP tool; rules also match it by identity. */
    readonly trustedMcpRuleSubject?: AgentHostMcpRuleSubject;
  }): Promise<LocalTurnPermissionDecision>;
}

export interface LocalTurnPermissionApprovalOwner {
  /**
   * A rejection blocks the call with the v1 `PERMISSION_CONFIRMATION_UNAVAILABLE`
   * text. When `signal` is aborted or the rejection is an `AbortError`, the
   * rejection propagates unchanged.
   */
  request(input: {
    readonly sessionId: string;
    readonly turnId: string;
    /** The tool call awaiting approval (the child call for a PTC child). */
    readonly toolCallId: string;
    readonly agentName: string;
    readonly model: string;
    readonly toolName: string;
    readonly toolInput: Readonly<Record<string, unknown>>;
    readonly reason: string;
    readonly ruleContents: readonly string[];
    readonly ruleMatchers?: readonly LocalTurnPermissionRuleMatcher[];
    readonly signal?: AbortSignal;
    readonly channelContext?: AgentHostChannelContext;
    /** Present only for a trusted PTC child call. */
    readonly parentToolCallId?: string;
    readonly parentToolDescription?: string;
    readonly stopPtcOnDeny?: boolean;
    /** Metrics-only labels for the approval card. */
    readonly permissionMode?: string;
    readonly sessionKind?: string;
    readonly askSource?: string;
  }): Promise<'allowOnce' | 'allowAlways' | 'deny'>;
}

export interface LocalTurnPermissionMutationOwner {
  applyAtomic(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly updates: readonly PluginHookPermissionUpdate[];
    readonly signal?: AbortSignal;
  }): Promise<void>;
  clearSession(sessionId: string): Promise<void>;
}

interface WriteTargetLocation {
  readonly resolvedPath: string;
  readonly canonicalPath: string;
}

export interface LocalTurnPermissionGateOptions {
  readonly decisions: LocalTurnPermissionDecisionSource;
  readonly approval?: LocalTurnPermissionApprovalOwner;
  readonly executionPlans?: {
    snapshotInput(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>;
    /** Where a write or edit lands; absent for other tools or an unresolvable path. */
    resolveWriteTarget?(
      toolName: string,
      input: Record<string, unknown>,
      workingDirectory: string,
    ): WriteTargetLocation | undefined;
    validate(
      plan: unknown,
      originalInput: Readonly<Record<string, unknown>>,
    ): Readonly<LocalTurnPermissionExecutionPlan>;
  };
  readonly logger?: PiTurnRunnerLogger;
  /** Counts run_code children's permission outcomes only (`ptc_child_permission_total`). */
  readonly metricsClient?: Pick<PtcMetrics, 'counter'>;
  readonly mutations?: LocalTurnPermissionMutationOwner;
  /**
   * Resolves the directories the active Session owns and may READ, e.g. the
   * Session's own recoverable tool-output artifacts.
   *
   * The runtime hands the Agent a path when it externalizes an oversized tool
   * result, so the Agent must be able to read that artifact back. Those
   * artifacts live under the private runtime tree, which the permission engine
   * otherwise refuses to read. The runtime — not the engine — owns that path,
   * so it is injected here instead of being derived from a Session id.
   */
  readonly resolveSessionOwnedReadablePaths?: (sessionId: string) => Promise<readonly string[]>;
  /** Optional isolated-host override; product hosts keep Desktop's built-in tool policy. */
  readonly enforceBuiltinTools?: boolean;
  /**
   * Resolves whether a Session is a temporary side Session (`/btw` / Peek).
   * A mutation-capable tool there always requires one explicit user approval,
   * regardless of the current permission mode, because the parent Turn may
   * still be writing to the same workspace.
   */
  readonly sideSessions?: {
    isSideSession(sessionId: string): Promise<boolean>;
  };
  /**
   * Mini App Agent approval router (structural `MiniAppApprovalRouter`; AgentHost
   * adapters may not import the miniapp service). A Mini App session whose ask
   * nobody can answer is denied with a reason instead of raising a prompt.
   */
  readonly miniAppApprovals?: {
    shouldDenyApproval(sessionId: string, lineage?: LocalTurnSessionLineage): Promise<boolean>;
  };
  /**
   * Resolves the Session's trusted Agent-Shell binding. The parent session
   * owns the persistent binding; this lookup is non-blocking when the binding
   * already exists. Injected into the readiness guard so the gate can hold
   * native Bash back until the Session has a usable executor shell on Windows.
   */
  readonly resolveAgentShell?: (sessionId: string) => Promise<SessionContext['agentShell']>;
}

/** What the Turn's trusted `SessionContext` says about the asking session (structural `MiniAppSessionLineage`). */
interface LocalTurnSessionLineage {
  /** The session carries `miniAppOrigin`, i.e. it is a Mini App root. */
  readonly miniApp: boolean;
  readonly parentSessionId?: string | null;
}

function miniAppDeniedApprovalReason(toolName: string): string {
  return `Nobody can answer this permission request: the Mini App that owns this Session registered no event listener for this run and has not opened the Session in a chat side panel. Continue without ${toolName} or explain what you need.`;
}

type PermissionExecutionPlanPort = NonNullable<LocalTurnPermissionGateOptions['executionPlans']>;

interface BeforeToolCallInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentName: string;
  readonly model: string;
  readonly cwd?: string;
  readonly toolContext: BeforeToolCallContext;
  readonly signal?: AbortSignal;
  readonly channelContext?: AgentHostChannelContext;
  readonly trustedExactWritePaths?: readonly string[];
  /**
   * Host-issued directories the active Session owns and may READ, e.g. the
   * Session's own recoverable tool-output artifacts.
   */
  readonly sessionOwnedReadablePaths?: readonly string[];
  /** Rule identity of this Turn's Plugin MCP tools, captured with its capability generation. */
  readonly mcpRuleSubjects?: ReadonlyMap<string, AgentHostMcpRuleSubject>;
  /** The Turn's frozen additional Project folders, from the same snapshot as its prompt and sandbox. */
  readonly trustedWorkspaceRoots?: readonly string[];
  /**
   * From the Turn's trusted `SessionContext`; lets the Mini App router skip its storage lookup.
   * Absent for a caller that does not know it (the router then resolves the root itself).
   */
  readonly sessionLineage?: LocalTurnSessionLineage;
  /** Metrics-only kind from the Turn's trusted `SessionRecord`, so approval needs no lookup. */
  readonly sessionKind?: string;
  /** Compatible-compatible PreToolUse permission request. Policy deny always wins. */
  readonly preToolPermission?: PreToolPermissionRequest;
  readonly beforeApproval?: (input: {
    readonly toolUseId: string;
    readonly toolName: string;
    readonly toolInput: Readonly<Record<string, unknown>>;
    readonly reason: string;
    readonly ruleContents: readonly string[];
    readonly signal?: AbortSignal;
  }) => Promise<{
    readonly behavior: 'allow' | 'deny' | 'abstain';
    readonly autoApproval?: 'ordinary_only' | 'any_prompt';
    readonly terminateAgent?: boolean;
    readonly reason?: string;
    readonly updatedInput?: Readonly<Record<string, unknown>>;
    readonly updatedPermissions?: readonly PluginHookPermissionUpdate[];
  }>;
}

/**
 * V2-owned permission hook orchestration. The injected decision source owns
 * policy/rules and the approval port owns pending lifecycle, dedupe, UI and
 * persisted replies; this gate owns hook ordering, plan consumption and fail-closed mapping.
 */
export class LocalTurnPermissionGate {
  constructor(private readonly options: LocalTurnPermissionGateOptions) {
    assertAgentHostCapabilityAvailable(
      'permission-decision-source',
      typeof options.decisions?.check === 'function',
    );
  }

  async beforeToolCall(callInput: BeforeToolCallInput): Promise<PermissionGateBlock | undefined> {
    clearPermissionHookRewriteTracking(callInput.toolContext);
    // A top-level call of a name this Turn does not offer is answered by a Host refusal: nothing
    // runs, so there is nothing to approve.
    if (answeredWithoutRunning(callInput.toolContext)) {
      markPermissionGateChecked(callInput.toolContext);
      return undefined;
    }
    const request = readPermissionToolRequest(
      callInput.toolContext,
      this.options.executionPlans?.snapshotInput,
    );
    // The side-Session lookup runs before the built-in bypass so that a
    // mutation-capable built-in (write/edit/bash) cannot skip the mandatory
    // side-Session confirmation.
    const sideSession = await this.resolveSideSessionApprovalRequirement(callInput, request);
    if (sideSession?.block) return { ...sideSession.block, blockedBy: 'permission' };
    const sideApprovalRequired = sideSession?.approvalRequired === true;
    const builtinBypass = await this.resolveBuiltinBypass(callInput, request, sideApprovalRequired);
    if (builtinBypass) return builtinBypass.value;
    // Resolve the Session's read grant once and carry it through every policy
    // check of this call, including the recheck after a Hook rewrites input.
    const input: BeforeToolCallInput = {
      ...callInput,
      ...(await this.resolveSessionOwnedReadablePaths(callInput.sessionId)),
    };
    // Taken before the decision: an approval prompt can stay open for minutes.
    const resolveWriteTarget = this.options.executionPlans?.resolveWriteTarget;
    const writeTarget = readWriteTargetLocation(
      resolveWriteTarget,
      input,
      request.toolName,
      request.toolInput,
    );
    const decision = applySideSessionApprovalRequirement(
      await checkPermissionDecision(this.options.decisions, input, request),
      sideApprovalRequired,
    );
    const executionPlan = readDecisionExecutionPlan(
      decision,
      request.toolInput,
      this.options.executionPlans?.validate,
    );
    const blocked = await this.resolveCheckedPermission({
      input,
      request,
      decision,
      executionPlan,
      sideApprovalRequired,
    });
    // This trusted marker describes admission, not an error produced by tool execution.
    if (blocked) return { ...blocked, blockedBy: 'permission' };
    recordWriteTarget(resolveWriteTarget, input, request.toolName, writeTarget);
    markPermissionGateChecked(callInput.toolContext);
    return undefined;
  }

  /**
   * Desktop's built-in tool policy owns a bypass-eligible tool elsewhere, so this gate's own
   * rules must not decide it: the side-Session confirmation is the only gate-level requirement
   * left. `undefined` means the call still needs the ordinary decision; a value is what
   * `beforeToolCall` returns for it.
   */
  private async resolveBuiltinBypass(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
    sideApprovalRequired: boolean,
  ): Promise<{ readonly value: PermissionGateBlock | undefined } | undefined> {
    if (isAssignmentCommand(request, input.sessionId)) return undefined;
    if (!shouldSkipPermissionCheck(this.options, input)) return undefined;
    if (!sideApprovalRequired) {
      markPermissionGateChecked(input.toolContext);
      return { value: undefined };
    }
    const blocked = await this.resolveSideSessionApproval(input, request);
    if (blocked) return { value: { ...blocked, blockedBy: 'permission' } };
    markPermissionGateChecked(input.toolContext);
    return { value: undefined };
  }

  /**
   * The runtime owns the Session's artifact layout, so the read grant for the
   * Session's own recoverable artifacts is resolved here — never derived from
   * the Session id inside the permission engine. A resolver failure must not
   * widen access: the Session keeps the ordinary protected behavior, and the
   * failure is logged so a missing grant is diagnosable.
   */
  private async resolveSessionOwnedReadablePaths(
    sessionId: string,
  ): Promise<{ readonly sessionOwnedReadablePaths?: readonly string[] }> {
    const resolve = this.options.resolveSessionOwnedReadablePaths;
    if (!resolve) return {};
    try {
      const paths = await resolve(sessionId);
      return paths.length > 0 ? { sessionOwnedReadablePaths: paths } : {};
    } catch (error) {
      this.options.logger?.warn?.(
        { session_id: sessionId, error: boundedPermissionError(error) },
        'permission.session_owned_readable_paths_unavailable',
      );
      return {};
    }
  }

  private async resolveSideSessionApprovalRequirement(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
  ): Promise<
    | {
        readonly approvalRequired?: boolean;
        readonly block?: { readonly block: true; readonly reason: string };
      }
    | undefined
  > {
    const sideSessions = this.options.sideSessions;
    if (!sideSessions) return undefined;
    if (
      !sideSessionRequiresApproval({ toolName: request.toolName, toolSource: request.toolSource })
    )
      return undefined;
    // The lookup runs only for a tool that would need confirmation, so an
    // ordinary read in a side Session and every tool elsewhere pay nothing.
    try {
      return (await sideSessions.isSideSession(input.sessionId))
        ? { approvalRequired: true }
        : undefined;
    } catch {
      // Fail closed. A transient metadata lookup cannot prove this Session is
      // ordinary, and the unsafe alternative is an unconfirmed workspace
      // mutation racing the parent Turn.
      this.logEnforcement(input, request, {
        policy_behavior: 'deny',
        gate_result: 'blocked',
        decision_source: 'policy',
        rewrite_applied: false,
        side_session: true,
      });
      return {
        block: permissionBlock(
          request.toolName,
          `Could not verify whether this Session is a temporary side Session; ${request.toolName} was blocked before execution. Retry from the main Session.`,
          'policy',
        ),
      };
    }
  }

  /** One explicit user approval for a bypass-eligible built-in tool in a side Session. */
  private async resolveSideSessionApproval(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
  ): Promise<{ readonly block: true; readonly reason: string } | undefined> {
    const approval = await this.requestApproval(input, request, {
      behavior: 'ask',
      reason: SIDE_SESSION_APPROVAL_REASON,
      askSource: 'side_session',
    });
    if (approval === CONFIRMATION_UNAVAILABLE) {
      return this.confirmationUnavailable(input, request, { side_session: true });
    }
    if (approval === 'deny') {
      this.logEnforcement(input, request, {
        policy_behavior: 'ask',
        gate_result: 'blocked',
        decision_source: 'approval_or_abort',
        approval_decision: approval,
        rewrite_applied: false,
        side_session: true,
      });
      return input.toolContext.parentToolCallId
        ? userDeniedBlock(request.toolName, SIDE_SESSION_APPROVAL_REASON)
        : permissionBlock(request.toolName, SIDE_SESSION_APPROVAL_REASON, 'user');
    }
    this.logEnforcement(input, request, {
      policy_behavior: 'ask',
      gate_result: 'proceed',
      decision_source: 'user_reply',
      approval_decision: approval,
      rewrite_applied: false,
      side_session: true,
    });
    return undefined;
  }

  private async resolveCheckedPermission(
    checked: CheckedPermissionInput,
  ): Promise<
    { readonly block: true; readonly reason: string; readonly terminateAgent?: boolean } | undefined
  > {
    const { input, request, decision, executionPlan, sideApprovalRequired } = checked;
    if (decision.behavior === 'deny') {
      this.logEnforcement(input, request, {
        policy_behavior: 'deny',
        gate_result: 'blocked',
        decision_source: 'policy',
        rewrite_applied: false,
      });
      return permissionBlock(request.toolName, decision.reason, 'policy');
    }
    const approvalDecision = toApprovalDecision(decision, input.preToolPermission);
    if (!approvalDecision) {
      applyExecutionPlan(input.toolContext, executionPlan);
      this.logEnforcement(input, request, {
        policy_behavior: 'allow',
        gate_result: 'proceed',
        decision_source: 'policy',
        rewrite_applied: Boolean(executionPlan?.transforms.length),
        execution_plan_present: Boolean(executionPlan),
        transform_count: executionPlan?.transforms.length ?? 0,
      });
      return undefined;
    }
    if (
      preToolHookAllowsWithoutApproval(
        input.preToolPermission,
        approvalDecision,
        sideApprovalRequired,
      )
    ) {
      applyExecutionPlan(input.toolContext, executionPlan);
      this.logEnforcement(input, request, {
        policy_behavior: 'ask',
        gate_result: 'proceed',
        decision_source: 'plugin_hook',
        approval_decision: 'allow',
        rewrite_applied: Boolean(executionPlan?.transforms.length),
        execution_plan_present: Boolean(executionPlan),
        transform_count: executionPlan?.transforms.length ?? 0,
      });
      return undefined;
    }
    return this.resolvePermissionPrompt({
      input,
      request,
      approvalDecision,
      executionPlan,
      sideApprovalRequired,
    });
  }

  private async resolvePermissionPrompt(
    prompt: PermissionPromptInput,
  ): Promise<
    { readonly block: true; readonly reason: string; readonly terminateAgent?: boolean } | undefined
  > {
    const { input, request, approvalDecision, executionPlan, sideApprovalRequired } = prompt;
    const pluginDecision = await requestPluginPermissionDecision(
      input,
      request,
      approvalDecision.reason,
      approvalRuleContents(approvalDecision, request),
    );
    const pluginBlock = toPluginBlock(request, pluginDecision);
    if (pluginBlock) {
      this.logEnforcement(input, request, {
        policy_behavior: 'ask',
        gate_result: 'blocked',
        decision_source: 'plugin_hook',
        rewrite_applied: false,
      });
      return pluginBlock;
    }
    if (pluginDecision.updatedPermissions?.length) {
      const mutationBlock = await this.applyPluginPermissionUpdates(input, request, pluginDecision);
      if (mutationBlock) {
        this.logEnforcement(input, request, {
          policy_behavior: 'ask',
          gate_result: 'blocked',
          decision_source: 'plugin_hook',
          rewrite_applied: false,
        });
        return mutationBlock;
      }
    }
    if (pluginDecision.updatedInput || pluginDecision.updatedPermissions?.length) {
      return this.resolveRewrittenPermission(
        input,
        pluginDecision,
        executionPlan,
        sideApprovalRequired,
      );
    }
    return this.resolveApproval({
      input,
      request,
      decision: approvalDecision,
      pluginDecision,
      executionPlan,
      sideApprovalRequired,
    });
  }

  private async applyPluginPermissionUpdates(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
    pluginDecision: PluginPermissionDecision,
  ): Promise<{ readonly block: true; readonly reason: string } | undefined> {
    const updates = pluginDecision.updatedPermissions;
    if (!updates?.length) return undefined;
    if (!input.cwd?.trim()) {
      return permissionBlock(
        request.toolName,
        'Plugin Hook permission update has no trusted workspace identity.',
        'policy',
      );
    }
    const owner = this.options.mutations;
    if (!owner?.applyAtomic) {
      return permissionBlock(
        request.toolName,
        'Plugin Hook requested permission updates, but this runtime cannot apply them.',
        'policy',
      );
    }
    try {
      await owner.applyAtomic({
        sessionId: input.sessionId,
        cwd: input.cwd,
        updates,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return undefined;
    } catch (error) {
      return permissionBlock(
        request.toolName,
        `Plugin Hook permission update was rejected: ${boundedPermissionError(error)}`,
        'policy',
      );
    }
  }

  private async resolveRewrittenPermission(
    input: BeforeToolCallInput,
    pluginDecision: PluginPermissionDecision,
    previousPlan: Readonly<LocalTurnPermissionExecutionPlan> | undefined,
    sideApprovalRequired: boolean,
  ): Promise<{ readonly block: true; readonly reason: string } | undefined> {
    const beforeArgs =
      pluginDecision.updatedInput !== undefined
        ? snapshotToolArgs(input.toolContext.args)
        : undefined;
    if (pluginDecision.updatedInput !== undefined) {
      applyPermissionHookUpdatedInput(input.toolContext, pluginDecision.updatedInput);
    }
    const request = readPermissionToolRequest(
      input.toolContext,
      this.options.executionPlans?.snapshotInput,
    );
    if (beforeArgs !== undefined) {
      logPluginHookInputRewrite(this.options.logger, {
        sessionId: input.sessionId,
        turnId: input.turnId,
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        hookEvent: 'PermissionRequest',
        beforeArgs,
        afterArgs: request.toolInput,
      });
    }
    const policyDecision = applySideSessionApprovalRequirement(
      await checkPermissionDecision(
        this.options.decisions,
        input,
        request,
        previousPlan?.nativeDelete,
      ),
      sideApprovalRequired,
    );
    const executionPlan = readDecisionExecutionPlan(
      policyDecision,
      request.toolInput,
      this.options.executionPlans?.validate,
    );
    if (policyDecision.behavior === 'deny') {
      this.logEnforcement(input, request, {
        policy_behavior: 'deny',
        gate_result: 'blocked',
        decision_source: 'policy_recheck',
        rewrite_applied: false,
      });
      return permissionBlock(request.toolName, policyDecision.reason, 'policy');
    }
    const approvalDecision = toApprovalDecision(policyDecision, input.preToolPermission);
    if (!approvalDecision) {
      applyExecutionPlan(input.toolContext, executionPlan);
      this.logEnforcement(input, request, {
        policy_behavior: 'allow',
        gate_result: 'proceed',
        decision_source: 'policy_recheck',
        rewrite_applied: Boolean(executionPlan?.transforms.length),
        execution_plan_present: Boolean(executionPlan),
        transform_count: executionPlan?.transforms.length ?? 0,
      });
      return undefined;
    }
    return this.resolveApproval({
      input,
      request,
      decision: approvalDecision,
      pluginDecision,
      executionPlan,
      sideApprovalRequired,
    });
  }

  private async resolveApproval(
    resolution: ApprovalResolutionInput,
  ): Promise<{ readonly block: true; readonly reason: string } | undefined> {
    const { input, request, decision, pluginDecision, executionPlan, sideApprovalRequired } =
      resolution;
    if (canPluginAutoApprove(pluginDecision, decision, sideApprovalRequired)) {
      applyExecutionPlan(input.toolContext, executionPlan);
      this.logEnforcement(input, request, {
        policy_behavior: 'ask',
        gate_result: 'proceed',
        decision_source: 'plugin_hook',
        approval_decision: 'allow',
        rewrite_applied: Boolean(executionPlan?.transforms.length),
        execution_plan_present: Boolean(executionPlan),
        transform_count: executionPlan?.transforms.length ?? 0,
      });
      return undefined;
    }
    const miniAppBlock = await this.resolveMiniAppApproval(input, request);
    if (miniAppBlock) return miniAppBlock;
    const approval = await this.requestApproval(input, request, decision);
    if (approval === CONFIRMATION_UNAVAILABLE) return this.confirmationUnavailable(input, request);
    if (approval === 'deny') {
      this.logEnforcement(input, request, {
        policy_behavior: 'ask',
        gate_result: 'blocked',
        decision_source: 'approval_or_abort',
        approval_decision: approval,
        rewrite_applied: false,
      });
      return input.toolContext.parentToolCallId
        ? userDeniedBlock(request.toolName, decision.reason)
        : permissionBlock(request.toolName, decision.reason, 'user');
    }
    applyExecutionPlan(input.toolContext, executionPlan);
    this.logEnforcement(input, request, {
      policy_behavior: 'ask',
      gate_result: 'proceed',
      decision_source: 'user_reply',
      approval_decision: approval,
      rewrite_applied: Boolean(executionPlan?.transforms.length),
      execution_plan_present: Boolean(executionPlan),
      transform_count: executionPlan?.transforms.length ?? 0,
    });
    return undefined;
  }

  /** Looked up only when a tool would actually prompt; a Mini App ask nobody can answer is denied. */
  private async resolveMiniAppApproval(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
  ): Promise<{ readonly block: true; readonly reason: string } | undefined> {
    const miniAppApprovals = this.options.miniAppApprovals;
    const lineage = input.sessionLineage;
    if (!miniAppApprovals || isOrdinaryRootSession(lineage)) return undefined;
    try {
      if (!(await miniAppApprovals.shouldDenyApproval(input.sessionId, lineage))) return undefined;
    } catch {
      return this.resolveMiniAppLookupFailure(input, request);
    }
    this.logEnforcement(input, request, {
      policy_behavior: 'ask',
      gate_result: 'blocked',
      decision_source: 'approval_or_abort',
      approval_decision: 'deny',
      rewrite_applied: false,
      miniapp_denied: true,
    });
    return permissionBlock(
      request.toolName,
      miniAppDeniedApprovalReason(request.toolName),
      'policy',
    );
  }

  private resolveMiniAppLookupFailure(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
  ): { readonly block: true; readonly reason: string } | undefined {
    if (input.sessionLineage?.miniApp !== true) {
      // Not known to be a Mini App root: a transient lookup failure must not deny an
      // ordinary Session's tool, so the normal approval flow asks the user.
      this.logEnforcement(
        input,
        request,
        { policy_behavior: 'ask', gate_result: 'proceed', miniapp_lookup_failed: true },
        'warn',
      );
      return undefined;
    }
    // Fail closed. A prompt nobody can answer would hang the Mini App Turn.
    this.logEnforcement(input, request, {
      policy_behavior: 'deny',
      gate_result: 'blocked',
      decision_source: 'policy',
      rewrite_applied: false,
      miniapp_denied: true,
    });
    return permissionBlock(
      request.toolName,
      `Could not verify whether this Session can answer a permission request; ${request.toolName} was blocked instead of waiting for approval.`,
      'policy',
    );
  }

  private logEnforcement(
    input: Parameters<typeof observePtcChildPermission>[1],
    request: PermissionToolRequest,
    fields: Readonly<Record<string, unknown>>,
    level: 'info' | 'warn' = 'info',
  ): void {
    this.options.logger?.[level]?.(
      {
        session_id: input.sessionId,
        turn_id: input.turnId,
        tool_call_id: request.toolCallId,
        tool_name: request.toolName,
        ...fields,
      },
      'permission.enforcement',
    );
    // Every final decision passes here; a run_code child also gets its PTC line.
    observePtcChildPermission(this.options, input, request, fields);
  }

  /** The approval owner failed: nothing ran and nobody answered (v1 `confirmation_unavailable`). */
  private confirmationUnavailable(
    input: BeforeToolCallInput,
    request: PermissionToolRequest,
    extraFields: Readonly<Record<string, unknown>> = {},
  ): { readonly block: true; readonly reason: string } {
    this.logEnforcement(
      input,
      request,
      {
        policy_behavior: 'ask',
        gate_result: 'blocked',
        decision_source: 'approval_or_abort',
        approval_unavailable: true,
        rewrite_applied: false,
        ...extraFields,
      },
      'warn',
    );
    return { block: true, reason: confirmationUnavailableReason(request.toolName) };
  }

  private requestApproval(
    input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly agentName: string;
      readonly model: string;
      readonly toolContext: BeforeToolCallContext;
      readonly signal?: AbortSignal;
      readonly channelContext?: AgentHostChannelContext;
      readonly sessionKind?: string;
    },
    request: PermissionToolRequest,
    decision: Extract<LocalTurnPermissionDecision, { readonly behavior: 'ask' }>,
  ): Promise<ApprovalOutcome> {
    const approval = this.options.approval;
    if (!approval || typeof approval.request !== 'function') {
      assertAgentHostCapabilityAvailable('permission-approval-owner', false);
      throw new Error('Unreachable permission approval owner validation.');
    }
    const ruleContents = approvalRuleContents(decision, request);
    return requestApproval(approval, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolCallId: request.toolCallId,
      agentName: input.agentName,
      model: input.model,
      toolName: request.toolName,
      toolInput: request.toolInput,
      reason: decision.reason,
      ruleContents,
      ...(decision.ruleMatchers ? { ruleMatchers: decision.ruleMatchers } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.channelContext ? { channelContext: input.channelContext } : {}),
      ...ptcApprovalContext(input.toolContext),
      ...(decision.permissionMode ? { permissionMode: decision.permissionMode } : {}),
      ...(input.sessionKind ? { sessionKind: input.sessionKind } : {}),
      ...(decision.askSource ? { askSource: decision.askSource } : {}),
    });
  }

  /** Windows-only, per-Turn handshake; no command or permission check runs in its batch. */
  createShellReadinessGuard(input: {
    readonly hasShell: boolean;
    readonly sessionId: string;
  }): PiBeforeToolCallHook {
    return createShellReadinessGuard({
      ...input,
      resolveAgentShell: this.options.resolveAgentShell,
    });
  }
}

function ptcApprovalContext(
  context: BeforeToolCallContext,
): Pick<
  Parameters<LocalTurnPermissionApprovalOwner['request']>[0],
  'parentToolCallId' | 'parentToolDescription'
> {
  if (!context.parentToolCallId) return {};
  // A denied child fails only that call and the program keeps running, as a
  // native denial does, so the ask no longer sets `stopPtcOnDeny` (it only
  // relabelled the deny button as "deny and stop").
  return {
    parentToolCallId: context.parentToolCallId,
    ...(context.parentDescription ? { parentToolDescription: context.parentDescription } : {}),
  };
}

/** An ordinary root session or a SideChat (`parentSessionId: null`) can never be a Mini App ask. */
function isOrdinaryRootSession(lineage: LocalTurnSessionLineage | undefined): boolean {
  return lineage !== undefined && !lineage.miniApp && !lineage.parentSessionId;
}

/**
 * Assignment semantics need project approval even from a built-in tool: a
 * project `session create` and a reporting-back `session send`, and a
 * session_create that names where it works with exactly one of `project` and
 * `workspace_dir`, or with an `existing_worktree` alone, read the way the
 * Runtime's project approval reads it.
 * An ordinary send between sessions, and a session_create in the Agent
 * default, keep the built-in exemption; so does a session_create the tool
 * refuses (both named) or reads as the Agent default (blank values).
 */
function isAssignmentCommand(request: PermissionToolRequest, callerSessionId: string): boolean {
  return needsAssignmentProjectApproval(request.toolName, request.toolInput, callerSessionId);
}

function shouldSkipPermissionCheck(
  options: LocalTurnPermissionGateOptions,
  input: BeforeToolCallInput,
): boolean {
  return (
    options.enforceBuiltinTools !== true &&
    isBuiltinTool(input.toolContext.toolCall) &&
    input.preToolPermission?.behavior !== 'ask'
  );
}

async function checkPermissionDecision(
  source: LocalTurnPermissionDecisionSource,
  input: BeforeToolCallInput,
  request: PermissionToolRequest,
  nativeDeleteSnapshot?: boolean,
): Promise<LocalTurnPermissionDecision> {
  return validatePermissionDecision(
    await source.check({
      sessionId: input.sessionId,
      turnId: input.turnId,
      agentName: input.agentName,
      model: input.model,
      toolName: request.toolName,
      toolInput: request.toolInput,
      trustedExactWritePaths: [...(input.trustedExactWritePaths ?? [])],
      ...(input.sessionOwnedReadablePaths
        ? { sessionOwnedReadablePaths: [...input.sessionOwnedReadablePaths] }
        : {}),
      ...(input.trustedWorkspaceRoots?.length
        ? { trustedWorkspaceRoots: [...input.trustedWorkspaceRoots] }
        : {}),
      ...(nativeDeleteSnapshot !== undefined ? { nativeDeleteSnapshot } : {}),
      ...mcpRuleSubjectFor(input.mcpRuleSubjects, request.toolName),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.channelContext ? { channelContext: input.channelContext } : {}),
    }),
  );
}

function toApprovalDecision(
  decision: Exclude<LocalTurnPermissionDecision, { readonly behavior: 'deny' }>,
  preToolPermission: BeforeToolCallInput['preToolPermission'],
): Extract<LocalTurnPermissionDecision, { readonly behavior: 'ask' }> | undefined {
  if (decision.behavior === 'ask') {
    return {
      ...decision,
      ...(preToolPermission?.behavior === 'ask' && preToolPermission.reason
        ? { reason: preToolPermission.reason }
        : {}),
    };
  }
  if (preToolPermission?.behavior !== 'ask') return undefined;
  return {
    behavior: 'ask',
    reason: preToolPermission.reason ?? 'Plugin Hook requested approval.',
    askSource: 'plugin_hook',
    ...(decision.executionPlan ? { executionPlan: decision.executionPlan } : {}),
  };
}

async function requestPluginPermissionDecision(
  input: BeforeToolCallInput,
  request: PermissionToolRequest,
  reason: string,
  ruleContents: readonly string[],
): Promise<PluginPermissionDecision> {
  return (
    (await input.beforeApproval?.({
      toolUseId: request.toolCallId,
      toolName: request.toolName,
      toolInput: request.toolInput,
      reason,
      ruleContents,
      ...(input.signal ? { signal: input.signal } : {}),
    })) ?? { behavior: 'abstain' }
  );
}

function approvalRuleContents(
  decision: Extract<LocalTurnPermissionDecision, { readonly behavior: 'ask' }>,
  request: PermissionToolRequest,
): readonly string[] {
  return decision.ruleContents?.length && decision.ruleContents.every(Boolean)
    ? [...decision.ruleContents]
    : deriveRuleContents(request.toolName, request.toolInput);
}

interface CheckedPermissionInput {
  readonly input: BeforeToolCallInput;
  readonly request: PermissionToolRequest;
  readonly decision: LocalTurnPermissionDecision;
  readonly executionPlan: Readonly<LocalTurnPermissionExecutionPlan> | undefined;
  readonly sideApprovalRequired: boolean;
}

interface PermissionPromptInput {
  readonly input: BeforeToolCallInput;
  readonly request: PermissionToolRequest;
  readonly approvalDecision: Extract<LocalTurnPermissionDecision, { readonly behavior: 'ask' }>;
  readonly executionPlan: Readonly<LocalTurnPermissionExecutionPlan> | undefined;
  readonly sideApprovalRequired: boolean;
}

interface ApprovalResolutionInput {
  readonly input: BeforeToolCallInput;
  readonly request: PermissionToolRequest;
  readonly decision: Extract<LocalTurnPermissionDecision, { readonly behavior: 'ask' }>;
  readonly pluginDecision: PluginPermissionDecision;
  readonly executionPlan: Readonly<LocalTurnPermissionExecutionPlan> | undefined;
  readonly sideApprovalRequired: boolean;
}

function permissionBlock(
  toolName: string,
  reason: string,
  source: 'policy' | 'user',
): { readonly block: true; readonly reason: string } {
  return {
    block: true,
    reason:
      source === 'user'
        ? `Permission denied by user for ${toolName}: ${reason}`
        : `Permission denied for ${toolName}: ${reason}`,
  };
}

function userDeniedBlock(
  toolName: string,
  reason: string,
): { readonly block: true; readonly reason: string; readonly approvalStatus: 'denied' } {
  return { ...permissionBlock(toolName, reason, 'user'), approvalStatus: 'denied' };
}

async function requestApproval(
  owner: LocalTurnPermissionApprovalOwner,
  input: Parameters<LocalTurnPermissionApprovalOwner['request']>[0],
): Promise<ApprovalOutcome> {
  let decision: unknown;
  try {
    decision = await owner.request(input);
  } catch (error) {
    // A cancelled Turn is not an unavailable confirmation: the abort propagates.
    if (input.signal?.aborted === true || isAbortError(error)) throw error;
    return CONFIRMATION_UNAVAILABLE;
  }
  return validateApprovalDecision(decision);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { readonly name?: unknown }).name === 'AbortError'
  );
}

/** v1 text (cloud-runtime `permissionBlockReason('confirmation_unavailable')`). */
function confirmationUnavailableReason(toolName: string): string {
  return (
    `PERMISSION_CONFIRMATION_UNAVAILABLE: ${toolName} requires the user's confirmation, but confirmation is not available ` +
    'right now. The tool call was not executed. Do not use another tool to perform the same action; tell the user it needs their approval.'
  );
}

function readDecisionExecutionPlan(
  decision: LocalTurnPermissionDecision,
  originalInput: Readonly<Record<string, unknown>>,
  validate: PermissionExecutionPlanPort['validate'] | undefined,
): Readonly<LocalTurnPermissionExecutionPlan> | undefined {
  if (decision.behavior === 'deny' || !decision.executionPlan) return undefined;
  if (!validate) {
    assertAgentHostCapabilityAvailable('permission-execution-plan-validator', false);
    throw new Error('Unreachable permission execution-plan validator validation.');
  }
  return validate(decision.executionPlan, originalInput);
}

function readWriteTargetLocation(
  resolve: PermissionExecutionPlanPort['resolveWriteTarget'],
  input: BeforeToolCallInput,
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
): WriteTargetLocation | undefined {
  return input.cwd ? resolve?.(toolName, { ...toolInput }, input.cwd) : undefined;
}

/**
 * A Hook may have rewritten the path after `checked` was taken; the rewritten
 * target was judged by the recheck, so it is pinned at its current location.
 */
function recordWriteTarget(
  resolve: PermissionExecutionPlanPort['resolveWriteTarget'],
  input: BeforeToolCallInput,
  toolName: string,
  checked: WriteTargetLocation | undefined,
): void {
  if (!resolve) return;
  const args = readMutableRecord(input.toolContext.args);
  const current = readWriteTargetLocation(resolve, input, toolName, args);
  if (!current) return;
  const judged = checked?.resolvedPath === current.resolvedPath ? checked : current;
  withPermissionWriteTarget(args, {
    canonicalPath: judged.canonicalPath,
    resolveCurrent: () => readWriteTargetLocation(resolve, input, toolName, args)?.canonicalPath,
  });
}

function isBuiltinTool(toolCall: unknown): boolean {
  const source =
    toolCall && typeof toolCall === 'object' ? Reflect.get(toolCall, 'source') : undefined;
  return source === 'builtin' || source === 'builtin-matrix';
}

function boundedPermissionError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_024);
}

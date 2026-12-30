import type {
  PiAfterToolCallHook,
  PiBeforeToolCallHook,
  PiToolExecutionStartHook,
  PiTurnHooks,
  PiTurnRunnerLogger,
} from '@mavis/agent-core/pi-turn-runner';
import {
  checkToolPolicyGuard,
  checkToolsDisabledGuard,
  createPermissionAdmissionHook,
} from '../runner/policy/tool-call-gate/before-tool-guard-chain.js';
import {
  applyPreToolPluginRewrite,
  logPluginHookInputRewrite,
  snapshotToolArgs,
} from '../runner/policy/tool-call-gate/hook-input-rewrite.js';
import {
  markToolRejection,
  readToolRejectionReason,
  type PtcRetainedFact,
  type PtcToolFactCollector,
  type RuntimeTool,
} from '@mavis/agent-core/tools';
import type { PluginHookCoordinator, PluginHookRunResult } from '@mavis/plugin-hooks';

import type { HostCapabilityReferenceTarget } from '../assembly/host-capability/contracts.js';
import { getHostCapabilityTarget } from '../assembly/host-capability/registry.js';
import {
  composePluginHookToolResultContent,
  emitLocalPluginHookWarnings,
  mergePluginHookContext,
} from '../assembly/local-turn-plugin-hooks.js';
import {
  authorizeDelegatedToolReference,
  matcherAliasesFor,
  resolveDelegatedToolTarget,
  revokeDelegatedToolReferenceAuthorization,
  type DelegatedToolTargetResolution,
} from '../assembly/local-turn-plugin-capabilities.js';
// `AgentCoordinationConfig` comes through the preparation contracts rather than
// `@mavis/shared` directly: the orchestration core may only reach the shared
// package from its assembly, preparation, runner and tools modules.
import type { AgentCoordinationConfig, AgentExecutionSnapshot } from '../preparation/contracts.js';
import type {
  AgentHostSteeringMessage,
  LocalTurnExecutionInput,
  LocalTurnToolPolicyGuard,
} from '../runner/contracts.js';
import type { LocalToolResultHistoryFinalizer, LocalTurnToolSafetyGuard } from './contracts.js';
import {
  evaluateToolResultReview,
  TOOL_RESULT_ABORTED,
  TOOL_RESULT_UNAVAILABLE,
  type ToolContentReview,
} from '../safety/tool-stage-review.js';
import { buildCompatiblePostToolResponse, buildCodexPostToolResponse } from '../tools/index.js';
import type { ContextTaskReads } from './task-output-read.js';
import {
  discardUnrecordedTopLevelTaskRead,
  recordSuccessfulTaskOutputRead,
} from './turn-state-layer/task-output-read-hook.js';
import { mcpInvokeMavisRefusal } from '../runner/policy/mavis-moved-refusal.js';
import {
  observePtcScriptSave,
  recordSuccessfulPtcScriptSave,
  type SavedPtcScriptSink,
} from './ptc/saved-script-record.js';
import { evaluatePtcChildToolPolicy } from '../runner/policy/local-turn-tool-ptc-policy.js';
import { PTC_MCP_INVOKE_UNAVAILABLE_MESSAGE } from '../assembly/local-turn-tool-ptc/ptc-unavailable-tools.js';
import type { PtcTurnObserver } from '../runner/ptc/ptc-observability.js';
import { readAuthorizedTurnTools, readPtcChildTools } from './ptc/catalog.js';
import {
  isUnavailableFrozenTool,
  unavailableFrozenToolMessage,
} from './turn-state-layer/prefix-freeze.js';

type AfterToolCallContext = Parameters<PiAfterToolCallHook>[0];
type AfterToolCallDecision = Awaited<ReturnType<PiAfterToolCallHook>>;
type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];
type BeforeToolCallDecision = Awaited<ReturnType<PiBeforeToolCallHook>>;

interface ControlledToolHookOptions<TAgent extends AgentExecutionSnapshot> {
  readonly input: LocalTurnExecutionInput<TAgent>;
  /** Effective top-level tools bound for this Turn (including frozen unavailable stubs). */
  readonly effectiveTurnTools?: readonly RuntimeTool[];
  readonly pluginHookCoordinator: PluginHookCoordinator;
  readonly permissionGuard: PiBeforeToolCallHook;
  /** Trusted coordinator declaration of this Turn's Agent profile; absent for an ordinary Agent. */
  readonly coordination?: AgentCoordinationConfig;
  readonly pendingToolResultTailClaims: Set<string>;
  readonly readTaskOutputTaskIds: Set<string>;
  readonly contextTaskReads?: ContextTaskReads;
  readonly savedPtcScripts: SavedPtcScriptSink;
  /** Present only on PTC Turns; save metrics are reported through it. */
  readonly ptcObserver?: PtcTurnObserver;
  readonly toolsDisabled: boolean;
  readonly toolSafetyGuard?: LocalTurnToolSafetyGuard;
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  readonly finalizeToolResultForHistory?: LocalToolResultHistoryFinalizer;
  /** Optional PTC-only sink; normal direct tools never write this buffer. */
  readonly ptcFactCollector?: PtcToolFactCollector;
  /**
   * Content-safety `tool-args` / `tool-result` stages; absent when the policy enables
   * neither. A PTC child call (`parentToolCallId`) is not reviewed on its own: the outer
   * run_code call carries the program through `tool-args` and its return value through
   * `tool-result`, so everything the model reads has been reviewed.
   */
  readonly toolContentReview?: ToolContentReview;
  /** Host wording for a deferred PreToolUse decision; omitted, `DEFERRED_EXECUTION_REASON`. */
  readonly deferredExecutionReason?: string;
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'warn'>;
}

const DEFERRED_EXECUTION_REASON =
  'PreToolUse Plugin Hook requested deferred execution, which this host does not support.';

type ResolvedDelegatedToolTarget = Extract<
  DelegatedToolTargetResolution,
  { readonly kind: 'resolved' }
>;

interface DelegatedToolCall {
  readonly gateway: RuntimeTool;
  readonly gatewayInput: Readonly<Record<string, unknown>>;
  readonly target: ResolvedDelegatedToolTarget;
}

/** Everything the gateway path of one Turn reads, kept together so the call site stays short. */
interface DelegationScope {
  readonly tools: readonly RuntimeTool[];
  readonly calls: Map<string, DelegatedToolCall>;
  /** Decides which refusal a legacy mavis call reads; absent for an ordinary Agent. */
  readonly coordination?: AgentCoordinationConfig;
  /** This Turn runs with PTC, so it has no gateway and says where its targets went. */
  readonly ptc: boolean;
}

export function createControlledToolHooks<TAgent extends AgentExecutionSnapshot>(
  options: ControlledToolHookOptions<TAgent>,
): Pick<PiTurnHooks, 'beforeToolCallHook' | 'onToolExecutionStartHook' | 'afterToolCallHook'> {
  const { input } = options;
  const deferredExecutionReason = options.deferredExecutionReason ?? DEFERRED_EXECUTION_REASON;
  const pluginToolContexts = new Map<string, string>();
  const pluginToolStartedAtMs = new Map<string, number>();
  const delegatedToolCalls = new Map<string, DelegatedToolCall>();
  const seenToolCallIds = new Set<string>();
  const rewrittenToolCallIds = new Set<string>();
  const ptcChildTools = readPtcChildTools(input.assembly.tools);
  const authorizedTools = readAuthorizedTurnTools(input.assembly.tools);
  const unavailableFrozenToolNames = new Set(
    (options.effectiveTurnTools ?? [])
      .filter((tool) => isUnavailableFrozenTool(tool))
      .map((tool) => tool.def.name),
  );
  const delegation: DelegationScope = {
    tools: authorizedTools,
    calls: delegatedToolCalls,
    ...(options.coordination ? { coordination: options.coordination } : {}),
    ptc: ptcChildTools !== undefined,
  };
  const state: ControlledToolHookState = {
    pluginToolContexts,
    pluginToolStartedAtMs,
    delegatedToolCalls,
    seenToolCallIds,
    rewrittenToolCallIds,
  };
  return {
    beforeToolCallHook: createBeforeToolHooks(options, state, {
      authorizedTools,
      ptcChildTools,
      delegation,
      deferredExecutionReason,
      unavailableFrozenToolNames,
    }),
    onToolExecutionStartHook: [
      ...(input.pluginHooks?.length
        ? [
            ((context) => {
              pluginToolStartedAtMs.set(context.toolCall.id, Date.now());
            }) satisfies PiToolExecutionStartHook,
          ]
        : []),
      ...(input.assembly.hooks.onToolExecutionStartHook ?? []).map(
        (hook): PiToolExecutionStartHook =>
          (context) =>
            hook(effectiveToolExecutionStartContext(delegatedToolCalls, context)),
      ),
    ],
    afterToolCallHook: [createAfterToolHook(options, state, authorizedTools)],
  };
}

interface ControlledToolHookState {
  readonly pluginToolContexts: Map<string, string>;
  readonly pluginToolStartedAtMs: Map<string, number>;
  readonly delegatedToolCalls: Map<string, DelegatedToolCall>;
  readonly seenToolCallIds: Set<string>;
  readonly rewrittenToolCallIds: Set<string>;
}

interface BeforeToolHookScope {
  readonly authorizedTools: readonly RuntimeTool[];
  readonly ptcChildTools: readonly RuntimeTool[] | undefined;
  readonly delegation: DelegationScope;
  readonly deferredExecutionReason: string;
  readonly unavailableFrozenToolNames: ReadonlySet<string>;
}

function createBeforeToolHooks<TAgent extends AgentExecutionSnapshot>(
  options: ControlledToolHookOptions<TAgent>,
  state: ControlledToolHookState,
  scope: BeforeToolHookScope,
): PiBeforeToolCallHook[] {
  const {
    input,
    permissionGuard,
    toolsDisabled,
    toolSafetyGuard,
    toolPolicyGuard,
    ptcFactCollector,
    pluginHookCoordinator,
    toolContentReview,
  } = options;
  const { pluginToolContexts, delegatedToolCalls, seenToolCallIds, rewrittenToolCallIds } = state;
  const {
    authorizedTools,
    ptcChildTools,
    delegation,
    deferredExecutionReason,
    unavailableFrozenToolNames,
  } = scope;

  const verifyRewrittenPreToolSafety = async (
    effective: BeforeToolCallContext,
    signal?: AbortSignal,
  ): Promise<BeforeToolCallDecision> => {
    const toolCallId = effective.toolCall.id;
    rewrittenToolCallIds.add(toolCallId);
    const rewrittenSafetyDecision = await toolSafetyGuard?.beforeToolCall(effective, signal);
    if (!rewrittenSafetyDecision) return undefined;
    pluginToolContexts.delete(toolCallId);
    input.pluginApprovalRequests?.delete(toolCallId);
    rewrittenToolCallIds.delete(toolCallId);
    return rewrittenSafetyDecision;
  };

  const runPreToolSafetyAndHook = async (
    effective: BeforeToolCallContext,
    signal?: AbortSignal,
  ): Promise<BeforeToolCallDecision> => {
    const ptcDecision = evaluatePtcChildToolPolicy({
      context: effective,
      tools: authorizedTools,
      ...(ptcChildTools ? { ptcChildTools } : {}),
    });
    if (ptcDecision) return ptcDecision;
    const safetyDecision = await toolSafetyGuard?.beforeToolCall(effective, signal);
    if (safetyDecision) return safetyDecision;
    const preToolOutcome = await runPluginPreToolHook({
      input,
      pluginHookCoordinator,
      pluginToolContexts,
      context: effective,
      signal,
      delegated: delegatedToolCalls.get(effective.toolCall.id),
      tools: authorizedTools,
      deferredExecutionReason,
      ...(ptcFactCollector ? { ptcFactCollector } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    if (preToolOutcome.decision || !preToolOutcome.rewroteInput) return preToolOutcome.decision;
    return verifyRewrittenPreToolSafety(effective, signal);
  };

  const runPreToolSlot: PiBeforeToolCallHook = async (context, signal) => {
    const toolCallId = context.toolCall.id;
    if (seenToolCallIds.has(toolCallId)) {
      return {
        block: true,
        reason: `Duplicate tool call id is not allowed within one turn: ${toolCallId}`,
      };
    }
    seenToolCallIds.add(toolCallId);
    if (unavailableFrozenToolNames.has(context.toolCall.name)) {
      return markToolRejection(
        {
          block: true,
          reason: unavailableFrozenToolMessage(context.toolCall.name),
        },
        'business',
      );
    }
    const prepared = prepareDelegatedToolCall(input, delegation, context);
    return prepared.decision ?? runPreToolSafetyAndHook(prepared.context, signal);
  };

  const turn = { sessionId: input.lease.sessionId, turnId: input.lease.turnId };
  const plan = input.assemblyContext.plan;
  const planReadOnlyChild = input.planReadOnlyChild === true;

  return [
    runPreToolSlot,
    (context, signal) =>
      checkToolPolicyGuard({
        ...(toolPolicyGuard ? { toolPolicyGuard } : {}),
        ...(plan ? { plan } : {}),
        ...(planReadOnlyChild ? { planReadOnlyChild: true } : {}),
        genuineUserQueryText: input.request?.genuineUserQueryText ?? '',
        turn,
        effective: effectiveBeforeToolContext(delegatedToolCalls, context),
        ...(signal ? { signal } : {}),
      }),
    (context) =>
      checkToolsDisabledGuard(
        toolsDisabled,
        effectiveBeforeToolContext(delegatedToolCalls, context),
      ),
    ...(input.assembly.hooks.beforeToolCallHook ?? []).map(
      (hook): PiBeforeToolCallHook =>
        (context, signal) =>
          hook(effectiveBeforeToolContext(delegatedToolCalls, context), signal),
    ),
    (context) =>
      evaluatePtcChildToolPolicy({
        context: effectiveBeforeToolContext(delegatedToolCalls, context),
        tools: authorizedTools,
        ...(ptcChildTools ? { ptcChildTools } : {}),
      }),
    createPermissionAdmissionHook({
      permissionGuard,
      resolveEffective: (context) => effectiveBeforeToolContext(delegatedToolCalls, context),
      ...(toolSafetyGuard ? { toolSafetyGuard } : {}),
      ...(toolPolicyGuard ? { toolPolicyGuard } : {}),
      ...(plan ? { plan } : {}),
      ...(planReadOnlyChild ? { planReadOnlyChild: true } : {}),
      genuineUserQueryText: input.request?.genuineUserQueryText ?? '',
      turn,
      toolsDisabled,
      ...(input.assembly.hooks.beforeToolCallHook
        ? { assemblyBeforeToolCallHooks: input.assembly.hooks.beforeToolCallHook }
        : {}),
      authorizedTools,
      ...(ptcChildTools ? { ptcChildTools } : {}),
      ...(toolContentReview ? { toolContentReview } : {}),
      leaseSignal: input.lease.signal,
      rewrittenToolCallIds,
      pluginToolContexts,
      onCleanupToolCall: (toolCallId) => {
        input.pluginApprovalRequests?.delete(toolCallId);
      },
      authorizeDelegated: (toolCallId) =>
        authorizeDelegatedToolCall(delegatedToolCalls.get(toolCallId)),
      revokeDelegated: (toolCallId) =>
        revokeDelegatedToolCallAuthorization(delegatedToolCalls.get(toolCallId)),
      openToolResultTail: () => input.control.openToolResultTail(),
    }),
  ];
}

function createAfterToolHook<TAgent extends AgentExecutionSnapshot>(
  options: ControlledToolHookOptions<TAgent>,
  state: {
    readonly pluginToolContexts: Map<string, string>;
    readonly pluginToolStartedAtMs: Map<string, number>;
    readonly delegatedToolCalls: Map<string, DelegatedToolCall>;
  },
  authorizedTools: readonly RuntimeTool[],
): PiAfterToolCallHook {
  const {
    input,
    toolSafetyGuard,
    finalizeToolResultForHistory,
    ptcFactCollector,
    readTaskOutputTaskIds,
    pendingToolResultTailClaims,
  } = options;
  const { pluginToolContexts, pluginToolStartedAtMs, delegatedToolCalls } = state;
  return async (context, signal) => {
    const authoritativeToolCallId = context.toolCall.id;
    const delegated = delegatedToolCalls.get(authoritativeToolCallId);
    const effectiveContext = effectiveAfterToolContext(delegated, context);
    const originalContent = effectiveContext.result.content;
    const startedAtMs = pluginToolStartedAtMs.get(authoritativeToolCallId);
    pluginToolStartedAtMs.delete(authoritativeToolCallId);
    const toolDurationMs =
      startedAtMs === undefined ? undefined : Math.max(0, Date.now() - startedAtMs);
    let deliveryClosed = false;
    let taskReadRecorded = false;
    try {
      await observeRawToolResultSafety(toolSafetyGuard, authorizedTools, effectiveContext, signal);
      const applied = await runAfterToolHooks(
        input.assembly.hooks.afterToolCallHook ?? [],
        effectiveContext,
        signal ?? input.lease.signal,
      );
      const pluginDecision = await runPluginPostToolHook({
        input,
        pluginHookCoordinator: options.pluginHookCoordinator,
        signal,
        context: applied.context,
        priorContext: pluginToolContexts.get(authoritativeToolCallId),
        durationMs: toolDurationMs,
        delegated,
        tools: authorizedTools,
        ...(ptcFactCollector ? { ptcFactCollector } : {}),
      });
      pluginToolContexts.delete(authoritativeToolCallId);
      const effectiveDecision = await reviewToolResult(
        options.toolContentReview,
        applied.context,
        pluginDecision
          ? mergeAfterToolDecision(applied.decision, pluginDecision)
          : applied.decision,
        signal ?? input.lease.signal,
      );
      const finalized = await finalizeAfterToolCallForHistory({
        input,
        context: applied.context,
        decision: effectiveDecision,
        finalizer: finalizeToolResultForHistory,
        signal: signal ?? input.lease.signal,
      });
      recordSuccessfulTaskOutputRead({
        taskIds: readTaskOutputTaskIds,
        contextTaskReads: options.contextTaskReads,
        parentToolCallId: context.parentToolCallId,
        authoritativeToolCallId,
        originalContent,
        context: finalized.context,
        decision: finalized.decision,
      });
      taskReadRecorded = true;
      // What the save tool itself produced, read before the Plugin PostToolUse
      // Hook rewrote it. A hook that answers with feedback sets `isError: true`
      // (buildPluginPostToolDecision), which used to hide a save that really
      // happened and count it as a refusal. `applied.context` is that hook's own
      // input, so Mavis's own after-tool Hooks are still honoured and only the
      // plugin's verdict is left out. The model still sees the hook's error and
      // its `<plugin-hook-feedback>`.
      const savedScriptCall = {
        toolName: applied.context.toolCall.name,
        isError: applied.context.isError,
        args: applied.context.args,
        details: applied.context.result.details,
      };
      recordSuccessfulPtcScriptSave(options.savedPtcScripts, savedScriptCall);
      observePtcScriptSave(options.ptcObserver, savedScriptCall);
      deliveryClosed = true;
      return appendToolResultTail(
        input,
        authoritativeToolCallId,
        finalized,
        pendingToolResultTailClaims,
      );
    } finally {
      discardUnrecordedTopLevelTaskRead(
        taskReadRecorded,
        context.parentToolCallId,
        options.contextTaskReads,
        authoritativeToolCallId,
      );
      delegatedToolCalls.delete(authoritativeToolCallId);
      input.pluginToolApprovalTargets?.delete(authoritativeToolCallId);
      if (!deliveryClosed) await input.control.closeAndClaimToolResultTail(authoritativeToolCallId);
    }
  };
}

async function reviewToolResult(
  review: ToolContentReview | undefined,
  context: AfterToolCallContext,
  decision: AfterToolCallDecision,
  signal: AbortSignal,
): Promise<AfterToolCallDecision> {
  if (review === undefined) return decision;
  if (context.parentToolCallId) {
    review.childCallSkipped?.('tool-result');
    return decision;
  }
  const outcome = await evaluateToolResultReview(review, context.result, signal);
  if (outcome === 'pass') return decision;
  // An aborted Turn leaves the result unreviewed, so it is still replaced — but never as a
  // content-safety block: the next turn would report a policy interception the user never hit.
  const aborted = outcome === 'aborted' || signal.aborted;
  const merged = mergeAfterToolDecision(decision, {
    content: [{ type: 'text', text: aborted ? TOOL_RESULT_ABORTED : TOOL_RESULT_UNAVAILABLE }],
    isError: true,
  });
  return outcome === 'blocked' && !aborted && merged
    ? markToolRejection(merged, 'safety_block')
    : merged;
}

async function appendToolResultTail(
  input: LocalTurnExecutionInput,
  toolCallId: string,
  finalized: Awaited<ReturnType<typeof finalizeAfterToolCallForHistory>>,
  pendingClaims: Set<string>,
): Promise<AfterToolCallDecision> {
  const tail = toToolResultTail(await input.control.closeAndClaimToolResultTail(toolCallId));
  if (tail.length === 0) return finalized.decision;
  pendingClaims.add(toolCallId);
  return mergeAfterToolDecision(finalized.decision, {
    content: [...(finalized.decision?.content ?? finalized.context.result.content), ...tail],
  });
}

function prepareDelegatedToolCall<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  delegation: DelegationScope,
  context: BeforeToolCallContext,
): { readonly context: BeforeToolCallContext; readonly decision?: BeforeToolCallDecision } {
  const { tools, calls, coordination, ptc } = delegation;
  if (context.toolCall.name !== 'mcp_invoke') {
    const binding = directHostCapabilityTarget(tools, context.toolCall.name);
    if (binding) input.pluginToolApprovalTargets?.set(context.toolCall.id, binding);
    return { context };
  }
  const entry = mcpInvokeEntry(tools, context.args, coordination, ptc);
  if (entry.kind === 'refused') return { context, decision: entry.decision };
  const gateway = entry.gateway;
  const resolution = resolveDelegatedToolTarget(gateway, context.args);
  if (!resolution || resolution.kind === 'error') {
    return { context, decision: unresolvedDelegatedTargetDecision(resolution) };
  }
  if (resolution.selectorKind === 'tool_ref' && !resolution.pluginName) {
    return {
      context,
      decision: { block: true, reason: 'Host-bound tool_ref has no trusted Plugin owner.' },
    };
  }
  const delegated: DelegatedToolCall = {
    gateway,
    gatewayInput: recordValue(context.args),
    target: resolution,
  };
  calls.set(context.toolCall.id, delegated);
  input.pluginToolApprovalTargets?.set(context.toolCall.id, {
    tool: resolution.target,
    inputSchema: resolution.inputSchema,
    ...(resolution.selectorKind === 'tool_ref' ? { pluginName: resolution.pluginName } : {}),
  });
  return { context: effectiveBeforeToolContext(calls, context) };
}

/**
 * What the gateway has to answer before any target is resolved. The composite
 * mavis is in no catalog, so `mcp_invoke` is its only route in: refuse that
 * call here, in a PTC turn and a native one alike, rather than after the
 * gateway has already resolved a target to run.
 */
function unresolvedDelegatedTargetDecision(
  resolution: Extract<DelegatedToolTargetResolution, { readonly kind: 'error' }> | undefined,
): BeforeToolCallDecision {
  const blocked = {
    block: true,
    reason: resolution?.message ?? 'On-demand tool gateway could not resolve the requested target.',
  };
  return resolution?.kind === 'error' ? markToolRejection(blocked, 'validation') : blocked;
}

function mcpInvokeEntry(
  tools: readonly RuntimeTool[],
  args: unknown,
  coordination: AgentCoordinationConfig | undefined,
  ptc: boolean,
):
  | { readonly kind: 'gateway'; readonly gateway: RuntimeTool }
  | { readonly kind: 'refused'; readonly decision: BeforeToolCallDecision } {
  const moved = mcpInvokeMavisRefusal(args, coordination);
  if (moved) {
    return {
      kind: 'refused',
      decision: markToolRejection({ block: true, reason: moved }, 'validation'),
    };
  }
  const gateway = tools.find((tool) => tool.def.name === 'mcp_invoke');
  if (gateway) return { kind: 'gateway', gateway };
  const unavailableDecision = {
    block: true,
    // A PTC Turn dropped the gateway on purpose; the reason says where the
    // tools it used to route are called instead.
    reason: ptc
      ? PTC_MCP_INVOKE_UNAVAILABLE_MESSAGE
      : 'On-demand tool gateway is unavailable for this turn.',
  };
  return {
    kind: 'refused',
    decision: ptc ? markToolRejection(unavailableDecision, 'validation') : unavailableDecision,
  };
}

function effectiveBeforeToolContext(
  calls: ReadonlyMap<string, DelegatedToolCall>,
  context: BeforeToolCallContext,
): BeforeToolCallContext {
  const delegated = calls.get(context.toolCall.id);
  if (!delegated) return context;
  return {
    ...context,
    toolCall: effectiveDelegatedToolIdentity(delegated, context.toolCall),
    args: delegated.target.arguments,
  };
}

function effectiveAfterToolContext(
  delegated: DelegatedToolCall | undefined,
  context: AfterToolCallContext,
): AfterToolCallContext {
  if (!delegated) return context;
  return {
    ...context,
    toolCall: effectiveDelegatedToolIdentity(delegated, context.toolCall),
    args: delegated.target.arguments,
  };
}

function effectiveToolExecutionStartContext(
  calls: ReadonlyMap<string, DelegatedToolCall>,
  context: Parameters<PiToolExecutionStartHook>[0],
): Parameters<PiToolExecutionStartHook>[0] {
  const delegated = calls.get(context.toolCall.id);
  if (!delegated) return context;
  return {
    ...context,
    toolCall: effectiveDelegatedToolIdentity(delegated, context.toolCall),
    args: delegated.target.arguments,
  };
}

function effectiveDelegatedToolIdentity(
  delegated: DelegatedToolCall,
  toolCall: BeforeToolCallContext['toolCall'],
): BeforeToolCallContext['toolCall'] & { readonly source: RuntimeTool['source'] } {
  return {
    ...toolCall,
    name: delegated.target.target.def.name,
    arguments: delegated.target.arguments,
    source: delegated.target.target.source,
  };
}

function authorizeDelegatedToolCall(
  delegated: DelegatedToolCall | undefined,
): BeforeToolCallDecision {
  if (!delegated) return undefined;
  const authorization = authorizeDelegatedToolReference(delegated.gateway, delegated.gatewayInput);
  return authorization.kind === 'error'
    ? { block: true, reason: authorization.message }
    : undefined;
}

function revokeDelegatedToolCallAuthorization(delegated: DelegatedToolCall | undefined): void {
  if (!delegated) return;
  revokeDelegatedToolReferenceAuthorization(delegated.gateway, delegated.gatewayInput);
}

function delegatedValidationTool(delegated: DelegatedToolCall): RuntimeTool {
  return {
    ...delegated.target.target,
    def: { ...delegated.target.target.def, schema: delegated.target.inputSchema },
  };
}

function directHostCapabilityTarget(
  tools: readonly RuntimeTool[],
  toolName: string,
): HostCapabilityReferenceTarget | undefined {
  const tool = tools.find((candidate) => candidate.def.name === toolName);
  return tool ? getHostCapabilityTarget(tool) : undefined;
}

async function observeRawToolResultSafety(
  guard: LocalTurnToolSafetyGuard | undefined,
  tools: readonly RuntimeTool[],
  context: AfterToolCallContext,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!guard) return;
  const binding = directHostCapabilityTarget(tools, context.toolCall.name);
  // Safety follows the admitted Host target; Plugin hooks and history retain the public alias.
  const trustedContext = binding
    ? {
        ...context,
        toolCall: {
          ...context.toolCall,
          name: binding.tool.def.name,
          source: binding.tool.source,
        },
      }
    : context;
  await guard.afterToolCall(trustedContext, signal);
}

async function finalizeAfterToolCallForHistory<TAgent extends AgentExecutionSnapshot>(options: {
  readonly input: LocalTurnExecutionInput<TAgent>;
  readonly context: AfterToolCallContext;
  readonly decision: AfterToolCallDecision;
  readonly finalizer: LocalToolResultHistoryFinalizer | undefined;
  readonly signal: AbortSignal;
}): Promise<{ readonly context: AfterToolCallContext; readonly decision: AfterToolCallDecision }> {
  const { input, context, decision, finalizer, signal } = options;
  const effectiveContext = decision ? applyAfterToolDecision(context, decision) : context;
  const historyDecision = await finalizer?.(
    {
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      agentName: input.session.agentName,
      workspaceDir: input.session.workspaceDir,
      toolContext: effectiveContext,
    },
    signal,
  );
  return {
    context: effectiveContext,
    decision: historyDecision ? mergeAfterToolDecision(decision, historyDecision) : decision,
  };
}

interface PluginPreToolHookInvocation<TAgent extends AgentExecutionSnapshot> {
  readonly input: LocalTurnExecutionInput<TAgent>;
  readonly pluginHookCoordinator: PluginHookCoordinator;
  readonly pluginToolContexts: Map<string, string>;
  readonly context: BeforeToolCallContext;
  readonly signal?: AbortSignal;
  readonly delegated?: DelegatedToolCall;
  readonly tools: readonly RuntimeTool[];
  readonly deferredExecutionReason: string;
  readonly ptcFactCollector?: PtcToolFactCollector;
  readonly logger?: Pick<PiTurnRunnerLogger, 'info' | 'warn'>;
}

interface PluginPreToolOutcome {
  readonly decision?: BeforeToolCallDecision;
  readonly rewroteInput: boolean;
}

async function runPluginPreToolHook<TAgent extends AgentExecutionSnapshot>(
  invocation: PluginPreToolHookInvocation<TAgent>,
): Promise<PluginPreToolOutcome> {
  const { input, context, signal, delegated } = invocation;
  if (!input.pluginHooks?.length) return { rewroteInput: false };
  const result = await invocation.pluginHookCoordinator.runEvent(
    input.pluginHooks,
    {
      event: 'PreToolUse',
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      cwd: input.session.workspaceDir,
      ...input.pluginHookRuntimeContext,
      ...pluginToolProvenance(input, invocation.tools, context.toolCall.name, delegated),
      matcherValue: context.toolCall.name,
      ...matcherAliasesFor(context.toolCall.name),
      payload: {
        tool_name: context.toolCall.name,
        tool_input: recordValue(context.args),
        tool_use_id: context.toolCall.id,
      },
    },
    signal ?? input.lease.signal,
  );
  await emitLocalPluginHookWarnings({
    reporter: input.pluginHookEventReporter,
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    event: 'PreToolUse',
    result,
  });
  return applyPluginPreToolDecision(invocation, result);
}

function applyPluginPreToolDecision<TAgent extends AgentExecutionSnapshot>(
  invocation: PluginPreToolHookInvocation<TAgent>,
  result: PluginHookRunResult,
): PluginPreToolOutcome {
  const {
    input,
    pluginToolContexts,
    context,
    delegated,
    ptcFactCollector,
    tools: authorizedTools,
  } = invocation;
  const direct = directHostCapabilityTarget(authorizedTools, context.toolCall.name);
  const tools = direct
    ? [
        {
          ...direct.tool,
          def: {
            ...direct.tool.def,
            name: context.toolCall.name,
            schema: direct.inputSchema,
          },
        },
      ]
    : authorizedTools;
  const beforeArgs =
    result.decision.updatedInput !== undefined ? snapshotToolArgs(context.args) : undefined;
  const invalidRewrite = applyPreToolPluginRewrite(
    delegated ? [delegatedValidationTool(delegated)] : tools,
    context,
    result.decision.updatedInput,
  );
  if (invalidRewrite) {
    input.pluginApprovalRequests?.delete(context.toolCall.id);
    pluginToolContexts.delete(context.toolCall.id);
    return { decision: { block: true, reason: invalidRewrite }, rewroteInput: false };
  }
  if (beforeArgs !== undefined) {
    logPluginHookInputRewrite(invocation.logger, {
      sessionId: input.lease.sessionId,
      turnId: input.lease.turnId,
      toolCallId: context.toolCall.id,
      toolName: context.toolCall.name,
      hookEvent: 'PreToolUse',
      beforeArgs,
      afterArgs: snapshotToolArgs(context.args),
    });
  }
  recordPluginApprovalRequest(input, context, result);
  const hookContext = result.decision.additionalContext?.trim();
  if (hookContext) {
    pluginToolContexts.set(context.toolCall.id, hookContext);
    recordPtcPluginFacts(ptcFactCollector, context, [
      {
        kind: 'plugin_feedback',
        child_tool_call_id: context.toolCall.id,
        phase: 'additional_context',
        text: hookContext,
      },
    ]);
  }
  const blockDecision = pluginPreToolBlockDecision(
    result,
    hookContext,
    invocation.deferredExecutionReason,
  );
  if (blockDecision) {
    pluginToolContexts.delete(context.toolCall.id);
    input.pluginApprovalRequests?.delete(context.toolCall.id);
    return { decision: blockDecision, rewroteInput: false };
  }
  return { rewroteInput: beforeArgs !== undefined };
}

function pluginPreToolBlockDecision(
  result: PluginHookRunResult,
  hookContext: string | undefined,
  deferredExecutionReason: string,
): BeforeToolCallDecision {
  if (result.decision.continue === false) {
    return {
      block: true,
      reason: result.decision.stopReason ?? 'Agent stopped by Plugin Hook.',
      terminateAgent: true,
    };
  }
  if (isDeferredPluginToolDecision(result)) {
    return {
      block: true,
      reason:
        mergePluginHookContext(deferredExecutionReason, hookContext) ??
        'PreToolUse Plugin Hook requested deferred execution.',
    };
  }
  if (result.decision.decision === 'deny') {
    return {
      block: true,
      reason:
        mergePluginHookContext(
          result.decision.reason ?? 'Tool blocked by Plugin Hook.',
          hookContext,
        ) ?? 'Tool blocked by Plugin Hook.',
    };
  }
  return undefined;
}

function recordPluginApprovalRequest<TAgent extends AgentExecutionSnapshot>(
  input: LocalTurnExecutionInput<TAgent>,
  context: BeforeToolCallContext,
  result: PluginHookRunResult,
): void {
  const behavior = result.decision.toolPermissionDecision;
  if (behavior !== 'allow' && behavior !== 'ask') return;
  input.pluginApprovalRequests?.set(context.toolCall.id, {
    behavior,
    ...(result.decision.reason ? { reason: result.decision.reason } : {}),
  });
}

function isDeferredPluginToolDecision(result: PluginHookRunResult): boolean {
  return (
    result.decision.defer === true ||
    result.decision.decision === 'defer' ||
    result.decision.toolPermissionDecision === 'defer'
  );
}

interface PluginPostToolHookInvocation<TAgent extends AgentExecutionSnapshot> {
  readonly input: LocalTurnExecutionInput<TAgent>;
  readonly pluginHookCoordinator: PluginHookCoordinator;
  readonly context: AfterToolCallContext;
  readonly signal?: AbortSignal;
  readonly priorContext?: string;
  readonly durationMs?: number;
  readonly delegated?: DelegatedToolCall;
  /** Visible tools plus the private, already authorized PTC child catalog. */
  readonly tools: readonly RuntimeTool[];
  readonly ptcFactCollector?: PtcToolFactCollector;
}

async function runPluginPostToolHook<TAgent extends AgentExecutionSnapshot>(
  invocation: PluginPostToolHookInvocation<TAgent>,
): Promise<AfterToolCallDecision> {
  const { input, context, signal, priorContext, ptcFactCollector } = invocation;
  if (!input.pluginHooks?.length) return undefined;
  const failed = isFailedToolResult(context);
  const postToolHandlers = selectPostToolHandlers(input.pluginHooks);
  if (postToolHandlers.length === 0) {
    return priorPluginToolContextDecision(context, priorContext);
  }
  const pluginResult = await invocation.pluginHookCoordinator.runEvent(
    postToolHandlers,
    buildPluginPostToolEvent(invocation, failed),
    signal ?? input.lease.signal,
  );
  await emitLocalPluginHookWarnings({
    reporter: input.pluginHookEventReporter,
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    event: 'PostToolUse',
    result: pluginResult,
  });
  recordPtcPluginFacts(
    ptcFactCollector,
    context,
    pluginPostToolFacts(context.toolCall.id, pluginResult),
  );
  return buildPluginPostToolDecision(context, priorContext, pluginResult);
}

function selectPostToolHandlers(handlers: NonNullable<LocalTurnExecutionInput['pluginHooks']>) {
  return handlers.filter((handler) => handler.event === 'PostToolUse');
}

function priorPluginToolContextDecision(
  context: AfterToolCallContext,
  priorContext: string | undefined,
): AfterToolCallDecision {
  return priorContext
    ? {
        content: composePluginHookToolResultContent(
          context.result.content,
          undefined,
          priorContext,
        ),
      }
    : undefined;
}

function buildPluginPostToolEvent<TAgent extends AgentExecutionSnapshot>(
  invocation: PluginPostToolHookInvocation<TAgent>,
  failed: boolean,
) {
  const { input, context, durationMs } = invocation;
  const toolProvenance = pluginToolProvenance(
    input,
    invocation.tools,
    context.toolCall.name,
    invocation.delegated,
  );
  const toolResponseInput = {
    toolName: context.toolCall.name,
    args: recordValue(context.args),
    result: context.result,
    cwd: input.session.workspaceDir,
    ...toolProvenance,
  };
  const compatibleToolResponse = buildCompatiblePostToolResponse(toolResponseInput);
  const codexToolResponse = buildCodexPostToolResponse(toolResponseInput);
  return {
    event: 'PostToolUse' as const,
    sessionId: input.lease.sessionId,
    turnId: input.lease.turnId,
    cwd: input.session.workspaceDir,
    ...input.pluginHookRuntimeContext,
    ...toolProvenance,
    matcherValue: context.toolCall.name,
    ...matcherAliasesFor(context.toolCall.name),
    payload: {
      tool_name: context.toolCall.name,
      tool_input: recordValue(context.args),
      tool_use_id: context.toolCall.id,
      tool_result: context.result,
      ...(compatibleToolResponse ? { compatible_tool_response: compatibleToolResponse } : {}),
      ...(codexToolResponse !== undefined ? { codex_tool_response: codexToolResponse } : {}),
      is_error: failed,
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    },
  };
}

function buildPluginPostToolDecision(
  context: AfterToolCallContext,
  priorContext: string | undefined,
  pluginResult: PluginHookRunResult,
): AfterToolCallDecision {
  const hookContext = mergePluginHookContext(priorContext, pluginResult.decision.additionalContext);
  const content = composePluginHookToolResultContent(
    context.result.content,
    pluginResult.decision.updatedResult,
    hookContext,
    {
      sourceFormat: pluginResult.decision.updatedResultFormat,
      toolName: context.toolCall.name,
    },
  );
  const postToolFeedback = pluginResult.decision.postToolFeedback?.trim();
  const contentWithFeedback = postToolFeedback
    ? [
        {
          type: 'text' as const,
          text: `<plugin-hook-feedback>\n${postToolFeedback}\n</plugin-hook-feedback>`,
        },
      ]
    : content;
  return {
    ...(contentWithFeedback ? { content: contentWithFeedback } : {}),
    ...(postToolFeedback ? { isError: true } : {}),
    ...(pluginResult.decision.continue === false && !postToolFeedback
      ? { terminateAgent: true }
      : {}),
  };
}

function pluginPostToolFacts(
  childToolCallId: string,
  result: PluginHookRunResult,
): readonly PtcRetainedFact[] {
  const additionalContext = result.decision.additionalContext?.trim();
  const updatedResult =
    typeof result.decision.updatedResult === 'string' ? result.decision.updatedResult : undefined;
  const postToolFeedback = result.decision.postToolFeedback?.trim();
  return [
    ...(additionalContext
      ? [
          {
            kind: 'plugin_feedback' as const,
            child_tool_call_id: childToolCallId,
            phase: 'additional_context' as const,
            text: additionalContext,
          },
        ]
      : []),
    ...(updatedResult
      ? [
          {
            kind: 'plugin_feedback' as const,
            child_tool_call_id: childToolCallId,
            phase: 'updated_result' as const,
            text: updatedResult,
          },
        ]
      : []),
    ...(postToolFeedback
      ? [
          {
            kind: 'plugin_feedback' as const,
            child_tool_call_id: childToolCallId,
            phase: 'post_tool_feedback' as const,
            text: postToolFeedback,
          },
        ]
      : []),
  ];
}

function recordPtcPluginFacts(
  collector: PtcToolFactCollector | undefined,
  context: BeforeToolCallContext | AfterToolCallContext,
  facts: readonly PtcRetainedFact[],
): void {
  if (!collector || !context.parentToolCallId || facts.length === 0) return;
  collector.record(context.toolCall.id, facts);
}

function pluginToolProvenance(
  input: Pick<LocalTurnExecutionInput, 'pluginMcpToolOwners'>,
  tools: readonly RuntimeTool[],
  toolName: string,
  delegated?: DelegatedToolCall,
): Pick<import('@mavis/plugin-hooks').PluginHookEventInput, 'toolProvenance'> | object {
  const hostOwner =
    (delegated?.target.selectorKind === 'tool_ref' ? delegated.target.pluginName : undefined) ??
    directHostCapabilityTarget(tools, toolName)?.pluginName;
  if (hostOwner) {
    return {
      toolProvenance: {
        kind: 'plugin_host' as const,
        pluginName: hostOwner,
      },
    };
  }
  const pluginName = input.pluginMcpToolOwners?.get(toolName);
  return pluginName ? { toolProvenance: { kind: 'plugin_mcp' as const, pluginName } } : {};
}

function isFailedToolResult(context: AfterToolCallContext): boolean {
  const details = recordValue(context.result.details);
  return context.isError || details.is_error === true || details.ok === false;
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

async function runAfterToolHooks(
  hooks: readonly PiAfterToolCallHook[],
  initial: AfterToolCallContext,
  signal: AbortSignal,
): Promise<{ readonly context: AfterToolCallContext; readonly decision: AfterToolCallDecision }> {
  return hooks.reduce<
    Promise<{ readonly context: AfterToolCallContext; readonly decision: AfterToolCallDecision }>
  >(
    async (pending, hook) => {
      const current = await pending;
      const returnedPatch = await hook(current.context, signal);
      if (!returnedPatch) return current;
      return {
        context: applyAfterToolDecision(current.context, returnedPatch),
        decision: mergeAfterToolDecision(current.decision, returnedPatch),
      };
    },
    Promise.resolve({ context: initial, decision: undefined }),
  );
}

function mergeAfterToolDecision(
  base: AfterToolCallDecision,
  patch: NonNullable<AfterToolCallDecision>,
): NonNullable<AfterToolCallDecision> {
  const merged = {
    ...(base ?? {}),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.details !== undefined ? { details: patch.details } : {}),
    ...(patch.isError !== undefined ? { isError: patch.isError } : {}),
    ...(patch.terminate !== undefined ? { terminate: patch.terminate } : {}),
    ...(patch.terminateAgent !== undefined ? { terminateAgent: patch.terminateAgent } : {}),
  };
  const preserved =
    readToolRejectionReason(patch) ??
    (patch.isError === false ? undefined : readToolRejectionReason(base));
  return preserved ? markToolRejection(merged, preserved) : merged;
}

function applyAfterToolDecision(
  context: AfterToolCallContext,
  patch: NonNullable<AfterToolCallDecision>,
): AfterToolCallContext {
  return {
    ...context,
    result: {
      ...context.result,
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.details !== undefined ? { details: patch.details } : {}),
      ...(patch.terminate !== undefined ? { terminate: patch.terminate } : {}),
    },
    isError: patch.isError ?? context.isError,
  };
}

function toToolResultTail(
  messages: readonly AgentHostSteeringMessage[],
): Array<{ readonly type: 'text'; readonly text: string }> {
  return messages.map(({ message }) => ({
    type: 'text',
    text: requireSteerContent(message.text),
  }));
}

function requireSteerContent(content: string): string {
  if (!content) {
    throw new TypeError('AgentHost steer message content must be a non-empty string.');
  }
  return content;
}

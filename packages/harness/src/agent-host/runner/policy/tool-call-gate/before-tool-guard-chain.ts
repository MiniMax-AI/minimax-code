import type { PiBeforeToolCallHook } from '@mavis/agent-core/pi-turn-runner';
import { markToolRejection, type RuntimeTool } from '@mavis/agent-core/tools';

import {
  evaluateToolArgsReview,
  TOOL_CALL_ABORTED,
  TOOL_CALL_NOT_EXECUTED,
  type ToolContentReview,
  type ToolContentReviewOutcome,
} from '../../../safety/tool-stage-review.js';
import type { LocalTurnToolPolicyGuard } from '../../contracts.js';
import { evaluatePtcChildToolPolicy } from '../local-turn-tool-ptc-policy.js';
import {
  clearPermissionHookRewriteTracking,
  detectPermissionHookInputRewrite,
  snapshotToolArgs,
} from './hook-input-rewrite.js';

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];
type BeforeToolCallDecision = Awaited<ReturnType<PiBeforeToolCallHook>>;

interface ToolSafetyBeforeCallGuard {
  readonly beforeToolCall: PiBeforeToolCallHook;
}

export interface PolicyGuardCheckInput {
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  readonly plan?: Parameters<LocalTurnToolPolicyGuard['beforeToolCall']>[0]['plan'];
  readonly planReadOnlyChild?: boolean;
  readonly genuineUserQueryText: string;
  readonly turn: { readonly sessionId: string; readonly turnId: string };
  readonly effective: BeforeToolCallContext;
  readonly signal?: AbortSignal;
}

export function checkToolPolicyGuard(
  input: PolicyGuardCheckInput,
): ReturnType<PiBeforeToolCallHook> {
  return input.toolPolicyGuard?.beforeToolCall({
    ...(input.plan ? { plan: input.plan } : {}),
    ...(input.planReadOnlyChild ? { planReadOnlyChild: true } : {}),
    genuineUserQueryText: input.genuineUserQueryText,
    turn: input.turn,
    toolContext: input.effective,
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export function checkToolsDisabledGuard(
  toolsDisabled: boolean,
  effective: BeforeToolCallContext,
): BeforeToolCallDecision {
  return toolsDisabled
    ? {
        block: true,
        reason: `Local runtime tool execution is disabled: ${effective.toolCall.name}`,
      }
    : undefined;
}

interface PostPermissionRewriteGuardInput {
  readonly effective: BeforeToolCallContext;
  readonly signal?: AbortSignal;
  readonly toolSafetyGuard?: ToolSafetyBeforeCallGuard;
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  readonly plan?: Parameters<LocalTurnToolPolicyGuard['beforeToolCall']>[0]['plan'];
  readonly planReadOnlyChild?: boolean;
  readonly genuineUserQueryText: string;
  readonly turn: { readonly sessionId: string; readonly turnId: string };
  readonly toolsDisabled: boolean;
  readonly assemblyBeforeToolCallHooks?: readonly PiBeforeToolCallHook[];
}

/**
 * Reruns pre-permission safety, policy, tool-disable and assembly before-tool
 * guards on arguments rewritten by a `PermissionRequest` Hook. Deliberately
 * excludes Plugin `PreToolUse` hooks to prevent recursive subprocess invocation.
 *
 * `assemblyBeforeToolCallHooks` must remain idempotent, pure-guard checks
 * because a `PermissionRequest` input rewrite invokes them a second time for
 * the same tool call.
 */
async function rerunPrePermissionGuardsAfterRewrite(
  input: PostPermissionRewriteGuardInput,
): Promise<BeforeToolCallDecision> {
  const { effective, signal, toolSafetyGuard, toolsDisabled, assemblyBeforeToolCallHooks } = input;

  const safetyDecision = await toolSafetyGuard?.beforeToolCall(effective, signal);
  if (safetyDecision) return safetyDecision;

  const policyDecision = await checkToolPolicyGuard(input);
  if (policyDecision) return policyDecision;

  const disabledDecision = checkToolsDisabledGuard(toolsDisabled, effective);
  if (disabledDecision) return disabledDecision;

  for (const hook of assemblyBeforeToolCallHooks ?? []) {
    const hookDecision = await hook(effective, signal);
    if (hookDecision) return hookDecision;
  }

  return undefined;
}

export interface PermissionAdmissionStepOptions {
  readonly permissionGuard: PiBeforeToolCallHook;
  readonly resolveEffective: (context: BeforeToolCallContext) => BeforeToolCallContext;
  readonly toolSafetyGuard?: ToolSafetyBeforeCallGuard;
  readonly toolPolicyGuard?: LocalTurnToolPolicyGuard;
  readonly plan?: Parameters<LocalTurnToolPolicyGuard['beforeToolCall']>[0]['plan'];
  readonly planReadOnlyChild?: boolean;
  readonly genuineUserQueryText: string;
  readonly turn: { readonly sessionId: string; readonly turnId: string };
  readonly toolsDisabled: boolean;
  /** Must remain idempotent / pure-guard checks because `PermissionRequest` rewrites rerun them. */
  readonly assemblyBeforeToolCallHooks?: readonly PiBeforeToolCallHook[];
  readonly authorizedTools: readonly RuntimeTool[];
  readonly ptcChildTools?: readonly RuntimeTool[];
  readonly toolContentReview?: ToolContentReview;
  readonly leaseSignal: AbortSignal;
  readonly rewrittenToolCallIds: Set<string>;
  readonly pluginToolContexts: Map<string, string>;
  readonly onCleanupToolCall: (toolCallId: string) => void;
  readonly authorizeDelegated: (toolCallId: string) => BeforeToolCallDecision;
  readonly revokeDelegated: (toolCallId: string) => void;
  readonly openToolResultTail: () => boolean | Promise<boolean>;
}

/**
 * Why a reviewed call did not run. An aborted Turn never reached a safety verdict, so it must
 * not be reported to the next turn as a content-safety block.
 */
function blockedToolArgsDecision(
  outcome: ToolContentReviewOutcome,
  signal: AbortSignal,
): { block: true; reason: string } {
  if (outcome === 'aborted' || signal.aborted) return { block: true, reason: TOOL_CALL_ABORTED };
  const blockedArgs: { block: true; reason: string } = {
    block: true,
    reason: TOOL_CALL_NOT_EXECUTED,
  };
  return outcome === 'blocked' ? markToolRejection(blockedArgs, 'safety_block') : blockedArgs;
}

/**
 * Final pre-execution admission slot: runs the permission gate, reruns
 * pre-permission guards whenever `PermissionRequest` rewrote `args`, enforces
 * PTC child policy and content-safety review (including rewritten PTC children),
 * then authorizes delegated calls and opens the result-tail seam.
 */
export function createPermissionAdmissionHook(
  options: PermissionAdmissionStepOptions,
): PiBeforeToolCallHook {
  return async (context, signal) => {
    const toolCallId = context.toolCall.id;
    const effective = options.resolveEffective(context);
    const argsBeforePermission = snapshotToolArgs(effective.args);
    try {
      const decision = await options.permissionGuard(effective, signal);
      if (decision) return decision;
      const rerunDecision = await rerunIfPermissionRewrote(options, {
        toolCallId,
        effective,
        argsBeforePermission,
        ...(signal ? { signal } : {}),
      });
      if (rerunDecision) return rerunDecision;
      return admitVerifiedCall(options, toolCallId, effective, signal);
    } finally {
      clearPermissionHookRewriteTracking(effective);
      options.onCleanupToolCall(toolCallId);
      options.rewrittenToolCallIds.delete(toolCallId);
    }
  };
}

async function rerunIfPermissionRewrote(
  options: PermissionAdmissionStepOptions,
  call: {
    readonly toolCallId: string;
    readonly effective: BeforeToolCallContext;
    readonly argsBeforePermission: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  },
): Promise<BeforeToolCallDecision> {
  const { toolCallId, effective, argsBeforePermission, signal } = call;
  if (!detectPermissionHookInputRewrite(effective, argsBeforePermission)) return undefined;
  options.rewrittenToolCallIds.add(toolCallId);
  const rerunDecision = await rerunPrePermissionGuardsAfterRewrite({
    effective,
    ...(signal ? { signal } : {}),
    ...(options.toolSafetyGuard ? { toolSafetyGuard: options.toolSafetyGuard } : {}),
    ...(options.toolPolicyGuard ? { toolPolicyGuard: options.toolPolicyGuard } : {}),
    ...(options.plan ? { plan: options.plan } : {}),
    ...(options.planReadOnlyChild ? { planReadOnlyChild: true } : {}),
    genuineUserQueryText: options.genuineUserQueryText,
    turn: options.turn,
    toolsDisabled: options.toolsDisabled,
    ...(options.assemblyBeforeToolCallHooks
      ? { assemblyBeforeToolCallHooks: options.assemblyBeforeToolCallHooks }
      : {}),
  });
  if (rerunDecision) options.pluginToolContexts.delete(toolCallId);
  return rerunDecision;
}

async function admitVerifiedCall(
  options: PermissionAdmissionStepOptions,
  toolCallId: string,
  effective: BeforeToolCallContext,
  signal?: AbortSignal,
): Promise<BeforeToolCallDecision> {
  const ptcDecision = evaluatePtcChildToolPolicy({
    context: effective,
    tools: options.authorizedTools,
    ...(options.ptcChildTools ? { ptcChildTools: options.ptcChildTools } : {}),
  });
  if (ptcDecision) return ptcDecision;
  const reviewSignal = signal ?? options.leaseSignal;
  const argsReview = await evaluateToolArgsReview(
    options.toolContentReview,
    effective,
    reviewSignal,
    options.rewrittenToolCallIds.has(toolCallId),
  );
  if (argsReview !== 'pass') return blockedToolArgsDecision(argsReview, reviewSignal);
  const authorization = options.authorizeDelegated(toolCallId);
  if (authorization) return authorization;
  if (await options.openToolResultTail()) return undefined;
  options.revokeDelegated(toolCallId);
  return { block: true, reason: 'Tool-result delivery seam is closed.' };
}

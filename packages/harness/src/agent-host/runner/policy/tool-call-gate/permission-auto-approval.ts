import type { PluginHookPermissionUpdate } from '@mavis/plugin-hooks';

import type { LocalTurnPermissionDecision } from '../../permission-decision-contract.js';
import type { PermissionToolRequest } from './permission-tool-request.js';

export interface PreToolPermissionRequest {
  readonly behavior: 'allow' | 'ask';
  readonly reason?: string;
}

export interface PluginPermissionDecision {
  readonly behavior: 'allow' | 'deny' | 'abstain';
  readonly autoApproval?: 'ordinary_only' | 'any_prompt';
  readonly terminateAgent?: boolean;
  readonly reason?: string;
  readonly updatedInput?: Readonly<Record<string, unknown>>;
  readonly updatedPermissions?: readonly PluginHookPermissionUpdate[];
}

type AskPermissionDecision = Extract<LocalTurnPermissionDecision, { readonly behavior: 'ask' }>;

/**
 * Allows `PreToolUse` `allow` to skip confirmation only for ordinary fallback
 * prompts outside mandatory side-session or human-only confirmation.
 */
export function preToolHookAllowsWithoutApproval(
  preToolPermission: PreToolPermissionRequest | undefined,
  decision: AskPermissionDecision,
  sideApprovalRequired: boolean,
): boolean {
  if (
    sideApprovalRequired ||
    decision.askSource === 'side_session' ||
    decision.humanApprovalRequired === true
  ) {
    return false;
  }
  return preToolPermission?.behavior === 'allow' && decision.hookAutoApprovalEligible === true;
}

/**
 * Evaluates whether a `PermissionRequest` Plugin Hook may auto-approve a prompt.
 *
 * Hard guards:
 * - Mandatory side-session confirmation (`sideApprovalRequired` or `askSource === 'side_session'`)
 *   and mandatory human confirmation (`humanApprovalRequired === true`) can never
 *   be bypassed by any Plugin Hook, including Codex `any_prompt`.
 * - Defense-in-depth against mixed-plugin merges: `any_prompt` (Codex-only,
 *   which forbids `updatedInput`/`updatedPermissions`) is rejected whenever
 *   `updatedInput` or `updatedPermissions` is present.
 */
export function canPluginAutoApprove(
  pluginDecision: PluginPermissionDecision,
  productDecision: AskPermissionDecision,
  sideApprovalRequired: boolean,
): boolean {
  if (pluginDecision.behavior !== 'allow') return false;
  if (
    sideApprovalRequired ||
    productDecision.askSource === 'side_session' ||
    productDecision.humanApprovalRequired === true
  ) {
    return false;
  }
  if (
    pluginDecision.autoApproval === 'any_prompt' &&
    (pluginDecision.updatedInput !== undefined ||
      Boolean(pluginDecision.updatedPermissions?.length))
  ) {
    return false;
  }
  if (pluginDecision.autoApproval === 'any_prompt') return true;
  return (
    pluginDecision.autoApproval === 'ordinary_only' &&
    productDecision.hookAutoApprovalEligible === true
  );
}

export function toPluginBlock(
  request: PermissionToolRequest,
  decision: PluginPermissionDecision,
):
  | { readonly block: true; readonly reason: string; readonly terminateAgent?: boolean }
  | undefined {
  if (decision.terminateAgent === true) {
    return {
      block: true,
      reason: decision.reason ?? `Agent stopped by Plugin Hook for ${request.toolName}`,
      terminateAgent: true,
    };
  }
  return decision.behavior === 'deny'
    ? {
        block: true,
        reason: decision.reason ?? `Permission denied by Plugin Hook for ${request.toolName}`,
      }
    : undefined;
}

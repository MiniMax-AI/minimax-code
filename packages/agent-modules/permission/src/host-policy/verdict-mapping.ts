import type { AskForApproval } from '../ask-policy.js';
import type { UserLocaleHint } from '../locale-detect.js';
import { reducePermissionClassifierDecision } from '../permission-core.js';
import { formatDecisionReason, type ToolDenialSource } from '../reason-format.js';
import type { WindowsNativeDeleteCommand } from '../tools/windows-native-delete.js';
import type {
  DecisionReason,
  PermissionDecision,
  PermissionRule,
  PermissionRuleMatcher,
} from '../types.js';
import type { HostHardCheckResult } from './hard-safety.js';
import { selectMatchingRule } from './rule-match.js';

export interface HostPermissionVerdictShape {
  behavior: 'allow' | 'deny' | 'ask';
  reason: string;
  ruleContents?: string[];
  ruleMatchers?: readonly PermissionRuleMatcher[];
  rewrittenInput?: Record<string, unknown>;
  hookAutoApprovalEligible?: boolean;
  denySource?: Exclude<ToolDenialSource, 'user'>;
}

export function resolveBoundaryDenial(input: {
  params: { toolName: string; input: Record<string, unknown> };
  localHardCheck: HostHardCheckResult | undefined;
  recoverableNativeDelete?: WindowsNativeDeleteCommand | undefined;
  rules: PermissionRule[];
  localeHint: UserLocaleHint;
  platform?: NodeJS.Platform;
}): HostPermissionVerdictShape | undefined {
  const { params, localHardCheck, recoverableNativeDelete, rules, localeHint, platform } = input;
  if (
    localHardCheck?.behavior === 'deny' &&
    localHardCheck.denyKind === 'bypass-immune' &&
    !recoverableNativeDelete
  ) {
    return { behavior: 'deny', reason: localHardCheck.reason, denySource: 'safety-immune' };
  }
  const wholeScriptRule =
    params.toolName === 'bash'
      ? selectMatchingRule(rules, params.toolName, params.input, platform)
      : undefined;
  if (wholeScriptRule?.ruleBehavior !== 'deny') return undefined;
  return {
    behavior: 'deny',
    reason: formatDecisionReason({ type: 'rule', rule: wholeScriptRule }, 'deny', localeHint),
    denySource: 'rule',
  };
}

export function resolveLocalPolicyAsk(input: {
  askPolicy: AskForApproval;
  localHardCheck: HostHardCheckResult | undefined;
  decision: PermissionDecision;
  rules: PermissionRule[];
  params: { toolName: string; input: Record<string, unknown> };
  platform?: NodeJS.Platform;
}): HostPermissionVerdictShape | undefined {
  const { askPolicy, localHardCheck, decision, rules, params, platform } = input;
  if (
    askPolicy !== 'never' &&
    localHardCheck?.behavior === 'deny' &&
    localHardCheck.denyKind === 'policy' &&
    decision.behavior === 'allow' &&
    decision.reason.type !== 'rule' &&
    selectMatchingRule(rules, params.toolName, params.input, platform)?.ruleBehavior !== 'allow'
  ) {
    return { behavior: 'ask', reason: localHardCheck.reason };
  }
  return undefined;
}

export function isOrdinaryFallbackAsk(reason: DecisionReason): boolean {
  if (reason.type === 'workingDirectory') return true;
  if (reason.type === 'safetyCheck') return reason.category === 'noMatchingPermissionRule';
  if (reason.type !== 'subcommandResults') return false;

  let sawAsk = false;
  for (const subcommand of reason.reasons.values()) {
    if (subcommand.behavior === 'deny') return false;
    if (subcommand.behavior !== 'ask') continue;
    sawAsk = true;
    if (!isOrdinaryFallbackAsk(subcommand.reason)) return false;
  }
  return sawAsk;
}

export function classifyDenySource(reason: DecisionReason): Exclude<ToolDenialSource, 'user'> {
  if (reason.type === 'rule') return 'rule';
  if (reason.type === 'subcommandResults') {
    for (const sub of reason.reasons.values()) {
      if (sub.behavior === 'deny') {
        return sub.reason.type === 'rule' ? 'rule' : 'safety';
      }
    }
    return 'safety';
  }
  return 'safety';
}

export function mapClassifierRecommendation(
  decision: PermissionDecision,
  behavior: 'allow' | 'ask',
  reason: string,
  policyOwner: 'engine' | 'core',
): HostPermissionVerdictShape {
  const recommendation = { type: 'safetyCheck' as const, description: reason };
  let reduced: PermissionDecision;
  if (policyOwner === 'core') {
    reduced = reducePermissionClassifierDecision(decision, { behavior, reason: recommendation });
  } else if (behavior === 'allow') {
    reduced = {
      behavior: 'allow',
      reason: recommendation,
      rewrittenInput: decision.rewrittenInput,
    };
  } else {
    reduced = { ...decision, reason: recommendation };
  }
  if (reduced.behavior === 'deny') {
    return {
      behavior: 'deny',
      reason: formatDecisionReason(reduced.reason, 'deny'),
      denySource: classifyDenySource(reduced.reason),
    };
  }
  if (reduced.behavior === 'allow') {
    return {
      behavior: 'allow',
      reason,
      rewrittenInput: reduced.rewrittenInput,
    };
  }
  return {
    behavior: 'ask',
    reason,
    ruleContents: reduced.ruleContents,
    ruleMatchers: reduced.ruleMatchers,
    rewrittenInput: reduced.rewrittenInput,
  };
}

export function serializeToolInput(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'bash' && typeof input.command === 'string') {
    return input.command;
  }
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.filePath === 'string') return input.filePath;
  if (typeof input.path === 'string') return input.path;
  if (typeof input.pattern === 'string') return input.pattern;
  try {
    return JSON.stringify(input);
  } catch {
    return '';
  }
}

export function formatTimeoutSuffixSeconds(timeoutMs: number): string {
  const secs = Math.round(timeoutMs / 1000);
  return ` (>${secs}s)`;
}

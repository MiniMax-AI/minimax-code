/**
 * Explains a permission decision to logs and metrics without changing it:
 * structured-reason log fields, and which layer produced each verdict.
 */

import type {
  CloudClassifyVerdict,
  DecisionReason,
  PermissionDecision,
  PermissionMode,
} from '@mavis/permission';
import type { PermissionFastAllowKind } from '@mavis/shared/local-runtime-logging/metric-registry';
import type { LocalPermissionCheckResult } from '../contracts.js';
import type { MetricsClient } from '../../../infra/logging/metrics.js';
import {
  emitAskBypassMetric,
  emitFastAllowMetric,
  emitPermissionCheckMetric,
  type PermissionDecisionSource,
} from '../approval/permission-metrics.js';

/**
 * 没走云端判定的原因，只进日志。
 *
 * 封控和「没有可用凭据」在日志里要分得开：前者重新登录解决不了，后者会自己恢复。
 */
export function classifierSkipReason(input: {
  readonly policySkip: boolean;
  readonly accountOnHold: boolean;
}): 'policy' | 'account_on_hold' | 'unavailable' {
  if (input.policySkip) return 'policy';
  return input.accountOnHold ? 'account_on_hold' : 'unavailable';
}

const REASON_CODES: Record<DecisionReason['type'], PermissionFastAllowKind> = {
  rule: 'persisted_rule',
  safetyCheck: 'safety_check',
  workingDirectory: 'working_directory_boundary',
  internalWhitelist: 'internal_whitelist',
  sessionOwnedReadablePath: 'session_owned_readable_path',
  trustedExactWrite: 'trusted_exact_write',
  tempDirectory: 'temp_directory',
  sandbox: 'sandbox',
  mode: 'permission_mode',
  pathValidation: 'path_validation',
  dangerousRemoval: 'dangerous_removal',
  subcommandResults: 'subcommand_results',
  rmRewrite: 'recoverable_delete_rewrite',
  recoverableDeleteRewrite: 'recoverable_delete_rewrite',
};

/**
 * Convert a structured decision reason into diagnostic fields. Bash
 * subcommands retain their command and safety detail so operators can explain
 * an allow/ask/deny without consulting messages.jsonl. A matched rule keeps its
 * content so the log names the exact rule. Filesystem reasons still omit the
 * tool's own paths and free-form descriptions.
 */
export function permissionReasonLogFields(
  reason: DecisionReason,
  includeSafetyDetail = false,
): Record<string, unknown> {
  const fields: Record<string, unknown> = { reason_code: REASON_CODES[reason.type] };
  if (reason.type === 'rule') {
    fields.rule_source = reason.rule.source;
    fields.rule_behavior = reason.rule.ruleBehavior;
    fields.rule_tool_name = reason.rule.ruleValue.toolName;
    if (reason.rule.ruleValue.ruleContent) fields.rule_content = reason.rule.ruleValue.ruleContent;
  } else if (reason.type === 'mode') {
    fields.reason_mode = reason.mode;
  } else if (reason.type === 'safetyCheck') {
    if (includeSafetyDetail) fields.reason_detail = reason.description;
    if (reason.category) fields.reason_category = reason.category;
  } else if (reason.type === 'subcommandResults') {
    fields.subcommand_results = [...reason.reasons].map(([command, result]) => ({
      command,
      behavior: result.behavior,
      reason_type: result.reason.type,
      ...permissionReasonLogFields(result.reason, true),
    }));
  }
  return fields;
}

/** Bash nests rule matches per subcommand; one that agrees with the verdict makes it a rule's. */
function decidedByRule({ reason, behavior }: PermissionDecision): boolean {
  if (reason.type === 'rule') return true;
  if (reason.type !== 'subcommandResults') return false;
  return [...reason.reasons.values()].some(
    (sub) => sub.behavior === behavior && sub.reason.type === 'rule',
  );
}

export function engineDecisionSource(decision: PermissionDecision): PermissionDecisionSource {
  const origin = decidedByRule(decision) ? 'rule' : 'engine';
  return `${origin}_${decision.behavior}`;
}

/**
 * Allow-path safetyCheck categories and their snake_case metric labels;
 * anything else collapses to 'other' to bound the label.
 */
const FAST_ALLOW_CATEGORIES: ReadonlyMap<string, PermissionFastAllowKind> = new Map([
  ['authorizedLocalScript', 'authorized_local_script'],
  ['authorizedWriteRedirect', 'authorized_write_redirect'],
  ['authorizedPowerShellCopyMove', 'authorized_powershell_copy_move'],
  ['bypassAllow', 'bypass_allow'],
  ['helpFlagFastAllow', 'help_flag_fast_allow'],
  ['knownSafeCommand', 'known_safe_command'],
  ['knownSafePowerShellCommand', 'known_safe_powershell_command'],
  ['pureReadFastAllow', 'pure_read_fast_allow'],
  ['sourceLocalAllow', 'source_local_allow'],
  ['writeAuthorizedTarget', 'write_authorized_target'],
]);

/** Names the fast path behind an engine allow; subcommands that disagree report 'mixed'. */
export function fastAllowKind(reason: DecisionReason): PermissionFastAllowKind {
  if (reason.type === 'safetyCheck' && reason.category) {
    return FAST_ALLOW_CATEGORIES.get(reason.category) ?? 'other';
  }
  if (reason.type === 'subcommandResults' && reason.reasons.size > 0) {
    const [kind, ...others] = new Set(
      [...reason.reasons.values()].map((sub) => fastAllowKind(sub.reason)),
    );
    return kind && others.length === 0 ? kind : 'mixed';
  }
  return REASON_CODES[reason.type];
}

export const CLASSIFIER_SOURCES: Record<CloudClassifyVerdict['kind'], PermissionDecisionSource> = {
  allow: 'classifier_allow',
  confirm: 'classifier_confirm',
  block: 'classifier_block',
  timeout: 'classifier_error',
};

/** Metrics-only attribution of a raw verdict; `allowKind` names the engine fast path. */
interface DecisionTag {
  readonly source: PermissionDecisionSource;
  readonly allowKind?: PermissionFastAllowKind;
}

/** Kept beside the verdict rather than on it, so the verdict shape never changes. */
const decisionTags = new WeakMap<LocalPermissionCheckResult, DecisionTag>();

export function tagDecision<T extends LocalPermissionCheckResult>(
  result: T,
  source: PermissionDecisionSource,
  allowKind?: PermissionFastAllowKind,
): T {
  decisionTags.set(result, allowKind ? { source, allowKind } : { source });
  return result;
}

/** Metrics-only: the layer that produced an ask verdict, carried onto its card. */
export function decisionSourceOf(verdict: LocalPermissionCheckResult): PermissionDecisionSource {
  return decisionTags.get(verdict)?.source ?? 'unknown';
}

export function emitDecisionMetrics(
  metrics: MetricsClient | undefined,
  input: {
    toolName: string;
    mode: PermissionMode;
    rawVerdict: LocalPermissionCheckResult;
    finalVerdict: LocalPermissionCheckResult;
    platform: NodeJS.Platform | undefined;
  },
): void {
  if (!metrics) return;
  const { toolName, mode, rawVerdict, finalVerdict } = input;
  const platform = input.platform ?? process.platform;
  const tag = decisionTags.get(rawVerdict);
  const source: PermissionDecisionSource =
    rawVerdict.behavior === 'ask' && finalVerdict.behavior !== 'ask'
      ? 'ask_gate_bypass'
      : (tag?.source ?? 'unknown');
  emitPermissionCheckMetric(metrics, {
    mode,
    result: finalVerdict.behavior,
    source,
    toolName,
    platform,
  });
  if (source === 'ask_gate_bypass') {
    emitAskBypassMetric(metrics, { mode, askSource: tag?.source, toolName });
  }
  if (source === 'engine_allow' && finalVerdict.behavior === 'allow' && tag?.allowKind) {
    emitFastAllowMetric(metrics, tag.allowKind, platform);
  }
}

/**
 * Permission metrics — emission helpers for the permission decision and
 * approval flow.
 *
 * Bare metric names; the server-side pipeline owns the `local_runtime_`
 * prefix. Every helper is a noop when `metrics` is undefined (injection is
 * optional, zero behavior change). Labels are bounded enums only — never
 * sessionId/userId, commands, paths or free-form reasons.
 */

import { READ_ONLY_TOOLS, WRITE_TOOLS, type PermissionMode } from '@mavis/permission';
import {
  PERMISSION_ASK_SOURCES,
  type PermissionAskSource,
  type PermissionFastAllowKind,
  type PermissionModeLabel,
} from '@mavis/shared/local-runtime-logging/metric-registry';

import { incrementMetric, type MetricsClient } from '../../../infra/logging/metrics.js';
import type { LocalPermissionDecision } from '../request-contracts.js';

/** Which layer produced a permission decision. */
export type PermissionDecisionSource =
  | 'boundary_deny'
  | 'mode_off'
  | 'store_unhealthy'
  | 'rule_allow'
  | 'rule_ask'
  | 'rule_deny'
  | 'local_policy'
  /** `auto` let a public web_fetch read through; the card the local policy would have raised. */
  | 'local_policy_public_allow'
  | 'engine_allow'
  | 'engine_ask'
  | 'engine_deny'
  | 'mode_dont_ask'
  | 'classifier_allow'
  | 'classifier_confirm'
  | 'classifier_block'
  | 'classifier_error'
  | 'ask_gate_bypass'
  | 'unknown';

type PermissionToolKind = 'bash' | 'fs_read' | 'fs_write' | 'web' | 'mcp' | 'other';

type PermissionPlatformLabel = 'win32' | 'darwin' | 'linux' | 'other';

const WEB_TOOLS: ReadonlySet<string> = new Set(['web_fetch', 'web_search']);

function permissionToolKind(toolName: string): PermissionToolKind {
  if (toolName === 'bash') return 'bash';
  if (READ_ONLY_TOOLS.has(toolName)) return 'fs_read';
  // apply_patch has no engine checker of its own but writes files all the same.
  if (WRITE_TOOLS.has(toolName) || toolName === 'apply_patch') return 'fs_write';
  if (WEB_TOOLS.has(toolName)) return 'web';
  return toolName.startsWith('mcp__') ? 'mcp' : 'other';
}

function permissionPlatformLabel(platform: NodeJS.Platform): PermissionPlatformLabel {
  return platform === 'win32' || platform === 'darwin' || platform === 'linux' ? platform : 'other';
}

/** Every permission metric reports mode in snake_case, including the legacy card counter. */
const PERMISSION_MODE_LABELS: Readonly<Record<PermissionMode, PermissionModeLabel>> = {
  default: 'default',
  acceptEdits: 'accept_edits',
  bypassPermissions: 'bypass_permissions',
  auto: 'auto',
  dontAsk: 'dont_ask',
  off: 'off',
};

/**
 * One final decision at the facade (and Mini App) exit: the denominator of
 * facade-decided asks. Cards the Turn gate raises without a facade decision
 * (side-session approval, plugin PreToolUse ask, unknown-owner downgrade) are
 * not counted here; read those from `permission_ask_shown_total` by sessionKind.
 */
export function emitPermissionCheckMetric(
  metrics: Pick<MetricsClient, 'counter'> | undefined,
  input: {
    mode: PermissionMode;
    result: 'allow' | 'ask' | 'deny';
    source: PermissionDecisionSource;
    toolName: string;
    platform: NodeJS.Platform;
  },
): void {
  incrementMetric(metrics, 'permission_check_total', 1, {
    mode: PERMISSION_MODE_LABELS[input.mode],
    result: input.result,
    source: input.source,
    tool_kind: permissionToolKind(input.toolName),
    platform: permissionPlatformLabel(input.platform),
  });
}

/**
 * An ask that bypassPermissions / off allowed without a card (source
 * `ask_gate_bypass` on `permission_check_total`), by the layer that asked.
 */
export function emitAskBypassMetric(
  metrics: Pick<MetricsClient, 'counter'> | undefined,
  input: { mode: PermissionMode; askSource: string | undefined; toolName: string },
): void {
  incrementMetric(metrics, 'permission_ask_bypass_total', 1, {
    mode: PERMISSION_MODE_LABELS[input.mode],
    source: askSourceLabel(input.askSource),
    tool_kind: permissionToolKind(input.toolName),
  });
}

/** Deterministic allow, labelled by the bounded fast-path kind the facade derives. */
export function emitFastAllowMetric(
  metrics: MetricsClient | undefined,
  kind: PermissionFastAllowKind,
  platform: NodeJS.Platform,
): void {
  incrementMetric(metrics, 'permission_fast_allow_total', 1, {
    kind,
    platform: permissionPlatformLabel(platform),
  });
}

/** Effective profile permission-mode change; unchanged writes do not emit. */
export function emitPermissionModeChangeMetric(
  metrics: MetricsClient | undefined,
  from: PermissionMode,
  to: PermissionMode,
): void {
  if (from === to) return;
  incrementMetric(metrics, 'permission_mode_change_total', 1, {
    from: PERMISSION_MODE_LABELS[from],
    to: PERMISSION_MODE_LABELS[to],
  });
}

/**
 * `verdict` = CloudClassifyVerdict.kind or 'error' for an unexpected throw.
 * `reason` = 'none' for a real verdict, otherwise a bounded failure reason.
 */
export function emitLlmCheckMetric(
  metrics: MetricsClient | undefined,
  verdict: string,
  reason: string,
  startedAtMs: number,
): void {
  if (!metrics) return;
  metrics.histogram('permission_llm_check_duration_ms', Date.now() - startedAtMs);
  metrics.counter('permission_llm_check_total', 1, {
    verdict,
    reason,
    platform: permissionPlatformLabel(process.platform),
  });
}

const SESSION_KIND_LABELS = ['conversation', 'task', 'peek', 'channel', 'cron'] as const;

/** Session kinds outside the known set, or an unresolved lookup, report `unknown`. */
function sessionKindLabel(
  sessionKind: string | undefined,
): (typeof SESSION_KIND_LABELS)[number] | 'unknown' {
  return SESSION_KIND_LABELS.find((known) => known === sessionKind) ?? 'unknown';
}

const ASK_SOURCES: ReadonlySet<string> = new Set(PERMISSION_ASK_SOURCES);

/**
 * The layer that raised a card: the facade source it was decided by, or the
 * Turn gate reason (side Session, plugin PreToolUse, assignment project).
 * Callers that carry no source, or an unexpected one, report `unknown`.
 */
function askSourceLabel(source: string | undefined): PermissionAskSource {
  return source !== undefined && ASK_SOURCES.has(source)
    ? (source as PermissionAskSource)
    : 'unknown';
}

/** Legacy card counter: the mode string the ask carried, mapped onto the snake_case labels. */
function askModeLabel(mode: string): PermissionModeLabel | 'unknown' {
  return Object.hasOwn(PERMISSION_MODE_LABELS, mode)
    ? PERMISSION_MODE_LABELS[mode as PermissionMode]
    : 'unknown';
}

/** Metrics-only labels one card keeps from begin to settle. */
export interface AskMetricLabels {
  readonly sessionKind?: string;
  readonly source?: string;
}

/** Upper bounds (exclusive) of the wait ranges; anything longer is `gt_4h`. */
const ASK_WAIT_RANGES = [
  [60_000, 'lt_1m'],
  [300_000, '1m_5m'],
  [900_000, '5m_15m'],
  [3_600_000, '15m_1h'],
  [14_400_000, '1h_4h'],
] as const;

function askWaitRange(waitMs: number): (typeof ASK_WAIT_RANGES)[number][1] | 'gt_4h' {
  return ASK_WAIT_RANGES.find(([limit]) => waitMs < limit)?.[1] ?? 'gt_4h';
}

/** New ask card announced (fingerprint-deduped asks do not re-emit). */
export function emitAskShownMetric(
  metrics: MetricsClient | undefined,
  input: { mode: string; toolName: string; labels: AskMetricLabels },
): void {
  metrics?.counter('permission_ask_shown_total', 1, {
    mode: askModeLabel(input.mode),
    tool_kind: permissionToolKind(input.toolName),
    platform: permissionPlatformLabel(process.platform),
    sessionKind: sessionKindLabel(input.labels.sessionKind),
    source: askSourceLabel(input.labels.source),
  });
}

/** Reply settle at the shared UI + IM choke point. */
export function emitAskReplyMetric(
  metrics: MetricsClient | undefined,
  decision: LocalPermissionDecision,
  labels: AskMetricLabels,
): void {
  metrics?.counter('permission_ask_reply_total', 1, {
    clkType: { allowOnce: 'allow_session', allowAlways: 'allow_global', deny: 'deny' }[decision],
    sessionKind: sessionKindLabel(labels.sessionKind),
    source: askSourceLabel(labels.source),
    platform: permissionPlatformLabel(process.platform),
  });
}

/**
 * Shown → settle wait duration. `replied` = an explicit UI/IM decision;
 * `abandoned` = dismissed card, session abort, or turn-signal abort. Histograms
 * reach the store without appVersion, so a range counter carries the long tail
 * per release, with the card's source and platform.
 */
export function emitAskWaitMetric(
  metrics: MetricsClient | undefined,
  input: {
    waitMs: number;
    toolName: string;
    outcome: 'replied' | 'abandoned';
    labels: AskMetricLabels;
  },
): void {
  if (!metrics) return;
  const sessionKind = sessionKindLabel(input.labels.sessionKind);
  const platform = permissionPlatformLabel(process.platform);
  metrics.histogram('permission_ask_wait_ms', input.waitMs, {
    outcome: input.outcome,
    tool_kind: permissionToolKind(input.toolName),
    platform,
    sessionKind,
  });
  incrementMetric(metrics, 'permission_ask_wait_range_total', 1, {
    outcome: input.outcome,
    range: askWaitRange(input.waitMs),
    sessionKind,
    source: askSourceLabel(input.labels.source),
    platform,
  });
}

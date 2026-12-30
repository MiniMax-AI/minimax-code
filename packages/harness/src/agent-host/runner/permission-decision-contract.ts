/**
 * The permission decision contract the Turn gate consumes, plus the pure
 * validators that fail a Host-supplied decision closed and the "Always allow"
 * rule-content derivation. Split out of `policy/local-turn-permission-gate.ts`
 * for the layout budget; the gate keeps hook ordering, plan consumption and
 * fail-closed mapping.
 *
 * This module imports nothing: every shape here is structural, so the gate and
 * the Host stay on opposite sides of the AgentHost dependency boundary.
 */

export interface LocalTurnPermissionExecutionPlan {
  readonly originalInput: Readonly<Record<string, unknown>>;
  readonly effectiveInput: Readonly<Record<string, unknown>>;
  readonly intents: readonly unknown[];
  readonly transforms: readonly unknown[];
  readonly nativeDelete?: boolean;
}

export type LocalTurnPermissionRuleMatcher =
  | { readonly kind: 'tool' }
  | { readonly kind: 'command'; readonly pattern: string }
  | {
      readonly kind: 'path';
      readonly pattern: string;
      readonly actions: readonly LocalTurnPermissionRuleAction[];
    };

type LocalTurnPermissionRuleAction = 'read' | 'write' | 'delete' | 'execute' | 'network';

export type LocalTurnPermissionDecision =
  | {
      readonly behavior: 'allow';
      readonly reason: string;
      readonly executionPlan?: Readonly<LocalTurnPermissionExecutionPlan>;
    }
  | {
      readonly behavior: 'deny';
      readonly reason: string;
    }
  | {
      readonly behavior: 'ask';
      readonly reason: string;
      readonly ruleContents?: readonly string[];
      readonly ruleMatchers?: readonly LocalTurnPermissionRuleMatcher[];
      readonly executionPlan?: Readonly<LocalTurnPermissionExecutionPlan>;
      /** Only ordinary fallback prompts may be answered by a compatible Hook. */
      readonly hookAutoApprovalEligible?: boolean;
      /**
       * Mandatory explicit human confirmation (e.g. protected runtime credentials
       * or degraded cloud permission context): no PreToolUse or PermissionRequest
       * Plugin Hook (including Codex `any_prompt`) may auto-approve it.
       */
      readonly humanApprovalRequired?: boolean;
      /** Metrics-only: the effective mode this ask was decided in. */
      readonly permissionMode?: string;
      /** Metrics-only: the layer that raised this ask. */
      readonly askSource?: string;
    };

export function validatePermissionDecision(decision: unknown): LocalTurnPermissionDecision {
  if (!isPermissionDecisionObject(decision)) {
    throw new TypeError('Permission decision source returned an invalid decision.');
  }
  return decision as LocalTurnPermissionDecision;
}

function isPermissionDecisionObject(decision: unknown): decision is Record<PropertyKey, unknown> {
  if (!decision || typeof decision !== 'object') return false;
  const behavior = Reflect.get(decision, 'behavior');
  const reason = Reflect.get(decision, 'reason');
  const executionPlan = Reflect.get(decision, 'executionPlan');
  const legacyRewrite = Reflect.get(decision, 'rewrittenInput');
  const ruleContents = Reflect.get(decision, 'ruleContents');
  const ruleMatchers = Reflect.get(decision, 'ruleMatchers');
  const hookAutoApprovalEligible = Reflect.get(decision, 'hookAutoApprovalEligible');
  const humanApprovalRequired = Reflect.get(decision, 'humanApprovalRequired');
  return (
    isPermissionBehavior(behavior) &&
    typeof reason === 'string' &&
    isOptionalRecord(executionPlan) &&
    legacyRewrite === undefined &&
    isOptionalRuleContents(ruleContents) &&
    isOptionalRuleMatchers(ruleMatchers, ruleContents) &&
    isOptionalBoolean(hookAutoApprovalEligible) &&
    isOptionalBoolean(humanApprovalRequired)
  );
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isPermissionBehavior(value: unknown): value is LocalTurnPermissionDecision['behavior'] {
  return value === 'allow' || value === 'deny' || value === 'ask';
}

function isOptionalRecord(value: unknown): boolean {
  return (
    value === undefined || (Boolean(value) && typeof value === 'object' && !Array.isArray(value))
  );
}

function isOptionalRuleContents(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every((rule) => typeof rule === 'string' && Boolean(rule.trim())))
  );
}

function isOptionalRuleMatchers(value: unknown, ruleContents: unknown): boolean {
  if (value === undefined) return true;
  if (
    !Array.isArray(value) ||
    !Array.isArray(ruleContents) ||
    value.length !== ruleContents.length
  ) {
    return false;
  }
  return value.every(isRuleMatcher);
}

function isRuleMatcher(value: unknown): value is LocalTurnPermissionRuleMatcher {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const kind = Reflect.get(value, 'kind');
  if (kind === 'tool') return true;
  const pattern = Reflect.get(value, 'pattern');
  if (kind === 'command') return isNonBlankString(pattern);
  if (kind !== 'path' || !isNonBlankString(pattern)) return false;
  const actions = Reflect.get(value, 'actions');
  return isPermissionRuleActions(actions);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

function isPermissionRuleActions(
  value: unknown,
): value is readonly LocalTurnPermissionRuleAction[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const validActions = new Set(['read', 'write', 'delete', 'execute', 'network']);
  return value.every((action) => typeof action === 'string' && validActions.has(action));
}

export function validateApprovalDecision(decision: unknown): 'allowOnce' | 'allowAlways' | 'deny' {
  if (decision !== 'allowOnce' && decision !== 'allowAlways' && decision !== 'deny') {
    throw new TypeError('Permission approval owner returned an invalid decision.');
  }
  return decision;
}

export function deriveRuleContents(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): string[] {
  const direct = deriveRuleTarget(input);
  return typeof direct === 'string' && direct.trim() ? [direct.trim()] : [toolName];
}

function deriveRuleTarget(input: Readonly<Record<string, unknown>>): unknown {
  const primary = input.command ?? input.path ?? input.filePath ?? input.file_path;
  if (primary !== undefined && primary !== null) return primary;
  return typeof input.url === 'string' ? urlRuleTarget(input.url) : (input.url ?? input.pattern);
}

/**
 * The rule matcher compares URL inputs by `URL.host` (hostname plus a
 * non-default port), so an "Always allow" rule for an http(s) URL is stored as
 * that host. Anything else stays verbatim, as the matcher compares it.
 */
function urlRuleTarget(url: string): string {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return url;
  try {
    return new URL(trimmed).host || url;
  } catch {
    return url;
  }
}

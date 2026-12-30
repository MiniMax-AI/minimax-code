import type { PiBeforeToolCallHook, PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import { isRuntimeToolInputValid, type RuntimeTool } from '@mavis/agent-core/tools';
import { withPermissionExecutionPlan } from '@mavis/agent-tools/tool-policy';

import type { LocalTurnPermissionExecutionPlan } from '../../permission-decision-contract.js';

type BeforeToolCallContext = Parameters<PiBeforeToolCallHook>[0];

const MAX_COMPARE_DEPTH = 32;

const permissionHookRewrittenContexts = new WeakSet<object>();
const permissionGateCheckedContexts = new WeakSet<object>();
const executionPlanAppliedContexts = new WeakSet<object>();

/** Marks that `PermissionRequest` Hook `updatedInput` rewrote `context.args` in this call. */
function markPermissionHookInputRewritten(context: BeforeToolCallContext): void {
  permissionHookRewrittenContexts.add(context);
}

/** Marks that `LocalTurnPermissionGate` evaluated and allowed this tool call. */
export function markPermissionGateChecked(context: BeforeToolCallContext): void {
  permissionGateCheckedContexts.add(context);
}

/** Marks that the permission gate applied its own execution plan (e.g. nativeDelete transform). */
function markExecutionPlanApplied(context: BeforeToolCallContext): void {
  executionPlanAppliedContexts.add(context);
}

/** Applies a validated permission execution plan in place and marks it distinct from Hook rewrites. */
export function applyPermissionExecutionPlan(
  context: BeforeToolCallContext,
  plan: Readonly<LocalTurnPermissionExecutionPlan> | undefined,
): void {
  if (!plan) return;
  const target = readMutableRecord(context.args);
  for (const key of Reflect.ownKeys(target)) {
    if (!Reflect.deleteProperty(target, key)) {
      throw new TypeError('Permission gate could not replace the execution input.');
    }
  }
  Object.assign(target, plan.effectiveInput);
  withPermissionExecutionPlan(target, plan);
  if (context.args !== target) Object.assign(context, { args: target });
  markExecutionPlanApplied(context);
}

/** Applies a `PermissionRequest` Hook's `updatedInput` in place and marks the call as Hook-rewritten. */
export function applyPermissionHookUpdatedInput(
  context: BeforeToolCallContext,
  updatedInput: Readonly<Record<string, unknown>> | undefined,
): void {
  if (!updatedInput) return;
  const target = readMutableRecord(context.args);
  for (const key of Reflect.ownKeys(target)) {
    if (!Reflect.deleteProperty(target, key)) {
      throw new TypeError('Permission gate could not replace the Hook-updated input.');
    }
  }
  Object.assign(target, updatedInput);
  if (context.args !== target) Object.assign(context, { args: target });
  markPermissionHookInputRewritten(context);
}

/** Validates and applies a `PreToolUse` Hook's `updatedInput` in place. */
export function applyPreToolPluginRewrite(
  tools: readonly RuntimeTool[],
  context: BeforeToolCallContext,
  updatedInput: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (!updatedInput) return undefined;
  if (!isRuntimeToolInputValid(tools, context.toolCall.name, updatedInput)) {
    return `PreToolUse Plugin Hook returned invalid input for ${context.toolCall.name}.`;
  }
  const target = context.args;
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    const mutable = target as Record<string, unknown>;
    for (const key of Object.keys(mutable)) delete mutable[key];
    Object.assign(mutable, updatedInput);
  }
  return undefined;
}

export function readMutableRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Clears per-call rewrite markers once the permission phase finishes or blocks. */
export function clearPermissionHookRewriteTracking(context: BeforeToolCallContext): void {
  permissionHookRewrittenContexts.delete(context);
  permissionGateCheckedContexts.delete(context);
  executionPlanAppliedContexts.delete(context);
}

/**
 * Determines whether the permission gate stage rewrote `context.args` via a
 * `PermissionRequest` Hook rather than an internal execution plan transform.
 *
 * Explicit marks from `LocalTurnPermissionGate` take precedence so an unrewritten
 * call or execution plan transform never falls back to bounded structural
 * comparison (avoiding false positives on deep or cyclic arguments), while a
 * `PermissionRequest` rewrite still counts as Hook-rewritten even when followed
 * by an execution plan. Only standalone test `permissionGuard` doubles that bypass
 * `LocalTurnPermissionGate` fall back to structural comparison.
 */
export function detectPermissionHookInputRewrite(
  context: BeforeToolCallContext,
  argsBeforePermission: Readonly<Record<string, unknown>>,
): boolean {
  const hookRewritten = permissionHookRewrittenContexts.has(context);
  const gateChecked = permissionGateCheckedContexts.has(context);
  const executionPlanApplied = executionPlanAppliedContexts.has(context);
  clearPermissionHookRewriteTracking(context);
  if (hookRewritten) return true;
  if (gateChecked || executionPlanApplied) return false;
  return !areToolValuesEqual(argsBeforePermission, readMutableRecord(context.args));
}

/**
 * Takes a bounded, throw-safe deep snapshot of tool arguments so in-place
 * rewrites cannot alias nested objects when computing `changed_keys` or
 * detecting mutations.
 */
export function snapshotToolArgs(value: unknown): Readonly<Record<string, unknown>> {
  const record = readMutableRecord(value);
  const snapshot: Record<string, unknown> = {};
  const seen = new WeakSet<object>();
  seen.add(record);
  for (const key of safeOwnKeys(record)) {
    snapshot[key] = cloneToolValue(safeReadProperty(record, key), 1, seen);
  }
  return snapshot;
}

export interface PluginHookInputRewriteLogInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly hookEvent: 'PreToolUse' | 'PermissionRequest';
  readonly beforeArgs: Readonly<Record<string, unknown>>;
  readonly afterArgs: Readonly<Record<string, unknown>>;
}

/**
 * Emits a redacted structured log whenever `PreToolUse` or `PermissionRequest`
 * applies `updatedInput`. Only sorted key names are logged; raw argument values
 * are never included.
 */
export function logPluginHookInputRewrite(
  logger: Pick<PiTurnRunnerLogger, 'info'> | undefined,
  input: PluginHookInputRewriteLogInput,
): void {
  if (!logger?.info) return;
  const beforeKeys = safeOwnKeys(input.beforeArgs).sort();
  const afterKeys = safeOwnKeys(input.afterArgs).sort();
  const changedKeys = computeChangedToolArgKeys(input.beforeArgs, input.afterArgs);
  logger.info(
    {
      session_id: input.sessionId,
      turn_id: input.turnId,
      tool_call_id: input.toolCallId,
      tool_name: input.toolName,
      hook_event: input.hookEvent,
      before_keys: beforeKeys,
      after_keys: afterKeys,
      changed_keys: changedKeys,
    },
    'plugin_hook.tool_input_rewritten',
  );
}

function computeChangedToolArgKeys(
  beforeArgs: Readonly<Record<string, unknown>>,
  afterArgs: Readonly<Record<string, unknown>>,
): string[] {
  const keys = new Set<string>([...safeOwnKeys(beforeArgs), ...safeOwnKeys(afterArgs)]);
  const changed: string[] = [];
  for (const key of [...keys].sort()) {
    const hadBefore = safeHasOwn(beforeArgs, key);
    const hasAfter = safeHasOwn(afterArgs, key);
    if (hadBefore !== hasAfter) {
      changed.push(key);
      continue;
    }
    const beforeVal = safeReadProperty(beforeArgs, key);
    const afterVal = safeReadProperty(afterArgs, key);
    if (!areToolValuesEqual(beforeVal, afterVal)) {
      changed.push(key);
    }
  }
  return changed;
}

function safeOwnKeys(record: Readonly<Record<string, unknown>>): string[] {
  try {
    return Object.keys(record);
  } catch {
    return [];
  }
}

function safeHasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(record, key);
  } catch {
    return false;
  }
}

function safeReadProperty(record: Readonly<Record<string, unknown>>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return UNREADABLE_VALUE;
  }
}

const UNREADABLE_VALUE = Symbol('unreadable_tool_arg');
const TRUNCATED_CLONE_MARKER = Symbol('truncated_tool_arg_clone');

function cloneToolValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_COMPARE_DEPTH || seen.has(value)) return TRUNCATED_CLONE_MARKER;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => cloneToolValue(item, depth + 1, seen));
    }
    const copy: Record<string, unknown> = {};
    for (const key of safeOwnKeys(value as Readonly<Record<string, unknown>>)) {
      copy[key] = cloneToolValue(
        safeReadProperty(value as Readonly<Record<string, unknown>>, key),
        depth + 1,
        seen,
      );
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

function areToolValuesEqual(
  left: unknown,
  right: unknown,
  depth = 0,
  visited = new WeakMap<object, WeakSet<object>>(),
): boolean {
  if (isSentinelValue(left) || isSentinelValue(right)) return false;
  if (Object.is(left, right)) return true;
  if (!isObjectValue(left) || !isObjectValue(right) || depth >= MAX_COMPARE_DEPTH) return false;
  return areObjectValuesEqual(left, right, depth, visited);
}

function areObjectValuesEqual(
  left: object,
  right: object,
  depth: number,
  visited: WeakMap<object, WeakSet<object>>,
): boolean {
  const special = compareSpecialObjects(left, right);
  if (special !== undefined) return special;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (hasVisitedPair(visited, left, right)) return true;
  recordVisitedPair(visited, left, right);
  return Array.isArray(left) && Array.isArray(right)
    ? areArraysEqual(left, right, depth, visited)
    : areRecordsEqual(
        left as Readonly<Record<string, unknown>>,
        right as Readonly<Record<string, unknown>>,
        depth,
        visited,
      );
}

function isSentinelValue(value: unknown): boolean {
  return value === UNREADABLE_VALUE || value === TRUNCATED_CLONE_MARKER;
}

function isObjectValue(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

function compareSpecialObjects(left: object, right: object): boolean | undefined {
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime())
    );
  }
  if (left instanceof RegExp || right instanceof RegExp) {
    return (
      left instanceof RegExp &&
      right instanceof RegExp &&
      left.source === right.source &&
      left.flags === right.flags
    );
  }
  return undefined;
}

function areArraysEqual(
  left: readonly unknown[],
  right: readonly unknown[],
  depth: number,
  visited: WeakMap<object, WeakSet<object>>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => areToolValuesEqual(item, right[index], depth + 1, visited));
}

function areRecordsEqual(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
  depth: number,
  visited: WeakMap<object, WeakSet<object>>,
): boolean {
  const leftKeys = safeOwnKeys(left);
  if (leftKeys.length !== safeOwnKeys(right).length) return false;
  return leftKeys.every(
    (key) =>
      safeHasOwn(right, key) &&
      areToolValuesEqual(
        safeReadProperty(left, key),
        safeReadProperty(right, key),
        depth + 1,
        visited,
      ),
  );
}

function hasVisitedPair(
  visited: WeakMap<object, WeakSet<object>>,
  left: object,
  right: object,
): boolean {
  return visited.get(left)?.has(right) === true;
}

function recordVisitedPair(
  visited: WeakMap<object, WeakSet<object>>,
  left: object,
  right: object,
): void {
  let peers = visited.get(left);
  if (!peers) {
    peers = new WeakSet<object>();
    visited.set(left, peers);
  }
  peers.add(right);
}

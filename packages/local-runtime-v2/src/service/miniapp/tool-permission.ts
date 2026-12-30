import { homedir } from 'node:os';

import { miniAppPermissionId } from '@mavis/shared/miniapp-surface';
import {
  createToolPermissionContext,
  PermissionEngine,
  type PermissionRule,
} from '@mavis/permission';

import type { MetricsClient } from '../../infra/logging/metrics.js';
import {
  emitPermissionCheckMetric,
  engineDecisionSource,
  type PermissionDecisionSource,
} from '../permission/index.js';
import {
  type MiniAppToolApprovalDecision,
  type MiniAppToolApprovals,
  MINIAPP_TOOL_CALL_PERMISSION,
  MiniAppToolError,
  type MiniAppToolPermissions,
  type MiniAppToolRuleSnapshot,
  type MiniAppToolRuleVerdict,
} from './contracts.js';
import type { MiniAppGrants } from './grant/index.js';

/** What the gateway resolved a runtime name to; enough to judge and to show the prompt. */
export interface MiniAppToolJudgedTarget {
  readonly name: string;
  readonly kind: 'mcp' | 'connector';
  readonly owner: string;
  readonly tool: string;
  /** Host built-in tools skip the rules, as on the Agent path. */
  readonly builtin: boolean;
}

/** The judgement recorded in the audit log. */
export interface MiniAppToolJudgement {
  rule?: MiniAppToolRuleVerdict | 'builtin';
  /** This Mini App's grant for the tool, when it settled a global `ask`. */
  grant?: 'allow' | 'deny';
  decision?: MiniAppToolApprovalDecision | 'unavailable';
  /** "Always allow" could not be stored for this Mini App. */
  ruleWriteFailed?: boolean;
}

interface JudgePorts {
  readonly permissions: MiniAppToolPermissions | undefined;
  readonly approvals: MiniAppToolApprovals | undefined;
  /** This Mini App's own grants. Absent: no connector denial, no tool grant, nothing stored. */
  readonly grants: MiniAppGrants | undefined;
}

const ARGUMENTS_PREVIEW_MAX_CHARS = 2_000;

/**
 * The global Agent permission rule file and mode as Mini App `context.tool` reads them: global
 * rules only, because a Mini App Node call belongs to no Agent or session. The single definition;
 * the compatibility and host layers alias it as `V1MiniAppToolRules`.
 */
export interface MiniAppToolRuleFile {
  listGlobalRules(): Promise<readonly unknown[]>;
  /** The stored `permissionMode`, unparsed; the reader normalizes it like the Agent path. */
  readPermissionMode(): unknown;
  readPolicyOwner(): 'engine' | 'core';
  readDataDir(): string;
  /** Sink for `permission_check_total`; absent = no metrics. */
  readMetricsClient?(): Pick<MetricsClient, 'counter'> | undefined;
}

interface JudgedMiniAppToolCall {
  readonly verdict: MiniAppToolRuleVerdict;
  readonly source: PermissionDecisionSource;
}

/**
 * The Agent permission rules as they apply to `context.tool`: the same rule file and engine, but
 * only global rules and the global mode, read and never written. `auto` has no classifier here,
 * so its asks reach the Host prompt; `off` and `bypassPermissions` never ask, and only a deny
 * survives them. Only per-call checks reach `permission_check_total`: `snapshot()` previews
 * tools for `list()` / `request()`.
 */
export function createMiniAppToolPermissions(rules: MiniAppToolRuleFile): MiniAppToolPermissions {
  const engine = new PermissionEngine();
  const readJudge = async (mode: MiniAppPermissionMode) => {
    type Judge = (name: string, input: Readonly<Record<string, unknown>>) => JudgedMiniAppToolCall;
    if (mode === 'off') {
      const judge: Judge = () => ({ verdict: 'allow', source: 'mode_off' });
      return judge;
    }
    const dataDir = rules.readDataDir();
    const context = createToolPermissionContext({
      mode: mode === 'acceptEdits' ? 'default' : mode,
      rules: (await rules.listGlobalRules()) as PermissionRule[],
      // No workspace: path arguments outside the Host data dir ask, as outside a workspace.
      workingDirectory: dataDir,
      dataDir,
      homeDir: homedir(),
    });
    const policyOwner = rules.readPolicyOwner();
    const judge: Judge = (name, input) => {
      const decision = engine.checkPermission(name, { ...input }, context, { policyOwner });
      if (decision.behavior === 'ask' && mode === 'bypassPermissions') {
        return { verdict: 'allow', source: 'ask_gate_bypass' };
      }
      return { verdict: decision.behavior, source: engineDecisionSource(decision) };
    };
    return judge;
  };
  const currentMode = () => readPermissionMode(rules.readPermissionMode());
  const report = (mode: MiniAppPermissionMode, toolName: string, judged: JudgedMiniAppToolCall) =>
    emitPermissionCheckMetric(rules.readMetricsClient?.(), {
      mode,
      result: judged.verdict,
      source: judged.source,
      toolName,
      platform: process.platform,
    });
  return {
    check: async (name, input) => {
      const mode = currentMode();
      let judged: JudgedMiniAppToolCall;
      try {
        judged = (await readJudge(mode))(name, input);
      } catch (error) {
        // The caller turns an unreadable rule store into an ask.
        report(mode, name, { verdict: 'ask', source: 'store_unhealthy' });
        throw error;
      }
      report(mode, name, judged);
      return judged.verdict;
    },
    snapshot: async (): Promise<MiniAppToolRuleSnapshot> => {
      const judge = await readJudge(currentMode());
      return { check: (name, input) => judge(name, input).verdict };
    },
  };
}

/**
 * The rule a call to `target` meets now. Without a rules port every call counts as `ask`; a
 * rule store that cannot be read also asks, as on the Agent path.
 */
async function currentMiniAppToolRule(
  target: MiniAppToolJudgedTarget,
  permissions: MiniAppToolPermissions | undefined,
  input: Readonly<Record<string, unknown>> = {},
): Promise<MiniAppToolRuleVerdict> {
  if (target.builtin) return 'allow';
  if (!permissions) return 'ask';
  try {
    return await permissions.check(target.name, input);
  } catch {
    return 'ask';
  }
}

/**
 * A Connector this Mini App was denied stays closed through `tool.call` too. An allow of the
 * Connector is not passed on: its tools are still judged one by one. Read again at dispatch.
 */
export function connectorDenied(
  grants: MiniAppGrants | undefined,
  pluginId: string,
  target: MiniAppToolJudgedTarget,
): boolean {
  return (
    target.kind === 'connector' &&
    grants?.judge(pluginId, miniAppPermissionId('connector', target.owner)) === 'deny'
  );
}

/** This Mini App's grant for a tool the global rules leave at `ask`; `ask` when it has none. */
function toolGrant(
  grants: MiniAppGrants | undefined,
  pluginId: string,
  target: MiniAppToolJudgedTarget,
): MiniAppToolRuleVerdict {
  return grants?.judge(pluginId, MINIAPP_TOOL_CALL_PERMISSION, target.name) ?? 'ask';
}

/**
 * One call's permission step, after the `tool:call` switch: a denied Connector, then the Agent
 * rules (global only), then this Mini App's grant for the tool, then the Host prompt. "Always
 * allow" is stored for this Mini App only. Throws a not-dispatched `MiniAppToolError` when the
 * call may not run; without a prompt an `ask` cannot be answered and fails closed.
 */
export async function judgeMiniAppToolCall(
  ports: JudgePorts,
  input: {
    readonly target: MiniAppToolJudgedTarget;
    readonly pluginId: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
    readonly judgement: MiniAppToolJudgement;
  },
): Promise<void> {
  const { target, judgement, pluginId } = input;
  const verdict = await verdictBeforePrompt(ports, input);
  if (verdict === 'allow') return;
  if (verdict === 'deny') throw new MiniAppToolError('PERMISSION_DENIED');
  const answer = ports.approvals
    ? await ports.approvals.request({
        mode: 'call',
        pluginId,
        tools: [{ ...promptItem(target), argumentsPreview: previewArguments(input.arguments) }],
        signal: input.signal,
      })
    : 'unavailable';
  const decision = answer === 'unavailable' ? answer : answer.decision;
  judgement.decision = decision;
  if (decision === 'unavailable') throw new MiniAppToolError('TOOL_APPROVAL_REQUIRED');
  if (decision === 'deny') throw new MiniAppToolError('PERMISSION_DENIED');
  if (decision === 'allowAlways') {
    judgement.ruleWriteFailed = !rememberAllow(ports.grants, pluginId, target.name);
  }
}

/** Every step before the prompt, recording the global rule and the grant that decided. */
async function verdictBeforePrompt(
  ports: JudgePorts,
  input: {
    readonly target: MiniAppToolJudgedTarget;
    readonly pluginId: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly judgement: MiniAppToolJudgement;
  },
): Promise<MiniAppToolRuleVerdict> {
  const { target, judgement, pluginId } = input;
  if (connectorDenied(ports.grants, pluginId, target)) return 'deny';
  const rule = await currentMiniAppToolRule(target, ports.permissions, input.arguments);
  judgement.rule = target.builtin ? 'builtin' : rule;
  if (rule !== 'ask') return rule;
  const grant = toolGrant(ports.grants, pluginId, target);
  if (grant !== 'ask') judgement.grant = grant;
  return grant;
}

/**
 * `request()`: tools already allowed or denied stay out of the prompt; the user ticks which of
 * the rest to always allow for this Mini App. Returns the state of every target afterwards.
 */
export async function requestMiniAppToolPermissions(
  ports: JudgePorts,
  input: {
    readonly targets: readonly MiniAppToolJudgedTarget[];
    readonly pluginId: string;
    readonly signal: AbortSignal;
    /** Set when a ticked tool's grant could not be stored. */
    readonly judgement: Pick<MiniAppToolJudgement, 'ruleWriteFailed'>;
  },
): Promise<{
  readonly permissions: Record<string, MiniAppToolRuleVerdict>;
  readonly approvalRequired: boolean;
}> {
  const before = await currentRules(ports, input.pluginId, input.targets);
  const pending = input.targets.filter((target) => before[target.name] === 'ask');
  if (pending.length === 0) return { permissions: before, approvalRequired: false };
  const answer = ports.approvals
    ? await ports.approvals.request({
        mode: 'request',
        pluginId: input.pluginId,
        tools: pending.map(promptItem),
        signal: input.signal,
      })
    : 'unavailable';
  if (answer === 'unavailable') return { permissions: before, approvalRequired: true };
  if (answer.decision !== 'allowAlways') return { permissions: before, approvalRequired: false };
  const ticked = new Set(answer.names ?? []);
  for (const target of pending) {
    if (ticked.has(target.name) && !rememberAllow(ports.grants, input.pluginId, target.name)) {
      input.judgement.ruleWriteFailed = true;
    }
  }
  return {
    permissions: await currentRules(ports, input.pluginId, input.targets),
    approvalRequired: false,
  };
}

/**
 * What a call to each of `targets` would meet now, after the `tool:call` switch and before the
 * prompt, in the order `judgeMiniAppToolCall` judges. The rules are judged against one read of
 * the rule file: `list()` and `request()` judge many tools at once, while each call keeps its
 * own read. Same fallbacks as `currentMiniAppToolRule`.
 */
export async function currentMiniAppToolRules(
  ports: Pick<JudgePorts, 'permissions' | 'grants'>,
  pluginId: string,
  targets: readonly MiniAppToolJudgedTarget[],
): Promise<MiniAppToolRuleVerdict[]> {
  const snapshot = targets.some((target) => !target.builtin)
    ? await readRuleSnapshot(ports.permissions)
    : undefined;
  return targets.map((target) => {
    if (connectorDenied(ports.grants, pluginId, target)) return 'deny';
    if (target.builtin) return 'allow';
    const rule = snapshotRule(snapshot, target.name);
    return rule === 'ask' ? toolGrant(ports.grants, pluginId, target) : rule;
  });
}

function snapshotRule(
  snapshot: MiniAppToolRuleSnapshot | undefined,
  name: string,
): MiniAppToolRuleVerdict {
  if (!snapshot) return 'ask';
  try {
    return snapshot.check(name, {});
  } catch {
    return 'ask';
  }
}

async function readRuleSnapshot(
  permissions: MiniAppToolPermissions | undefined,
): Promise<MiniAppToolRuleSnapshot | undefined> {
  try {
    return await permissions?.snapshot();
  } catch {
    return undefined;
  }
}

async function currentRules(
  ports: JudgePorts,
  pluginId: string,
  targets: readonly MiniAppToolJudgedTarget[],
): Promise<Record<string, MiniAppToolRuleVerdict>> {
  const verdicts = await currentMiniAppToolRules(ports, pluginId, targets);
  return Object.fromEntries(
    targets.map((target, index) => [target.name, verdicts[index] ?? 'ask']),
  );
}

/**
 * "Always allow" for this Mini App only; the user's global rules are never written. A grant that
 * cannot be stored only costs a future prompt; the user's answer still holds.
 */
function rememberAllow(grants: MiniAppGrants | undefined, pluginId: string, name: string): boolean {
  if (!grants) return false;
  try {
    grants.allowTool(pluginId, name);
    return true;
  } catch {
    return false;
  }
}

const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'auto', 'off'] as const;

type MiniAppPermissionMode = (typeof PERMISSION_MODES)[number];

/** As the Agent path reads it: an unknown stored mode counts as `auto`. */
function readPermissionMode(value: unknown): MiniAppPermissionMode {
  return PERMISSION_MODES.find((mode) => mode === value) ?? 'auto';
}

function promptItem(target: MiniAppToolJudgedTarget) {
  return { name: target.name, kind: target.kind, owner: target.owner, tool: target.tool };
}

function previewArguments(value: Readonly<Record<string, unknown>>): string {
  let json: string;
  try {
    json = JSON.stringify(value, null, 2) ?? '{}';
  } catch {
    json = '{}';
  }
  return json.length > ARGUMENTS_PREVIEW_MAX_CHARS
    ? `${json.slice(0, ARGUMENTS_PREVIEW_MAX_CHARS)}…`
    : json;
}

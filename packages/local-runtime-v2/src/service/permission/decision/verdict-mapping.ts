/**
 * Pure mappings from engine, checker and classifier outcomes to the facade's
 * public decision shape. They hold no facade state.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentMessageProtocol } from '@mavis/agent-core/protocol/agent-message';
import {
  formatDecisionReason,
  reducePermissionClassifierDecision,
  renderConversationContext,
  type DecisionReason,
  type modeToAskPolicy,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRule,
  type ToolDenialSource,
  type UserLocaleHint,
  type WindowsNativeDeleteCommand,
} from '@mavis/permission';
import {
  createLearnedIntranetHostProbe,
  IntranetGuard,
  type DnsLookup,
} from '../../web-fetch/index.js';
import type { PermissionDecisionSource } from '../approval/permission-metrics.js';
import type { LocalRuntimeConfig } from '../../../infra/config/types.js';
import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import type {
  LocalPermissionCheckParams,
  LocalPermissionCheckResult,
  LocalPermissionMessageSource,
} from '../contracts.js';
import { readLocalPermissionMode } from '../request-contracts.js';
import type { LocalPermissionRuleStore } from '../rules/rules.js';
import { selectMatchingRule } from '../rules/rule-match.js';
import type { evaluateLocalPermissionCheck } from './checkers.js';

type LocalHardCheck = ReturnType<typeof evaluateLocalPermissionCheck>;

/** `web_fetch` only reads; a call naming any other method cannot be cleared without a card. */
const WEB_FETCH_READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Why `auto` needs no card for this call; the card reason stays the local-policy one. */
const PUBLIC_WEB_FETCH_ALLOW_REASON =
  'Allowed: web_fetch reads a public HTTP(S) URL that resolves outside this device and its private network.';

export function readPermissionPolicyOwner(value: unknown): 'engine' | 'core' {
  if (value === undefined || value === 'core') return 'core';
  return 'engine';
}

export function bashCommandLogFields(
  toolName: string,
  command: string | undefined,
): Record<string, string> {
  return toolName === 'bash' && command ? { command } : {};
}

export function normalizeEngineMode(mode: PermissionMode): PermissionMode {
  if (mode === 'acceptEdits') return 'default';
  return mode === 'off' ? 'bypassPermissions' : mode;
}

export interface WebFetchPolicyGuardOptions {
  /** Current profile data directory; learned intranet hosts live under `web-fetch/`. */
  readonly dataDir: () => string | undefined;
  readonly lookupImpl?: DnsLookup;
  readonly now?: () => number;
}

/**
 * Builds the read-only intranet guard behind the `auto`-mode `web_fetch` check.
 * Uses `dnsCacheTtlMs: 0` so OS DNS flushes on VPN connect/disconnect take
 * effect immediately instead of reusing a 60s cached public verdict.
 */
export function createWebFetchPolicyGuard(options: WebFetchPolicyGuardOptions): IntranetGuard {
  const isLearnedIntranetHost = createLearnedIntranetHostProbe({
    stateFilePath: () => {
      const dir = options.dataDir();
      return dir ? path.join(dir, 'web-fetch', 'intranet-hosts.json') : undefined;
    },
    ...(options.now ? { now: options.now } : {}),
  });
  return new IntranetGuard({
    isLearnedIntranetHost,
    dnsCacheTtlMs: 0,
    ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

/**
 * True only for a public HTTP(S) GET/HEAD that cannot reach this device or its
 * private network. Intranet literals, reserved suffixes, single-label names,
 * learned intranet hosts, private DNS answers, credentialed URLs, non-read
 * methods and resolver failures all return false so they keep asking.
 * @internal Exported only for focused tests.
 */
export async function isCardFreeWebFetch(
  input: Record<string, unknown>,
  guard: IntranetGuard,
): Promise<boolean> {
  if (!isWebFetchReadMethod(input.method)) return false;
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!url) return false;
  return (await guard.classify(url)) === 'forwardable';
}

function isWebFetchReadMethod(method: unknown): boolean {
  if (method === undefined) return true;
  return typeof method === 'string' && WEB_FETCH_READ_METHODS.has(method.toUpperCase());
}

/**
 * Bypass-immune local denials stop before the engine. The Bash checker then
 * evaluates individual subcommands, so a stored rejection of the complete
 * script is also honored before splitting it into those commands.
 */
export function resolveBoundaryDenial(input: {
  params: LocalPermissionCheckParams;
  localHardCheck: LocalHardCheck;
  recoverableNativeDelete: WindowsNativeDeleteCommand | undefined;
  rules: PermissionRule[];
  localeHint: UserLocaleHint;
}): LocalPermissionCheckResult | undefined {
  const { params, localHardCheck, recoverableNativeDelete, rules, localeHint } = input;
  if (
    localHardCheck?.behavior === 'deny' &&
    localHardCheck.denyKind === 'bypass-immune' &&
    !recoverableNativeDelete
  ) {
    return { behavior: 'deny', reason: localHardCheck.reason, denySource: 'safety-immune' };
  }
  const wholeScriptRule =
    params.toolName === 'bash'
      ? selectMatchingRule(rules, params.toolName, params.input)
      : undefined;
  if (wholeScriptRule?.ruleBehavior !== 'deny') return undefined;
  return {
    behavior: 'deny',
    reason: formatDecisionReason({ type: 'rule', rule: wholeScriptRule }, 'deny', localeHint),
    denySource: 'rule',
  };
}

export interface LocalPolicyVerdict {
  readonly verdict: LocalPermissionCheckResult;
  readonly source: Extract<PermissionDecisionSource, 'local_policy' | 'local_policy_public_allow'>;
}

/**
 * Resolves a local-policy check (`web_fetch`, `website_deploy`, sensitive
 * credential paths) when the engine would otherwise allow the call without an
 * explicit allow rule.
 *
 * Under `auto` (`on-request-llm`), an unruled `web_fetch` read that the guard
 * proves public is allowed directly (`local_policy_public_allow`), matching
 * `web_search`. Under `default` (`on-request`), or whenever an explicit rule or
 * non-public target applies, it remains an `ask` (`local_policy`).
 */
export async function resolveLocalPolicyVerdict(input: {
  askPolicy: ReturnType<typeof modeToAskPolicy>;
  localHardCheck: LocalHardCheck;
  decision: PermissionDecision;
  rules: PermissionRule[];
  params: LocalPermissionCheckParams;
  webFetchGuard: IntranetGuard;
}): Promise<LocalPolicyVerdict | undefined> {
  const { askPolicy, localHardCheck, decision, rules, params, webFetchGuard } = input;
  const matchedRule = selectMatchingRule(rules, params.toolName, params.input);
  if (
    !needsLocalPolicyReview(askPolicy, localHardCheck, decision) ||
    matchedRule?.ruleBehavior === 'allow'
  ) {
    return undefined;
  }
  if (
    params.toolName === 'web_fetch' &&
    askPolicy === 'on-request-llm' &&
    !matchedRule &&
    (await isCardFreeWebFetch(params.input, webFetchGuard))
  ) {
    return {
      verdict: { behavior: 'allow', reason: PUBLIC_WEB_FETCH_ALLOW_REASON },
      source: 'local_policy_public_allow',
    };
  }
  return {
    verdict: { behavior: 'ask', reason: localHardCheck.reason },
    source: 'local_policy',
  };
}

function needsLocalPolicyReview(
  askPolicy: ReturnType<typeof modeToAskPolicy>,
  localHardCheck: LocalHardCheck,
  decision: PermissionDecision,
): localHardCheck is NonNullable<LocalHardCheck> {
  return (
    askPolicy !== 'never' &&
    localHardCheck?.behavior === 'deny' &&
    localHardCheck.denyKind === 'policy' &&
    decision.behavior === 'allow' &&
    decision.reason.type !== 'rule'
  );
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

/**
 * Map an engine `deny` {@link DecisionReason} to its LLM-facing source tag.
 * A `rule` reason is a user-configured deny rule; everything else
 * (safetyCheck / dangerousRemoval / pathValidation / …) is a built-in safety
 * boundary. For a compound bash command the reason is a `subcommandResults`
 * map — we attribute it to the first `deny` subcommand's inner reason
 * (deny sorts first, matching {@link formatSubcommandDecisionReason}).
 */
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
): LocalPermissionCheckResult {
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

const SANDBOX_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'glob', 'grep', 'list']);

export interface PermissionWorkspaceResolverDeps {
  readonly configGetter: () => LocalRuntimeConfig;
  readonly getSessionById: (sessionId: string) => Promise<LocalSessionRecord | undefined>;
  readonly getLocalAgent: (
    agentName: string,
  ) => Promise<{ defaultWorkspaceDir?: string } | undefined>;
}

/**
 * Seeds `edit/write/apply_patch=allow` global rules when `permissionMode === 'acceptEdits'`.
 * Idempotent: each global rule is only added when missing.
 */
export async function seedAcceptEditsAliasRules(deps: {
  readonly configGetter: () => LocalRuntimeConfig;
  readonly ruleStore: LocalPermissionRuleStore;
}): Promise<void> {
  const mode = readLocalPermissionMode(deps.configGetter().permissionMode);
  if (mode !== 'acceptEdits') return;
  const existing = await deps.ruleStore.listRules({});
  const targets: Array<{ toolName: 'edit' | 'write' | 'apply_patch' }> = [
    { toolName: 'edit' },
    { toolName: 'write' },
    { toolName: 'apply_patch' },
  ];
  const missing = targets.filter(
    (target) =>
      !existing.some(
        (rule) =>
          rule.source === 'global' &&
          rule.ruleBehavior === 'allow' &&
          rule.ruleValue.toolName === target.toolName &&
          !rule.ruleValue.ruleContent,
      ),
  );
  if (missing.length === 0) return;
  await deps.ruleStore.applyUpdate({
    type: 'addRules',
    source: 'global',
    destination: 'global',
    behavior: 'allow',
    rules: missing,
  });
}

/** Built-in skill assets may be read without granting access to private runtime state. */
export function resolvePermissionSandboxAllowPaths(
  dataDir: string | undefined,
  toolName: string,
  workingDirectory: string,
  agentName?: string,
): string[] {
  if (!SANDBOX_READ_ONLY_TOOLS.has(toolName)) return [];

  const candidates: string[] = [];
  for (const root of [dataDir, path.join(homedir(), '.minimax')]) {
    if (!root) continue;
    candidates.push(
      path.resolve(root, 'skills'),
      path.resolve(root, '.builtin-skills'),
      path.resolve(root, 'ptc'),
    );
    if (agentName) candidates.push(path.resolve(root, 'agents', agentName, 'skills'));
  }
  const unique = Array.from(new Set(candidates));
  if (!workingDirectory) return unique;
  const resolvedWorkspace = path.resolve(workingDirectory);
  return unique.filter((candidate) => {
    const withSep = candidate.endsWith(path.sep) ? candidate : candidate + path.sep;
    return !resolvedWorkspace.startsWith(withSep) && resolvedWorkspace !== candidate;
  });
}

export async function resolvePermissionWorkingDirectory(
  deps: PermissionWorkspaceResolverDeps,
  sessionId: string | undefined,
  agentName: string | undefined,
): Promise<string> {
  let resolvedAgent = agentName;
  if (sessionId) {
    const session = await deps.getSessionById(sessionId);
    if (session?.workspaceDir) return session.workspaceDir;
    resolvedAgent = resolvedAgent ?? session?.agentName;
  }
  if (resolvedAgent) {
    const agent = await deps.getLocalAgent(resolvedAgent);
    if (agent?.defaultWorkspaceDir) return agent.defaultWorkspaceDir;
    return path.join(deps.configGetter().dataDir, 'agents', resolvedAgent, 'workspace');
  }
  return homedir();
}

/**
 * Resolves only an actual session or agent workspace. Never returns the general
 * permission-context fallback (`homeDir`/`dataDir`), because that fallback must
 * not become a write/delete safety boundary.
 */
export async function resolveExplicitPermissionWorkspaceDirectory(
  deps: Pick<PermissionWorkspaceResolverDeps, 'getSessionById' | 'getLocalAgent'>,
  sessionId: string | undefined,
  agentName: string | undefined,
): Promise<string | undefined> {
  let resolvedAgent = agentName;
  if (sessionId) {
    const session = await deps.getSessionById(sessionId);
    if (session?.workspaceDir) return session.workspaceDir;
    resolvedAgent = resolvedAgent ?? session?.agentName;
  }
  if (!resolvedAgent) return undefined;
  return (await deps.getLocalAgent(resolvedAgent))?.defaultWorkspaceDir;
}

export async function buildPermissionConversationContext(
  messageStore: LocalPermissionMessageSource | undefined,
  sessionId: string | undefined,
  inlineLatest?: AgentMessageProtocol[],
  inlineRecent?: AgentMessageProtocol[],
): Promise<string> {
  if (inlineLatest !== undefined || inlineRecent !== undefined) {
    return renderConversationContext({
      latestUserMessages: inlineLatest,
      recentMessages: inlineRecent,
    });
  }
  if (!sessionId || !messageStore) return '';
  try {
    const [latest, recent] = await Promise.all([
      messageStore.listRecentDisplayMessages(sessionId, {
        limit: 3,
        role: 'user',
        excludePermissionResponses: true,
      }),
      messageStore.listRecentDisplayMessages(sessionId, { limit: 5 }),
    ]);
    return renderConversationContext({
      latestUserMessages: latest,
      recentMessages: recent,
    });
  } catch {
    return '';
  }
}

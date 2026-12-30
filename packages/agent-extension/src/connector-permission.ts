import { posix, win32 } from 'node:path';

import {
  applyAskGate,
  AUTO_CLASSIFIER_TIMEOUT_MS_DEFAULT,
  buildLocalBypassImmuneDenyReason,
  buildLocalPermissionRuleContents,
  buildLocalPolicyDenyReason,
  buildPermissionToolDescription,
  classifyDenySource,
  createToolPermissionContext,
  detectMessagesLocale,
  formatAutoClassifierReason,
  formatDecisionReason,
  formatTimeoutSuffixSeconds,
  isOrdinaryFallbackAsk,
  localPermissionRuleToolName,
  mapClassifierRecommendation,
  modeToAskPolicy,
  parseScriptPlainCommands,
  PermissionEngine,
  registerDefaultCheckers,
  renderConversationContext,
  resolveBoundaryDenial,
  resolveLocalPolicyAsk,
  selectMatchingRule,
  serializeToolInput,
  type CloudClassifyVerdict,
  type HostHardCheckResult,
  type HostPermissionVerdictShape,
  type McpToolRuleSubject,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRule,
  type PermissionRuleMatcher,
  type RenderConversationContextInput,
  type ShellFamily,
  type UserLocaleHint,
} from '@mavis/permission';

export interface ConnectorPermissionBinding {
  readonly workspace_root: string;
  readonly compute_env_id?: string;
  readonly compute_env_kind?: string;
  readonly compute_env_name?: string;
  readonly os_platform?: string;
  readonly path_style?: string;
  readonly permission_enabled?: boolean;
  readonly permission_mode?: string;
}

export interface PersistedConnectorPermissionRule {
  readonly source: string;
  readonly behavior: string;
  readonly tool_name: string;
  readonly rule_content?: string;
  readonly matcher_json?: string;
}

export interface ProposedConnectorPermissionRule {
  readonly source: 'session' | 'global';
  readonly behavior: 'allow' | 'deny' | 'ask';
  readonly tool_name: string;
  readonly rule_content?: string;
  readonly matcher_json?: string;
}

export interface ComputeEnvClassifyRequest {
  readonly toolName: string;
  readonly input: string;
  readonly platform: string;
  readonly homeDir?: string;
  readonly workspaceRoot: string;
  readonly mode: 'auto';
  readonly conversationContext: string;
  readonly agentId?: string;
  readonly sessionId?: string;
}

export interface ComputeEnvPermissionCheckInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly agentName?: string;
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly permissionMode?: string;
  readonly rules?: readonly PermissionRule[];
  readonly trustedExactWritePaths?: readonly string[];
  readonly trustedWorkspaceRoots?: readonly string[];
  readonly sessionOwnedReadablePaths?: readonly string[];
  readonly trustedMcpRuleSubject?: McpToolRuleSubject;
  readonly conversationMessages?: RenderConversationContextInput;
  readonly shellFamily?: ShellFamily;
  readonly classifyViaCloud?: (req: ComputeEnvClassifyRequest) => Promise<CloudClassifyVerdict>;
  readonly classifyTimeoutMs?: number;
}

export type ConnectorPermissionVerdict =
  | {
      readonly behavior: 'allow';
      readonly reason: string;
      readonly rewrittenInput?: Record<string, unknown>;
    }
  | {
      readonly behavior: 'deny';
      readonly reason: string;
      readonly denySource?: 'rule' | 'safety' | 'safety-immune';
    }
  | {
      readonly behavior: 'ask';
      readonly reason: string;
      readonly ruleContents: readonly string[];
      readonly ruleMatchers?: readonly PermissionRuleMatcher[];
      readonly rewrittenInput?: Record<string, unknown>;
      readonly hookAutoApprovalEligible?: boolean;
      readonly permissionMode?: PermissionMode;
    };

let sharedEngine: PermissionEngine | undefined;

function getSharedPermissionEngine(): PermissionEngine {
  if (!sharedEngine) {
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    sharedEngine = engine;
  }
  return sharedEngine;
}

function pathImplFor(pathStyle: string | undefined, workspaceRoot: string): typeof posix {
  if (pathStyle === 'win32') return win32;
  return !posix.isAbsolute(workspaceRoot) && win32.isAbsolute(workspaceRoot) ? win32 : posix;
}

export function buildConnectorWorkspaceScopeKey(
  sessionId: string,
  envId: string,
  workspaceRoot: string,
  pathStyle?: string,
): string {
  const p = pathImplFor(pathStyle, workspaceRoot);
  const normWs =
    p === win32 ? p.normalize(workspaceRoot).toLowerCase() : p.normalize(workspaceRoot);
  const trimmed = normWs.length > 1 ? normWs.replace(/[/\\]+$/u, '') : normWs;
  return `${sessionId}::${envId}::${trimmed}`;
}

export function inferComputeEnvPlatform(
  binding: Pick<ConnectorPermissionBinding, 'os_platform' | 'path_style' | 'workspace_root'>,
): NodeJS.Platform {
  const os = binding.os_platform?.trim().toLowerCase() ?? '';
  if (os.startsWith('win') || binding.path_style === 'win32') return 'win32';
  if (!posix.isAbsolute(binding.workspace_root) && win32.isAbsolute(binding.workspace_root)) {
    return 'win32';
  }
  if (os.includes('darwin') || os.includes('mac') || binding.workspace_root.startsWith('/Users/')) {
    return 'darwin';
  }
  return 'linux';
}

export function inferComputeEnvHomeDir(
  workspaceRoot: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === 'win32') {
    const m = /^([A-Za-z]:[\\/]Users[\\/][^\\/]+)(?:[\\/]|$)/iu.exec(workspaceRoot);
    return m?.[1] ? win32.normalize(m[1]) : undefined;
  }
  const m = /^(\/Users\/[^/]+|\/home\/[^/]+)(?:\/|$)/u.exec(workspaceRoot);
  return m?.[1];
}

export function isComputeEnvPermissionEnabled(binding: ConnectorPermissionBinding): boolean {
  if (typeof binding.permission_enabled === 'boolean') {
    return binding.permission_enabled;
  }
  return binding.compute_env_kind === 'local_connector';
}

export function normalizeComputeEnvPermissionMode(
  rawMode: string | undefined,
  binding: ConnectorPermissionBinding,
): PermissionMode {
  if (rawMode === 'default' || rawMode === 'auto' || rawMode === 'bypassPermissions') {
    return rawMode;
  }
  if (rawMode === 'acceptEdits') return 'default';
  if (rawMode === 'off') return 'bypassPermissions';
  const fromBinding = binding.permission_mode;
  if (fromBinding === 'default' || fromBinding === 'auto' || fromBinding === 'bypassPermissions') {
    return fromBinding;
  }
  return binding.compute_env_kind === 'local_connector' ? 'auto' : 'bypassPermissions';
}

function normalizeEngineMode(mode: PermissionMode): PermissionMode {
  if (mode === 'acceptEdits') return 'default';
  return mode === 'off' ? 'bypassPermissions' : mode;
}

export function parsePersistedConnectorRules(
  rows: readonly PersistedConnectorPermissionRule[] | undefined,
): PermissionRule[] {
  if (!rows || rows.length === 0) return [];
  const parsed: PermissionRule[] = [];
  for (const row of rows) {
    const toolName = row.tool_name?.trim();
    if (!toolName) continue;
    const behavior =
      row.behavior === 'deny' || row.behavior === 'ask' || row.behavior === 'allow'
        ? row.behavior
        : 'allow';
    const source = row.source === 'global' ? 'global' : 'session';
    let matcher: PermissionRuleMatcher | undefined;
    if (row.matcher_json?.trim()) {
      try {
        const candidate = JSON.parse(row.matcher_json) as PermissionRuleMatcher;
        if (candidate && typeof candidate === 'object' && 'kind' in candidate) {
          matcher = candidate;
        }
      } catch {
        matcher = undefined;
      }
    }
    const ruleContent = row.rule_content?.trim() || undefined;
    parsed.push({
      source,
      ruleBehavior: behavior,
      ruleValue: {
        toolName,
        ...(ruleContent !== undefined ? { ruleContent } : {}),
        ...(matcher ? { matcher } : {}),
      },
    });
  }
  return parsed;
}

export function isClientSignedConnectorRule(
  row: Pick<PersistedConnectorPermissionRule, 'matcher_json'>,
): boolean {
  const raw = row.matcher_json?.trim();
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === 'object' && parsed.client_signed === true);
  } catch {
    return false;
  }
}

export function stampPersistedRuleClientSigned<
  T extends { readonly rule_content?: string; readonly matcher_json?: string },
>(rule: T, clientSigned: boolean): T {
  const raw = rule.matcher_json?.trim();
  let parsedObj: Record<string, unknown> | undefined;
  if (raw) {
    try {
      const candidate = JSON.parse(raw) as unknown;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsedObj = { ...(candidate as Record<string, unknown>) };
      }
    } catch {
      parsedObj = undefined;
    }
  }
  if (clientSigned) {
    const nextObj = parsedObj ? { ...parsedObj, client_signed: true } : { client_signed: true };
    return { ...rule, matcher_json: JSON.stringify(nextObj) };
  }
  if (!parsedObj || !('client_signed' in parsedObj)) {
    return rule;
  }
  delete parsedObj.client_signed;
  const remainingKeys = Object.keys(parsedObj);
  if (remainingKeys.length === 0) {
    const copy = { ...rule } as Record<string, unknown>;
    delete copy.matcher_json;
    return copy as T;
  }
  return { ...rule, matcher_json: JSON.stringify(parsedObj) };
}

function parseJsonArgvPattern(pattern: string): string[] | null {
  if (!pattern.startsWith('[') || !pattern.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(pattern) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((item): item is string => typeof item === 'string' && item.length > 0)
    ) {
      return parsed;
    }
  } catch {
    // not a JSON argv array
  }
  return null;
}

function hasUnquotedNewline(script: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && (ch === '\n' || ch === '\r')) {
      return true;
    }
  }
  return false;
}

function matchesJsonArgvAllowRules(rules: readonly PermissionRule[], trimmedCmd: string): boolean {
  if (hasUnquotedNewline(trimmedCmd)) return false;
  const commands = parseScriptPlainCommands(trimmedCmd);
  const cmdArgv = commands?.length === 1 ? commands[0] : undefined;
  if (!cmdArgv || cmdArgv.length === 0) return false;
  for (const rule of rules) {
    if (rule.ruleBehavior !== 'allow') continue;
    if (rule.ruleValue.toolName !== 'bash' && rule.ruleValue.toolName !== 'shell') continue;
    const raw = rule.ruleValue.ruleContent?.trim();
    if (!raw) continue;
    const prefixArgv = parseJsonArgvPattern(raw);
    if (!prefixArgv || cmdArgv.length < prefixArgv.length) continue;
    if (prefixArgv.every((tok, idx) => cmdArgv[idx] === tok)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a mandatory client-signed connector operation is covered by active
 * client-signed `allow` rules (reusing `@mavis/permission`'s `selectMatchingRule` for
 * structured `matcher_json`, `prefix:*`, single-level `/*`, exact paths, and shell
 * command separator checks, plus JSON argv prefix rules).
 *
 * Pre-MR or manually-saved cloud rules lacking `client_signed: true` never bypass
 * mandatory client-signed approval, while any `deny` / `ask` rule still takes precedence.
 */
export function matchesSignedConnectorAllowRules(params: {
  readonly rules: readonly PersistedConnectorPermissionRule[] | undefined;
  readonly toolName: string;
  readonly resolvedFsTargets?: readonly string[];
  readonly shellCommand?: string;
  readonly binding: Pick<
    ConnectorPermissionBinding,
    'os_platform' | 'path_style' | 'workspace_root'
  >;
}): boolean {
  if (!params.rules || params.rules.length === 0) return false;
  const eligibleRows = params.rules.filter(
    (row) => row.behavior !== 'allow' || isClientSignedConnectorRule(row),
  );
  const parsedRules = parsePersistedConnectorRules(eligibleRows);
  if (!parsedRules.some((r) => r.ruleBehavior === 'allow')) return false;

  const platform = inferComputeEnvPlatform(params.binding);

  if (params.shellCommand !== undefined) {
    const trimmedCmd = params.shellCommand.trim();
    if (!trimmedCmd) return false;
    const matched = selectMatchingRule(parsedRules, 'bash', { command: trimmedCmd }, platform);
    if (matched?.ruleBehavior === 'deny' || matched?.ruleBehavior === 'ask') {
      return false;
    }
    if (matched?.ruleBehavior === 'allow') {
      return true;
    }
    return matchesJsonArgvAllowRules(parsedRules, trimmedCmd);
  }

  const targets = params.resolvedFsTargets ?? [];
  if (targets.length === 0) return false;
  const normalizedFsTool =
    params.toolName === 'edit' || params.toolName === 'write' ? params.toolName : 'write';

  return targets.every((target) => {
    const directHit = selectMatchingRule(parsedRules, params.toolName, { path: target }, platform);
    const hit =
      directHit ??
      (normalizedFsTool !== params.toolName
        ? selectMatchingRule(parsedRules, normalizedFsTool, { path: target }, platform)
        : undefined);
    return hit?.ruleBehavior === 'allow';
  });
}

export function buildProposedPermissionRules(input: {
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  readonly ruleContents: readonly string[];
  readonly ruleMatchers?: readonly PermissionRuleMatcher[];
  readonly markClientSigned?: boolean;
}): {
  readonly displayRuleContents: string[];
  readonly proposedRules: ProposedConnectorPermissionRule[];
  readonly toolDescription?: string;
} {
  let effectiveContents = input.ruleContents.map((r) => r.trim()).filter(Boolean);
  if (effectiveContents.length === 0) {
    effectiveContents = buildLocalPermissionRuleContents(input.toolName, input.toolInput);
  }
  // Aligns 1:1 with Desktop `packages/local-runtime-v2/src/service/permission/request-contracts.ts:90`
  // (`allowAlwaysSupported: item.ruleContents.length > 0`): when `oneShotOnly` or high-sensitivity
  // checks produce empty `ruleContents`, never synthesize a wildcard `['*']` allow-all rule.
  const normalizedToolName = localPermissionRuleToolName(input.toolName);
  const proposedRules: ProposedConnectorPermissionRule[] = [];
  const safeDisplayContents: string[] = [];
  for (let index = 0; index < effectiveContents.length; index += 1) {
    const ruleContent = effectiveContents[index];
    if (!ruleContent || ruleContent === '*') continue;
    const matcher = input.ruleMatchers?.[index];
    const matcherJson = matcher ? JSON.stringify(matcher) : undefined;
    safeDisplayContents.push(ruleContent);
    const baseRule: ProposedConnectorPermissionRule = {
      source: 'session',
      behavior: 'allow',
      tool_name: normalizedToolName,
      ...(matcherJson ? { matcher_json: matcherJson } : { rule_content: ruleContent }),
    };
    proposedRules.push(
      input.markClientSigned ? stampPersistedRuleClientSigned(baseRule, true) : baseRule,
    );
  }
  const toolDescription = buildPermissionToolDescription(input.toolInput);
  return {
    displayRuleContents: safeDisplayContents,
    proposedRules,
    ...(toolDescription ? { toolDescription } : {}),
  };
}

function evaluateHostHardChecks(
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
  workspaceRoot: string,
  options: { homeDir?: string; platform: NodeJS.Platform },
): HostHardCheckResult | undefined {
  const immune = buildLocalBypassImmuneDenyReason(toolName, toolInput, workspaceRoot, options);
  if (immune) return { behavior: 'deny', reason: immune, denyKind: 'bypass-immune' };
  const policy = buildLocalPolicyDenyReason(toolName, toolInput);
  if (policy) return { behavior: 'deny', reason: policy, denyKind: 'policy' };
  return undefined;
}

function resolveLocaleHint(messages?: RenderConversationContextInput): UserLocaleHint {
  const inline = messages?.latestUserMessages ?? messages?.recentMessages;
  if (!inline || inline.length === 0) return 'unknown';
  return detectMessagesLocale([...inline]);
}

function mapCloudGatewayDecision(
  decision: PermissionDecision,
  gatewayVerdict: CloudClassifyVerdict,
  localeHint: UserLocaleHint,
  timeoutMs: number,
): HostPermissionVerdictShape {
  switch (gatewayVerdict.kind) {
    case 'allow':
      return mapClassifierRecommendation(
        decision,
        'allow',
        formatAutoClassifierReason('allow', gatewayVerdict.reasonLocalized, localeHint),
        'core',
      );
    case 'block':
    case 'confirm':
      return mapClassifierRecommendation(
        decision,
        'ask',
        formatAutoClassifierReason(gatewayVerdict.kind, gatewayVerdict.reasonLocalized, localeHint),
        'core',
      );
    case 'timeout':
    default:
      return mapClassifierRecommendation(
        decision,
        'ask',
        formatAutoClassifierReason(
          'timeout',
          gatewayVerdict.reasonLocalized || formatTimeoutSuffixSeconds(timeoutMs),
          localeHint,
        ),
        'core',
      );
  }
}

function finalizeConnectorVerdict(
  rawVerdict: HostPermissionVerdictShape,
  rawMode: PermissionMode,
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
): ConnectorPermissionVerdict {
  const gated = applyAskGate(rawVerdict, rawMode);
  if (gated.behavior === 'allow') {
    return {
      behavior: 'allow',
      reason: gated.reason,
      ...(gated.rewrittenInput ? { rewrittenInput: gated.rewrittenInput } : {}),
    };
  }
  if (gated.behavior === 'deny') {
    return {
      behavior: 'deny',
      reason: gated.reason,
      ...(gated.denySource ? { denySource: gated.denySource } : {}),
    };
  }
  const fallbackRules =
    gated.ruleContents && gated.ruleContents.length > 0
      ? [...gated.ruleContents]
      : buildLocalPermissionRuleContents(toolName, toolInput);
  return {
    behavior: 'ask',
    reason: gated.reason,
    ruleContents: fallbackRules,
    ...(gated.ruleMatchers ? { ruleMatchers: gated.ruleMatchers } : {}),
    ...(gated.rewrittenInput ? { rewrittenInput: gated.rewrittenInput } : {}),
    ...(gated.hookAutoApprovalEligible ? { hookAutoApprovalEligible: true } : {}),
    permissionMode: rawMode,
  };
}

/**
 * Evaluate a tool call against a Compute Environment's permission policy using
 * the exact same PermissionEngine, checkers, rule matcher, auto-classifier
 * reducer, and bypassPermissions ask-gate as Desktop LocalPermissionFacade.
 */
export async function evaluateComputeEnvToolPermission(
  input: ComputeEnvPermissionCheckInput,
  binding: ConnectorPermissionBinding,
): Promise<ConnectorPermissionVerdict> {
  if (!isComputeEnvPermissionEnabled(binding)) {
    return {
      behavior: 'allow',
      reason: 'Compute environment does not gate tool permissions',
    };
  }

  const rawMode = normalizeComputeEnvPermissionMode(input.permissionMode, binding);
  const mode = normalizeEngineMode(rawMode);
  const askPolicy = modeToAskPolicy(mode);
  const platform = inferComputeEnvPlatform(binding);
  const homeDir = inferComputeEnvHomeDir(binding.workspace_root, platform);
  const rules = [...(input.rules ?? [])];
  const localeHint = resolveLocaleHint(input.conversationMessages);
  const plainInput = input.toolInput as Record<string, unknown>;

  const localHardCheck = evaluateHostHardChecks(
    input.toolName,
    input.toolInput,
    binding.workspace_root,
    { ...(homeDir ? { homeDir } : {}), platform },
  );
  const boundaryDenial = resolveBoundaryDenial({
    params: { toolName: input.toolName, input: plainInput },
    localHardCheck,
    rules,
    localeHint,
    platform,
  });
  if (boundaryDenial) {
    return finalizeConnectorVerdict(boundaryDenial, rawMode, input.toolName, input.toolInput);
  }

  const pathImpl = platform === 'win32' ? win32 : posix;
  const effectiveHomeDir = homeDir ?? '';
  const effectiveDataDir = effectiveHomeDir ? pathImpl.join(effectiveHomeDir, '.minimax') : '';
  const isReadOnlyTool =
    input.toolName === 'read' ||
    input.toolName === 'glob' ||
    input.toolName === 'grep' ||
    input.toolName === 'list';
  const sandboxAllowPaths =
    isReadOnlyTool && effectiveDataDir
      ? [
          pathImpl.join(effectiveDataDir, 'skills'),
          pathImpl.join(effectiveDataDir, '.builtin-skills'),
          pathImpl.join(effectiveDataDir, 'ptc'),
          ...(input.agentName
            ? [pathImpl.join(effectiveDataDir, 'agents', input.agentName, 'skills')]
            : []),
        ]
      : [];

  const ctx = createToolPermissionContext({
    mode,
    nativeDelete: true,
    rules,
    workingDirectory: binding.workspace_root,
    allowedWorkingPaths: [...(input.trustedWorkspaceRoots ?? [])],
    sandboxAllowPaths,
    trustedExactWritePaths: [...(input.trustedExactWritePaths ?? [])],
    sessionOwnedReadablePaths: [...(input.sessionOwnedReadablePaths ?? [])],
    dataDir: effectiveDataDir,
    homeDir: effectiveHomeDir,
    agentName: input.agentName,
    sessionId: input.sessionId,
    platform,
    shellFamily: input.shellFamily ?? 'posix',
  });

  const engine = getSharedPermissionEngine();
  const decision = engine.checkPermission(input.toolName, plainInput, ctx, {
    policyOwner: 'core',
    ...(input.trustedMcpRuleSubject ? { mcpRuleSubject: input.trustedMcpRuleSubject } : {}),
  });

  const policyAsk = resolveLocalPolicyAsk({
    askPolicy,
    localHardCheck,
    decision,
    rules,
    params: { toolName: input.toolName, input: plainInput },
    platform,
  });
  if (policyAsk) {
    return finalizeConnectorVerdict(policyAsk, rawMode, input.toolName, input.toolInput);
  }

  if (decision.behavior === 'allow') {
    return finalizeConnectorVerdict(
      {
        behavior: 'allow',
        reason: formatDecisionReason(decision.reason, 'allow', localeHint),
        ...(decision.rewrittenInput ? { rewrittenInput: decision.rewrittenInput } : {}),
      },
      rawMode,
      input.toolName,
      input.toolInput,
    );
  }

  if (decision.behavior === 'deny') {
    return finalizeConnectorVerdict(
      {
        behavior: 'deny',
        reason: formatDecisionReason(decision.reason, 'deny', localeHint),
        denySource: classifyDenySource(decision.reason),
      },
      rawMode,
      input.toolName,
      input.toolInput,
    );
  }

  const baseAsk: HostPermissionVerdictShape = {
    behavior: 'ask',
    reason: formatDecisionReason(decision.reason, 'ask', localeHint),
    ruleContents: decision.ruleContents,
    ruleMatchers: decision.ruleMatchers,
    rewrittenInput: decision.rewrittenInput,
    ...(isOrdinaryFallbackAsk(decision.reason) ? { hookAutoApprovalEligible: true } : {}),
  };

  if (askPolicy === 'never') {
    return finalizeConnectorVerdict(baseAsk, rawMode, input.toolName, input.toolInput);
  }

  if (askPolicy === 'deny') {
    return finalizeConnectorVerdict(
      {
        behavior: 'deny',
        reason: `Denied by dontAsk permission mode: ${baseAsk.reason}`,
        denySource: 'rule',
      },
      rawMode,
      input.toolName,
      input.toolInput,
    );
  }

  if (askPolicy === 'on-request' || decision.skipAutoClassifier || !input.classifyViaCloud) {
    return finalizeConnectorVerdict(baseAsk, rawMode, input.toolName, input.toolInput);
  }

  const timeoutMs = input.classifyTimeoutMs ?? AUTO_CLASSIFIER_TIMEOUT_MS_DEFAULT;
  const conversationContext = input.conversationMessages
    ? renderConversationContext(input.conversationMessages)
    : '';

  let gatewayVerdict: CloudClassifyVerdict;
  try {
    gatewayVerdict = await input.classifyViaCloud({
      toolName: input.toolName,
      input: serializeToolInput(input.toolName, plainInput),
      platform,
      ...(homeDir ? { homeDir } : {}),
      workspaceRoot: binding.workspace_root,
      mode: 'auto',
      conversationContext,
      agentId: input.agentName,
      sessionId: input.sessionId,
    });
  } catch {
    const errVerdict = mapClassifierRecommendation(
      decision,
      'ask',
      formatAutoClassifierReason('timeout', formatTimeoutSuffixSeconds(timeoutMs), localeHint),
      'core',
    );
    return finalizeConnectorVerdict(errVerdict, rawMode, input.toolName, input.toolInput);
  }

  const classified = mapCloudGatewayDecision(decision, gatewayVerdict, localeHint, timeoutMs);
  return finalizeConnectorVerdict(classified, rawMode, input.toolName, input.toolInput);
}

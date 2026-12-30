/**
 * Runtime-boundary deletion and path safety. These checks run before any
 * permission-mode shortcut, so `off`, bypass, persisted rules and user
 * approval cannot authorize an unrecoverable delete or a protected-path write.
 */
import os from 'node:os';
import path from 'node:path';
import type {
  modeToAskPolicy,
  PermissionRule,
  ShellFamily,
  WindowsNativeDeleteCommand,
} from '@mavis/permission';
import { parseWindowsNativeDelete, windowsTrashLauncherPath } from '@mavis/permission';

import type { LocalRuntimeConfig } from '../../../infra/config/types.js';

import {
  inspectTrashRuntime,
  isGitBashTrashLauncherTrusted,
} from '../../../infra/process/ensure-trash-script.js';
import { inspectAndRepairWindowsTrashRuntimeAsync } from '../../../infra/process/repair-windows-trash-runtime.js';
import type { LocalPermissionCheckParams, LocalPermissionCheckResult } from '../contracts.js';
import { canonicalPath } from '../protected-roots/canonical-paths.js';
import { matchesPermissionPathPattern } from '../rules/rule-match.js';
import {
  findProtectedRootDenial,
  findProtectedRootMatches,
  type ProtectedRootMatch,
} from '../protected-roots/protected-roots.js';
import {
  liveRuntimeStateProtectedRoots,
  protectedRuntimeAskRoots,
} from '../protected-roots/runtime-state.js';
import {
  resolveAllRequestWriteTargets,
  writesPaths,
  type ProtectedFileWriteTarget,
  type ProtectedWriteTargetAction,
} from '../protected-roots/write-targets.js';
import { readPermissionCommand, type LocalPermissionCheckerInput } from './checker-input.js';
import {
  buildLocalBypassImmuneDenyReason,
  evaluateLocalPermissionCheck,
  evaluateWindowsPathSafetyCheck,
} from './checkers.js';
import {
  findWindowsDeleteReason,
  resolveWindowsShellFamily,
  isRecoverableDeleteInsideWorkspace,
  isDeleteLikeCommand,
  commandContainsRmSegment,
  hasPosixSubstitutionDelete,
  hasUntrustedMavisTrashExecutable,
  everyDeleteSegmentIsSafelyRewritable,
  needsWindowsPathSafetyCheck,
} from './windows/delete-policy.js';

export interface WindowsHardSafetyResult {
  denial?: LocalPermissionCheckResult;
  recoverableNativeDelete?: WindowsNativeDeleteCommand;
  workingDirectory?: string;
}

/** The facade dependencies this boundary reads; kept narrow so it stays testable alone. */
export interface RuntimeSafetyDeps {
  readonly configGetter: () => LocalRuntimeConfig;
  /** Actual shell family used by the host executor; unknown keeps native delete fail-closed. */
  readonly shellFamily?: ShellFamily;
  /** Host shutdown state so queued Windows trash probes stop before spawning new workers. */
  readonly isShuttingDown?: () => boolean;
  /** Test-only trash health probe override; production invokes this runtime's CMD launcher. */
  readonly trashRuntimeProbe?: (scriptPath: string, launcherPath: string) => boolean;
  resolveExplicitWorkspaceDirectory(
    sessionId: string | undefined,
    agentName: string | undefined,
  ): Promise<string | undefined>;
  resolveWorkingDirectory(
    sessionId: string | undefined,
    agentName: string | undefined,
  ): Promise<string>;
}

/** One permission request as seen by the runtime safety boundary. */
export interface RuntimeSafetyRequest {
  readonly params: LocalPermissionCheckParams;
  readonly platform: NodeJS.Platform;
  readonly command: string | undefined;
  /** Snapshot of Permission.nativeDelete; native mode skips only the trash rewrite. */
  readonly nativeDelete: boolean;
  /** TUI startup opt-out; it skips only the broad command and path checks. */
  readonly skipWindowsHardSafetyChecks: boolean;
}

/**
 * Remembers the last resolved `trustedShellFamily` per Session so non-Bash
 * tools keep a stable `permission.context` without probing host fallback shells.
 */
export function createSessionShellMemory(maxEntries = 256) {
  const bySession = new Map<string, 'posix' | 'powershell'>();
  return {
    remember(sessionId: string, family: 'posix' | 'powershell' | undefined): void {
      if (!family) return;
      bySession.delete(sessionId);
      bySession.set(sessionId, family);
      if (bySession.size > maxEntries) {
        const oldest = bySession.keys().next().value;
        if (oldest !== undefined) bySession.delete(oldest);
      }
    },
    forget(sessionId: string): void {
      bySession.delete(sessionId);
    },
    resolve(
      params: Pick<LocalPermissionCheckParams, 'toolName' | 'sessionId' | 'trustedShellFamily'>,
      hasShellResolver: boolean,
      readHostShellFamily: () => ShellFamily | undefined,
      platform: NodeJS.Platform = process.platform,
    ): ShellFamily {
      if (params.trustedShellFamily !== undefined) return params.trustedShellFamily;
      const remembered = params.sessionId ? bySession.get(params.sessionId) : undefined;
      if (remembered !== undefined) return remembered;
      if (platform === 'win32' && hasShellResolver && params.toolName !== 'bash') return 'unknown';
      return readHostShellFamily() ?? 'unknown';
    },
  };
}

/**
 * Shell facts every local checker call of one permission request shares.
 * Evaluate `readHostShellFamily` lazily so bound sessions with
 * `trustedShellFamily` never trigger fallback host shell detection.
 */
export function runtimeCheckerShell(
  readHostShellFamily: () => ShellFamily | undefined,
  params: Pick<LocalPermissionCheckParams, 'toolName' | 'trustedShellFamily'>,
  nativeDelete: boolean,
): Pick<
  LocalPermissionCheckerInput,
  'shellFamily' | 'recoverableRm' | 'trustedShellFamily' | 'nativeDelete'
> {
  const bash = params.toolName === 'bash';
  const hostShellFamily =
    !bash || params.trustedShellFamily !== undefined ? undefined : readHostShellFamily();
  return {
    shellFamily:
      params.trustedShellFamily ?? hostShellFamily ?? (nativeDelete ? 'unknown' : undefined),
    recoverableRm: !nativeDelete && bash,
    trustedShellFamily: params.trustedShellFamily,
    nativeDelete: nativeDelete && bash,
  };
}

/** Deletes always go through the engine so they can be rewritten to the trash launcher. */
export function needsDeleteRewrite(
  request: Pick<RuntimeSafetyRequest, 'params' | 'platform' | 'command' | 'nativeDelete'>,
): boolean {
  const { params, platform, command, nativeDelete } = request;
  if (nativeDelete || command === undefined) return false;
  if (platform === 'win32')
    return isDeleteLikeCommand(command, params.trustedShellFamily === 'posix');
  return ['darwin', 'linux'].includes(platform) && commandContainsRmSegment(command);
}

function windowsHardSafetyContext(
  recoverableNativeDelete: WindowsHardSafetyResult['recoverableNativeDelete'],
  workingDirectory: string | undefined,
): WindowsHardSafetyResult {
  return {
    ...(recoverableNativeDelete ? { recoverableNativeDelete } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
  };
}

const RECOVERABLE_DELETE_INSTRUCTION =
  'Deletion intent detected. Do not bypass this denial with another permanent delete command, wrapper, script, or filesystem API. ' +
  'Retry only through a simple, top-level recoverable deletion that the runtime can route through its trusted mavis-trash launcher.';
const UNAVAILABLE_TRASH_INSTRUCTION =
  'Deletion intent detected. The target was not deleted. Do not fall back to any permanent delete command, wrapper, script, or filesystem API. ' +
  'Re-check mavis-trash availability before retrying and use only the trusted local-runtime launcher. ' +
  'If mavis-trash remains unavailable, tell the user that the target must be removed manually.';

function safetyDenial(reason: string): WindowsHardSafetyResult {
  return { denial: { behavior: 'deny', reason, denySource: 'safety-immune' } };
}

/**
 * Delete-like commands must reach a healthy, trusted mavis-trash launcher and
 * stay rewritable. The opt-out never skips these checks: they are what keeps
 * an allowed delete recoverable. A Git Bash session additionally requires its
 * own launcher to hold the exact bundled bytes.
 */
async function evaluateWindowsTrashDelete(
  deps: RuntimeSafetyDeps,
  command: string,
  shell: { readonly family: ReturnType<typeof resolveWindowsShellFamily>; readonly posix: boolean },
): Promise<WindowsHardSafetyResult | undefined> {
  const dataDir = deps.configGetter().dataDir;
  const trash = await inspectAndRepairWindowsTrashRuntimeAsync(dataDir, deps.trashRuntimeProbe, {
    isShuttingDown: deps.isShuttingDown,
  });
  if (!trash.available || (shell.posix && !isGitBashTrashLauncherTrusted(dataDir))) {
    const unavailableReason = trash.available
      ? 'Git Bash launcher missing or changed'
      : trash.reason;
    return safetyDenial(
      `Local hard safety policy blocked deletion: the Windows mavis-trash launcher is unavailable (${unavailableReason}). The agent must not fall back to a permanent delete command. ${UNAVAILABLE_TRASH_INSTRUCTION}`,
    );
  }
  const launcherPath = windowsTrashLauncherPath(dataDir, shell.posix);
  if (hasUntrustedMavisTrashExecutable(command, launcherPath, shell.posix)) {
    return safetyDenial(
      `Local hard safety policy blocked deletion: bare or non-canonical mavis-trash is untrusted because PATH/CWD may select a different executable. The target was not deleted. Retry with one top-level rm command; the runtime will use the trusted launcher at "${launcherPath}". Do not bypass this with a permanent delete command, wrapper, script, or filesystem API.`,
    );
  }
  if (!everyDeleteSegmentIsSafelyRewritable(command, launcherPath, shell.family, shell.posix)) {
    return safetyDenial(
      `Local hard safety policy blocked a wrapped or compound Windows delete command that cannot be safely rewritten. Use the trusted local-runtime mavis-trash launcher for recoverable removal. ${RECOVERABLE_DELETE_INSTRUCTION}`,
    );
  }
  return undefined;
}

/**
 * A bare native delete runs in the host executor shell. A trusted POSIX
 * session never lends that CMD/PowerShell family to its own commands.
 */
function hostDeleteShell(
  deps: RuntimeSafetyDeps,
  params: LocalPermissionCheckParams,
): ShellFamily | undefined {
  return params.trustedShellFamily === 'posix'
    ? undefined
    : (params.trustedShellFamily ?? deps.shellFamily);
}

/**
 * Runtime-boundary Windows safety net. It runs before permission mode handling,
 * so `off`, bypass, persisted rules and user approval cannot bypass it.
 * The startup opt-out skips broad command/path checks. While native deletion
 * is disabled, trash health/trust checks and recoverable-delete metadata remain.
 */
async function evaluateWindowsDeleteSafety(
  deps: RuntimeSafetyDeps,
  request: RuntimeSafetyRequest,
): Promise<WindowsHardSafetyResult> {
  const { command, params, nativeDelete, skipWindowsHardSafetyChecks } = request;
  // Path safety parses targets independently; only recoverable mode needs a rewrite.
  if (!command || nativeDelete) return {};
  const posix = params.trustedShellFamily === 'posix';
  if (posix && hasPosixSubstitutionDelete(command)) {
    return safetyDenial(
      `Local hard safety policy blocked deletion inside a Bash substitution. ${RECOVERABLE_DELETE_INSTRUCTION}`,
    );
  }
  const shellFamily = resolveWindowsShellFamily(command, hostDeleteShell(deps, params));
  const recoverableNativeDelete = parseWindowsNativeDelete(command, shellFamily);

  const permanentDeleteReason = skipWindowsHardSafetyChecks
    ? undefined
    : findWindowsDeleteReason(command, Boolean(recoverableNativeDelete));
  if (permanentDeleteReason) {
    return safetyDenial(
      `Local hard safety policy blocked ${params.toolName}: ${permanentDeleteReason}. Use mavis-trash for recoverable removal; permanent Windows delete commands are not allowed. ${RECOVERABLE_DELETE_INSTRUCTION}`,
    );
  }
  if (isDeleteLikeCommand(command, posix)) {
    const trashDenial = await evaluateWindowsTrashDelete(deps, command, {
      family: shellFamily,
      posix,
    });
    if (trashDenial) return trashDenial;
  }
  return { recoverableNativeDelete };
}

/**
 * A trusted POSIX session Shell owns its own path checks, so only a
 * non-POSIX command may skip the path block as "no Windows path policy needed".
 */
function skipsWindowsPathPolicy(deps: RuntimeSafetyDeps, request: RuntimeSafetyRequest): boolean {
  const { params, command } = request;
  if (command !== undefined && params.trustedShellFamily === 'posix') return false;
  return !needsWindowsPathSafetyCheck(
    params.toolName,
    params.input,
    command,
    command === undefined ? undefined : (params.trustedShellFamily ?? deps.shellFamily),
  );
}

export async function evaluateWindowsHardSafety(
  deps: RuntimeSafetyDeps,
  request: RuntimeSafetyRequest,
): Promise<WindowsHardSafetyResult> {
  const { params, platform, skipWindowsHardSafetyChecks } = request;
  if (platform !== 'win32') return {};
  const deleteSafety = await evaluateWindowsDeleteSafety(deps, request);
  if (deleteSafety.denial) return deleteSafety;
  const { recoverableNativeDelete } = deleteSafety;
  // The startup opt-out skips the path block for every shell.
  if (skipWindowsHardSafetyChecks || skipsWindowsPathPolicy(deps, request)) {
    return recoverableNativeDelete ? { recoverableNativeDelete } : {};
  }

  const workingDirectory = await deps.resolveExplicitWorkspaceDirectory(
    params.sessionId,
    params.agentName,
  );
  const pathSafety = evaluateWindowsPathSafetyCheck({
    toolName: params.toolName,
    input: params.input,
    workspaceDir: workingDirectory,
    additionalWorkspaceDirs: params.trustedAdditionalWorkingPaths,
    platform,
    ...runtimeCheckerShell(() => deps.shellFamily, params, request.nativeDelete),
  });
  const recoverableInsideWorkspace =
    recoverableNativeDelete !== undefined &&
    workingDirectory !== undefined &&
    isRecoverableDeleteInsideWorkspace(
      recoverableNativeDelete.targets,
      workingDirectory,
      params.trustedAdditionalWorkingPaths,
    );
  // A `policy` finding is not a runtime boundary: the facade turns it into a
  // confirmation under default/auto, and Full mode may allow it.
  if (pathSafety?.denyKind === 'bypass-immune' && !recoverableInsideWorkspace) {
    return safetyDenial(pathSafety.reason);
  }
  return windowsHardSafetyContext(recoverableNativeDelete, workingDirectory);
}

/**
 * Native deletion skips only the recoverable-trash rewrite. Keep shared
 * UNC/root/home safety ahead of the off-mode short-circuit on every host.
 */
export async function evaluateNativeDeleteSafety(
  deps: RuntimeSafetyDeps,
  request: RuntimeSafetyRequest,
  windowsHardSafety: WindowsHardSafetyResult,
): Promise<WindowsHardSafetyResult> {
  const { params, platform, skipWindowsHardSafetyChecks } = request;
  const workingDirectory =
    platform !== 'win32' && windowsHardSafety.workingDirectory === undefined
      ? await deps.resolveWorkingDirectory(params.sessionId, params.agentName)
      : windowsHardSafety.workingDirectory;
  const nativeHardCheck = evaluateLocalPermissionCheck({
    toolName: params.toolName,
    input: params.input,
    workspaceDir: workingDirectory,
    additionalWorkspaceDirs: params.trustedAdditionalWorkingPaths,
    platform,
    skipWindowsHardSafetyChecks,
    ...runtimeCheckerShell(() => deps.shellFamily, params, true),
  });
  if (nativeHardCheck?.behavior === 'deny' && nativeHardCheck.denyKind === 'bypass-immune') {
    return safetyDenial(nativeHardCheck.reason);
  }
  return {
    ...windowsHardSafety,
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
  };
}

/**
 * POSIX rm relies on the bundled trash script for recoverability. Keep this
 * health boundary ahead of permission-mode shortcuts so deletion cannot
 * silently fall back to an irreversible shell command.
 */
export function evaluatePosixTrashSafety(
  configGetter: () => LocalRuntimeConfig,
  platform: NodeJS.Platform,
  command: string | undefined,
): LocalPermissionCheckResult | undefined {
  if (
    (platform !== 'darwin' && platform !== 'linux') ||
    command === undefined ||
    !commandContainsRmSegment(command)
  ) {
    return undefined;
  }

  const dataDir = configGetter().dataDir;
  const trash = inspectTrashRuntime(dataDir, platform);
  if (trash.available) return undefined;
  const scriptPath = path.join(dataDir, 'bin', 'mavis-trash');
  return {
    behavior: 'deny',
    reason:
      'Recoverable deletion is unavailable, so this delete was blocked rather than ' +
      `performed permanently (${trash.reason ?? 'health check failed'}).\n` +
      `Runtime script: ${scriptPath}\n` +
      'How to restore it:\n' +
      `  1. Remove ${scriptPath} and restart the app — startup re-seeds the script.\n` +
      '  2. If it fails again, verify the runtime data directory is writable and not ' +
      'mounted noexec, and that the script keeps its execute bit.\n' +
      "  3. Two app versions sharing one data directory overwrite each other's script; " +
      'close the other version, then restart.',
    denySource: 'safety-immune',
  };
}

/**
 * Enforces live open database/socket protected roots (`behavior: 'deny'`) at the
 * facade runtime-safety boundary ahead of `off` and `bypassPermissions`, so an
 * open SQLite WAL database cannot be corrupted while the app is running.
 */
export async function evaluateRuntimeProtectedRootSafety(
  deps: RuntimeSafetyDeps,
  params: LocalPermissionCheckParams,
  resolvedWorkingDirectory?: string,
  options?:
    | boolean
    | {
        readonly recoverableNativeDelete?: boolean;
        readonly rawMode?: import('@mavis/permission').PermissionMode;
      },
): Promise<LocalPermissionCheckResult | undefined> {
  if (!writesPaths(params.toolName)) return undefined;
  const recoverableNativeDelete =
    typeof options === 'boolean' ? options : Boolean(options?.recoverableNativeDelete);
  const rawMode = typeof options === 'object' ? options.rawMode : undefined;
  const workspaceDir =
    resolvedWorkingDirectory ??
    (await deps.resolveWorkingDirectory(params.sessionId, params.agentName));
  if (!recoverableNativeDelete) {
    const bypassImmuneReason = buildLocalBypassImmuneDenyReason(
      params.toolName,
      params.input,
      workspaceDir,
    );
    if (bypassImmuneReason) {
      return { behavior: 'deny', reason: bypassImmuneReason, denySource: 'safety-immune' };
    }
  }
  const dataDir = deps.configGetter().dataDir?.trim();
  if (!dataDir) return undefined;
  const request = {
    toolName: params.toolName,
    toolInput: params.input,
    trustedExactWritePaths: params.trustedExactWritePaths,
  };
  const denial = await findProtectedRootDenial(
    liveRuntimeStateProtectedRoots(dataDir),
    { workspaceDir },
    request,
  );
  if (denial) {
    return { behavior: 'deny', reason: denial.reason, denySource: 'safety-immune' };
  }
  return rawMode === 'off'
    ? findOffModeProtectedAskDenial(dataDir, workspaceDir, request)
    : undefined;
}

async function findOffModeProtectedAskDenial(
  dataDir: string,
  workspaceDir: string,
  request: {
    readonly toolName: string;
    readonly toolInput: Record<string, unknown>;
    readonly trustedExactWritePaths?: readonly string[];
  },
): Promise<LocalPermissionCheckResult | undefined> {
  const [askMatch] = await findProtectedRootMatches(
    protectedRuntimeAskRoots(dataDir),
    { workspaceDir },
    request,
    { stopAfterFirst: true },
  );
  if (!askMatch) return undefined;
  return {
    behavior: 'deny',
    reason: `Denied by off permission mode: ${askMatch.reason}`,
    denySource: 'safety-immune',
  };
}

export interface ProtectedRuntimeAskVerdict {
  readonly verdict: LocalPermissionCheckResult;
  readonly source: 'local_policy' | 'rule_allow' | 'mode_dont_ask';
}

/**
 * Enforces Protected-Path `ask` entries (`auth/` & sign-in/integration credentials):
 * static global/agent allow rules, auto-mode classification, and `bypassPermissions`
 * cannot silently approve them, while explicit session-scoped user approvals allow them.
 */
export async function evaluateProtectedRuntimeAskSafety(
  deps: RuntimeSafetyDeps,
  params: LocalPermissionCheckParams,
  options: {
    readonly rules: readonly PermissionRule[];
    readonly sessionApprovalRules?: readonly PermissionRule[];
    readonly workingDirectory: string;
    readonly askPolicy: ReturnType<typeof modeToAskPolicy>;
    readonly hasLocalPolicyCheck?: boolean;
    readonly rewrittenInput?: Record<string, unknown>;
  },
): Promise<ProtectedRuntimeAskVerdict | undefined> {
  if (!writesPaths(params.toolName)) return undefined;
  const dataDir = deps.configGetter().dataDir?.trim();
  if (!dataDir) return undefined;
  const matches = await findProtectedRootMatches(
    protectedRuntimeAskRoots(dataDir),
    { workspaceDir: options.workingDirectory },
    {
      toolName: params.toolName,
      toolInput: params.input,
      trustedExactWritePaths: params.trustedExactWritePaths,
    },
  );
  if (matches.length === 0) return undefined;

  const approvalPool = options.sessionApprovalRules ?? options.rules;
  const sessionAllowRules = approvalPool.filter(
    (rule) => rule.source === 'session' && rule.ruleBehavior === 'allow',
  );
  const unapproved = matches.filter(
    (match) => !isSingleProtectedMatchSessionApproved(params, match, sessionAllowRules),
  );
  const firstUnapproved = unapproved[0];
  if (!firstUnapproved) {
    return resolveAllProtectedMatchesApprovedVerdict(params, matches, options);
  }
  if (options.askPolicy === 'deny') {
    return {
      verdict: {
        behavior: 'deny',
        reason: `Denied by dontAsk permission mode: ${firstUnapproved.reason}`,
        denySource: 'rule',
      },
      source: 'mode_dont_ask',
    };
  }
  const hasUntargeted = unapproved.some((match) => match.hasUntargetedHit);
  const unapprovedTargetActions = hasUntargeted
    ? []
    : unapproved
        .flatMap((match) => match.matchedTargetActions)
        .filter(
          (entry) =>
            !isProtectedTargetActionSessionApproved(params.toolName, entry, sessionAllowRules),
        );
  const suggestions = buildProtectedAskSuggestions(params, unapprovedTargetActions);
  return {
    verdict: {
      behavior: 'ask',
      protectedRootAsk: true,
      reason: firstUnapproved.reason,
      ...suggestions,
      ...(options.rewrittenInput ? { rewrittenInput: options.rewrittenInput } : {}),
    },
    source: 'local_policy',
  };
}

/**
 * When every hit Protected-Path `ask` root is session-approved, only return an
 * immediate `allow` if 100% of the request's write targets belong to the approved
 * protected set and no other local policy check triggered; otherwise return
 * `undefined` so the caller still enforces any `ask`/`deny` on other targets.
 */
function resolveAllProtectedMatchesApprovedVerdict(
  params: LocalPermissionCheckParams,
  matches: readonly ProtectedRootMatch[],
  options: {
    readonly rules: readonly PermissionRule[];
    readonly workingDirectory: string;
    readonly hasLocalPolicyCheck?: boolean;
    readonly rewrittenInput?: Record<string, unknown>;
  },
): ProtectedRuntimeAskVerdict | undefined {
  if (params.toolName === 'bash' || options.hasLocalPolicyCheck) return undefined;
  if (matches.some((match) => match.hasUntargetedHit)) return undefined;
  const allTargets = resolveAllRequestWriteTargets(
    { workspaceDir: options.workingDirectory },
    { toolName: params.toolName, toolInput: params.input },
  );
  if (!allTargets || allTargets.length === 0) return undefined;
  if (hasExplicitAskRuleForTargets(options.rules, params.toolName, allTargets)) return undefined;
  const approvedSet = new Set(matches.flatMap((match) => match.matchedTargets));
  if (!allTargets.every((target) => approvedSet.has(target))) return undefined;
  return {
    verdict: {
      behavior: 'allow',
      reason: 'Allowed by explicit user approval in this session.',
      ...(options.rewrittenInput ? { rewrittenInput: options.rewrittenInput } : {}),
    },
    source: 'rule_allow',
  };
}

function hasExplicitAskRuleForTargets(
  rules: readonly PermissionRule[],
  toolName: string,
  targets: readonly string[],
): boolean {
  return rules.some((rule) => ruleRequestsAskOnTargets(rule, toolName, targets));
}

function ruleRequestsAskOnTargets(
  rule: PermissionRule,
  toolName: string,
  targets: readonly string[],
): boolean {
  if (rule.ruleBehavior !== 'ask') return false;
  const { toolName: ruleTool, matcher, ruleContent } = rule.ruleValue;
  if (ruleTool !== toolName && ruleTool !== 'fs') return false;
  if (!matcher) {
    const trimmed = ruleContent?.trim();
    return !trimmed || targets.some((target) => matchesPermissionPathPattern(target, trimmed));
  }
  if (matcher.kind === 'tool') return true;
  if (matcher.kind !== 'path') return false;
  const pattern = matcher.pattern.trim();
  return targets.some((target) => matchesPermissionPathPattern(target, pattern));
}

function buildProtectedAskSuggestions(
  params: LocalPermissionCheckParams,
  targetActions: readonly ProtectedFileWriteTarget[],
): Pick<LocalPermissionCheckResult, 'ruleContents' | 'ruleMatchers'> {
  if (targetActions.length > 0) {
    const grouped = aggregateProtectedTargetActions(targetActions);
    return {
      ruleContents: grouped.map((entry) => entry.path),
      ruleMatchers: grouped.map((entry) => ({
        kind: 'path' as const,
        pattern: entry.path,
        actions: [...entry.actions],
      })),
    };
  }
  const command = readPermissionCommand(params.input)?.trim();
  if (!command) return {};
  return {
    ruleContents: [command],
    ruleMatchers: [{ kind: 'command' as const, pattern: command }],
  };
}

function aggregateProtectedTargetActions(
  entries: readonly ProtectedFileWriteTarget[],
): Array<{ readonly path: string; readonly actions: readonly ProtectedWriteTargetAction[] }> {
  const byPath = new Map<string, Set<ProtectedWriteTargetAction>>();
  for (const entry of entries) {
    let actions = byPath.get(entry.path);
    if (!actions) {
      actions = new Set<ProtectedWriteTargetAction>();
      byPath.set(entry.path, actions);
    }
    actions.add(entry.action);
  }
  return [...byPath.entries()].map(([targetPath, actions]) => ({
    path: targetPath,
    actions: [...actions],
  }));
}

function isSingleProtectedMatchSessionApproved(
  params: LocalPermissionCheckParams,
  match: ProtectedRootMatch,
  sessionAllowRules: readonly PermissionRule[],
): boolean {
  if (sessionAllowRules.length === 0) return false;
  if (params.toolName === 'bash' || match.hasUntargetedHit) {
    const command = readPermissionCommand(params.input)?.trim();
    if (!command) return false;
    return sessionAllowRules.some(
      (rule) =>
        rule.ruleValue.toolName === 'bash' && readSessionRulePattern(rule, 'command') === command,
    );
  }
  if (match.matchedTargetActions.length === 0) return false;
  return match.matchedTargetActions.every((entry) =>
    isProtectedTargetActionSessionApproved(params.toolName, entry, sessionAllowRules),
  );
}

function isProtectedTargetActionSessionApproved(
  toolName: string,
  target: ProtectedFileWriteTarget,
  sessionAllowRules: readonly PermissionRule[],
): boolean {
  return sessionAllowRules.some((rule) => sessionRuleCoversProtectedTarget(rule, toolName, target));
}

function sessionRuleCoversProtectedTarget(
  rule: PermissionRule,
  toolName: string,
  target: ProtectedFileWriteTarget,
): boolean {
  if (!sessionRuleAllowsPathAction(rule, toolName, target.action)) return false;
  const pattern = readSessionRulePattern(rule, 'path');
  if (!pattern || pattern === '*') return false;
  return matchesExactSessionPathPattern(target.path, pattern);
}

function sessionRuleAllowsPathAction(
  rule: PermissionRule,
  toolName: string,
  action: ProtectedWriteTargetAction,
): boolean {
  const ruleTool = rule.ruleValue.toolName;
  if (ruleTool !== toolName && ruleTool !== 'fs') return false;
  const matcher = rule.ruleValue.matcher;
  if (!matcher) return true;
  if (matcher.kind !== 'path') return false;
  return matcher.actions === undefined || matcher.actions.includes(action);
}

/**
 * Only exact file-path approvals waive Protected-Path `ask`: directory wildcards
 * (such as `~/.minimax/**` persisted after editing `config.yaml`) never silently
 * exempt `permission.json*`, prompt overrides, or credential files.
 */
function matchesExactSessionPathPattern(target: string, pattern: string): boolean {
  if (/[*?]/.test(pattern)) return false;
  const resolved = path.resolve(expandTildePattern(pattern));
  return target === canonicalPath(resolved) || target === resolved;
}

function expandTildePattern(pattern: string): string {
  const home = os.homedir();
  if (pattern === '~') return home;
  if (pattern.startsWith('~/') || pattern.startsWith('~\\')) {
    return path.join(home, pattern.slice(2));
  }
  return pattern;
}

function readSessionRulePattern(
  rule: PermissionRule,
  expectedKind: 'path' | 'command',
): string | undefined {
  const matcher = rule.ruleValue.matcher;
  if (matcher) {
    if (matcher.kind === 'tool' || matcher.kind !== expectedKind) return undefined;
    return matcher.pattern.trim() || undefined;
  }
  const content = rule.ruleValue.ruleContent?.trim();
  return content && content !== '*' ? content : undefined;
}

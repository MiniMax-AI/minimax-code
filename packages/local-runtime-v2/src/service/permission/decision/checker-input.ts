import type { ShellFamily } from '@mavis/permission';

/**
 * Distinguishes two flavours of local deny so the facade can honour
 * `bypassPermissions` ('始终允许'):
 *
 *   - `bypass-immune` — UNC/SMB share access + recursive deletion of root /
 *     home directories. Stays a deny across every askPolicy because no user
 *     toggle should make these reachable.
 *
 *   - `policy` — sensitive credential paths (`~/.ssh`, `~/.aws`, `*.pem`, …).
 *     These route to the LLM gate / user confirmation, not a flat
 *     deny. The facade demotes a `policy` deny to ask under default/auto
 *     so the cloud gateway or the user can clear it; under bypass we let
 *     the engine's own allow-lists take over.
 *
 * The local checker never returns an ask: ordinary approval prompts belong
 * to the permission engine.
 */
type LocalPermissionDenyKind = 'bypass-immune' | 'policy';

/** A path-safety verdict: `policy` asks for confirmation, `bypass-immune` never runs. */
export interface PathSafetyFinding {
  readonly reason: string;
  readonly denyKind: LocalPermissionDenyKind;
}

export interface LocalPermissionCheckerResult {
  behavior: 'deny';
  reason: string;
  denyKind: LocalPermissionDenyKind;
}

export interface LocalPermissionCheckerInput {
  toolName: string;
  input: Record<string, unknown>;
  workspaceDir?: string;
  /** Project folders of this Turn; recursive writes inside them need no extra proof. */
  additionalWorkspaceDirs?: readonly string[];
  platform?: NodeJS.Platform;
  /** Only skips Windows path policy; the remaining local checks still run. */
  skipWindowsHardSafetyChecks?: boolean;
  shellFamily?: ShellFamily;
  /** Trusted caller guarantees top-level rm goes through the recoverable rewrite. */
  recoverableRm?: boolean;
  /** Trusted snapshot of Permission.nativeDelete for a Bash call. Delete operands
   *  are then denied only when positively identified as a drive root, protected
   *  Windows directory or (recursively) the home directory; anything else is left
   *  to ordinary permissions. Absent keeps the strict operand proof. */
  nativeDelete?: boolean;
  /** Trusted snapshot of the session shell. Only ever populated from the session
   *  snapshot / resolver path; never set from tool input, platform guess or user
   *  preference to avoid widening the deny surface based on untrusted sources. */
  trustedShellFamily?: 'posix' | 'cmd' | 'powershell';
  /** Internal script-analysis context. The caller computes it from the resolved
   *  shell semantics, not from tool input or platform detection. */
  uncertainWorkingDirectory?: boolean;
}

export function readPermissionCommand(input: Record<string, unknown>): string | undefined {
  if (typeof input.command === 'string') return input.command;
  return typeof input.cmd === 'string' ? input.cmd : undefined;
}

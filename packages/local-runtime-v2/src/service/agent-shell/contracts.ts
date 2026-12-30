export type AgentShellPreference = 'auto' | 'powershell' | 'git-bash';
export type AgentShellFamily = 'pwsh' | 'windows-powershell' | 'git-bash';

export interface AgentShellCandidate {
  readonly family: AgentShellFamily;
  readonly available: boolean;
  readonly version?: string;
  readonly executablePath?: string;
  readonly reason?: string;
}

export interface ResolvedAgentShell {
  readonly schemaVersion: 1;
  readonly requestedPreference: AgentShellPreference;
  readonly family: AgentShellFamily;
  readonly executablePath: string;
  readonly version: string;
  readonly resolvedAt: number;
}

/** Captured without waiting for discovery; the preference survives restarts before binding. */
export interface AgentShellCapture {
  readonly agentShell?: ResolvedAgentShell;
  readonly agentShellPreference?: AgentShellPreference;
}

export interface AgentShellStatus {
  readonly supported: boolean;
  readonly preference: AgentShellPreference;
  readonly candidates: readonly AgentShellCandidate[];
  readonly effective?: AgentShellCandidate;
}

export interface AgentShellDetector {
  detect(): Promise<readonly AgentShellCandidate[]>;
  validate(shell: ResolvedAgentShell): Promise<AgentShellCandidate>;
}

export function parseAgentShellPreference(value: unknown): AgentShellPreference {
  if (value === 'auto' || value === 'powershell' || value === 'git-bash') return value;
  throw new Error('AGENT_SHELL_CONFIG_INVALID: unknown shell preference');
}

export function toPermissionShellFamily(shell: {
  readonly family: AgentShellFamily;
}): 'posix' | 'powershell' {
  return shell.family === 'git-bash' ? 'posix' : 'powershell';
}

export function selectAgentShell(
  preference: AgentShellPreference,
  candidates: readonly AgentShellCandidate[],
): AgentShellCandidate | undefined {
  const orders: Record<AgentShellPreference, readonly AgentShellFamily[]> = {
    auto: ['pwsh', 'windows-powershell', 'git-bash'],
    powershell: ['pwsh', 'windows-powershell'],
    'git-bash': ['git-bash'],
  };
  const order = orders[preference];
  return order
    .flatMap((family) => candidates.filter((item) => item.family === family))
    .find((item) => item.available && item.executablePath && item.version);
}

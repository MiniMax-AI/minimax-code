import { logger } from '@mavis/shared/local-runtime-logging';
import {
  parseAgentShellPreference,
  selectAgentShell,
  type AgentShellCandidate,
  type AgentShellCapture,
  type AgentShellDetector,
  type AgentShellPreference,
  type AgentShellStatus,
  type ResolvedAgentShell,
} from './contracts.js';

export interface AgentShellServiceOptions {
  readonly platform: NodeJS.Platform;
  readonly detector: AgentShellDetector;
  readonly preferences: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  readonly nowMs?: () => number;
  /**
   * Edge-triggered: true while shell discovery runs. The host uses it to explain a Runtime
   * that stopped responding during discovery; a throwing observer never affects detection.
   */
  readonly onDiscoveryActivityChanged?: ((active: boolean) => void) | undefined;
}

interface ShellSession extends AgentShellCapture {
  readonly sessionId: string;
  readonly parentSessionId?: string | null;
}

interface SessionPort {
  get(sessionId: string): Promise<ShellSession | undefined>;
  save(sessionId: string, shell: ResolvedAgentShell): Promise<unknown>;
}

const PREFERENCE_KEY = 'agent-command-shell-preference';
const DISCOVERY_TTL_MS = 30_000;
/** A failed same-family rebind is not retried before this, so a removed shell stays a fast error. */
const REBIND_RETRY_MS = DISCOVERY_TTL_MS;

/** Expose only bounded reason codes, never probe output or private executable paths. */
function executionFailureReason(candidate: AgentShellCandidate | undefined): string {
  if (candidate?.available)
    return candidate.version ? 'binding-mismatch' : 'unexpected-shell-version';
  switch (candidate?.reason) {
    case 'not-installed':
    case 'not-git-for-windows':
    case 'unexpected-shell-version':
    case 'probe-timed-out':
    case 'probe-access-denied':
      return candidate.reason;
    default:
      return 'probe-failed';
  }
}

/** Only detector failures are recoverable; preference and Session storage errors must propagate. */
class AgentShellDetectionError extends Error {}

/** The execution probe must confirm the exact persisted family and path. */
function matchesBinding(
  shell: ResolvedAgentShell,
  candidate: AgentShellCandidate | undefined,
): candidate is AgentShellCandidate & { readonly version: string } {
  return Boolean(
    candidate?.available &&
    candidate.version &&
    candidate.family === shell.family &&
    candidate.executablePath === shell.executablePath,
  );
}

function sameExecutable(a: ResolvedAgentShell, b: ResolvedAgentShell): boolean {
  return a.family === b.family && a.executablePath === b.executablePath;
}

/**
 * Profile-local discovery and session bindings; never changes shell on command failure.
 * The only rebind is to the same family after the bound executable has disappeared.
 */
export class AgentShellService {
  private sessions?: SessionPort;
  private preferenceOperation: Promise<unknown> = Promise.resolve();
  private sessionOperation: Promise<unknown> = Promise.resolve();
  private discovery?: Promise<readonly AgentShellCandidate[]>;
  private warming?: Promise<void>;
  /** Shared across Sessions because rediscovery itself is shared. */
  private rebindRetryAt = 0;
  private discovered?: {
    readonly candidates: readonly AgentShellCandidate[];
    readonly expiresAt: number;
  };
  private readonly nowMs: () => number;

  constructor(private readonly options: AgentShellServiceOptions) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  bindSessions(sessions: SessionPort): void {
    this.sessions = sessions;
  }

  /** Only caches discovery; no background Session writes or preference mutations. */
  warmup(): void {
    if (this.options.platform !== 'win32' || this.warming) return;
    this.warming = this.warmupDiscovery();
  }

  private async warmupDiscovery(): Promise<void> {
    try {
      await this.discover();
    } catch {
      logger.warn({}, '[agent-shell] background discovery failed; Bash can retry');
    } finally {
      this.warming = undefined;
    }
  }

  private async readPreference(): Promise<AgentShellPreference> {
    const raw = await this.options.preferences.get(PREFERENCE_KEY);
    return raw === undefined || raw === null ? 'auto' : parseAgentShellPreference(raw);
  }

  private async serializePreference<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.preferenceOperation;
    let release!: () => void;
    this.preferenceOperation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  status(refresh = false): Promise<AgentShellStatus> {
    return this.serializePreference(() => this.readStatus(refresh));
  }

  private async readStatus(refresh = false): Promise<AgentShellStatus> {
    let preference = await this.readPreference();
    if (this.options.platform !== 'win32') return { supported: false, preference, candidates: [] };
    const candidates = await this.discover(refresh);
    if (preference !== 'auto' && !selectAgentShell(preference, candidates)) {
      await this.options.preferences.set(PREFERENCE_KEY, 'auto');
      preference = 'auto';
    }
    const effective = selectAgentShell(preference, candidates);
    return { supported: true, preference, candidates, ...(effective ? { effective } : {}) };
  }

  setPreference(value: unknown): Promise<AgentShellStatus> {
    return this.serializePreference(async () => {
      if (this.options.platform !== 'win32') throw new Error('AGENT_SHELL_UNSUPPORTED_PLATFORM');
      const preference = parseAgentShellPreference(value);
      const status = await this.readStatus(true);
      const resolvedPreference = selectAgentShell(preference, status.candidates)
        ? preference
        : 'auto';
      await this.options.preferences.set(PREFERENCE_KEY, resolvedPreference);
      return {
        ...status,
        preference: resolvedPreference,
        effective: selectAgentShell(resolvedPreference, status.candidates),
      };
    });
  }

  /** Freeze selection intent at creation, even when discovery has not completed yet. */
  async captureNew(parentSessionId?: string | null): Promise<AgentShellCapture> {
    if (this.options.platform !== 'win32') return {};
    if (parentSessionId) {
      const agentShell = await this.resolveSession(parentSessionId);
      return {
        agentShellPreference: await this.readSessionPreference(parentSessionId),
        ...(agentShell ? { agentShell } : {}),
      };
    }
    this.warmup();
    // Do not queue behind status()/setPreference(), which may be waiting for a probe.
    // The committed preference at this read is the new Session's immutable intent.
    const agentShellPreference = await this.readPreference();
    const agentShell = this.capture(agentShellPreference, this.cachedCandidates() ?? []);
    return { agentShellPreference, ...(agentShell ? { agentShell } : {}) };
  }

  /** Chat/preparation never joins discovery or a Bash wait, including another Session's wait. */
  async resolveSession(sessionId: string): Promise<ResolvedAgentShell | undefined> {
    if (this.options.platform !== 'win32') return undefined;
    const shell = await this.serializeSession(() => this.resolveStoredSession(sessionId));
    if (!shell) this.warmup();
    return shell;
  }

  /** Bash-only barrier, before permission parsing. Waiting happens outside the binding lock. */
  async ensureSession(sessionId: string): Promise<ResolvedAgentShell | undefined> {
    if (this.options.platform !== 'win32') return undefined;
    const shell = await this.serializeSession(() => this.resolveStoredSession(sessionId));
    if (shell) return shell;
    let candidates: readonly AgentShellCandidate[];
    try {
      candidates = await this.discover();
    } catch (error) {
      if (error instanceof AgentShellDetectionError) return undefined;
      throw error;
    }
    // Re-read under the short lock: a sibling may already have bound the ancestor.
    return this.serializeSession(() => this.resolveStoredSession(sessionId, new Set(), candidates));
  }

  private cachedCandidates(): readonly AgentShellCandidate[] | undefined {
    return this.discovered && this.discovered.expiresAt > this.nowMs()
      ? this.discovered.candidates
      : undefined;
  }

  private discover(refresh = false): Promise<readonly AgentShellCandidate[]> {
    if (this.discovery) return this.discovery;
    const cached = this.cachedCandidates();
    if (!refresh && cached) return Promise.resolve(cached);
    this.discovery = this.runDiscovery();
    return this.discovery;
  }

  private async runDiscovery(): Promise<readonly AgentShellCandidate[]> {
    // Publish the in-flight promise before invoking even a synchronously throwing detector.
    await Promise.resolve();
    this.reportDiscoveryActivity(true);
    try {
      const candidates = await this.options.detector.detect();
      this.discovered = {
        candidates,
        expiresAt:
          this.nowMs() + (candidates.some((item) => item.available) ? DISCOVERY_TTL_MS : 0),
      };
      return candidates;
    } catch (error) {
      this.discovered = undefined;
      throw new AgentShellDetectionError('AGENT_SHELL_DETECTION_FAILED', { cause: error });
    } finally {
      this.discovery = undefined;
      this.reportDiscoveryActivity(false);
    }
  }

  /** Discovery is single-flight, so one boolean edge describes it completely. */
  private reportDiscoveryActivity(active: boolean): void {
    try {
      this.options.onDiscoveryActivityChanged?.(active);
    } catch (error) {
      logger.warn(
        { active, error: error instanceof Error ? error.message : String(error) },
        '[agent-shell] discovery activity observer failed',
      );
    }
  }

  private async serializeSession<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionOperation;
    let release!: () => void;
    this.sessionOperation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /**
   * Actual execution still validates the fixed binary; failure never selects another shell
   * family. When the bound executable no longer exists (for example a PowerShell MSI install
   * replaced by MSIX), the Session is rebound to a discovered executable of the same family.
   * A timed-out probe only means the machine did not finish the fixed probe in time (for Git Bash
   * it may not have got past `git.exe --version`, and an externally killed probe also reports a
   * timeout). The binding was already validated when it was captured, so a slow machine runs the
   * command with that shell instead of failing every Bash call; the command keeps its own timeout.
   */
  async resolveForExecution(sessionId: string): Promise<ResolvedAgentShell | undefined> {
    if (this.options.platform !== 'win32') return undefined;
    const shell = await this.ensureSession(sessionId);
    if (!shell) throw new Error('AGENT_SHELL_UNAVAILABLE: install PowerShell or Git for Windows');
    const candidate = await this.probe(shell);
    if (matchesBinding(shell, candidate)) return { ...shell, version: candidate.version };
    const reason = executionFailureReason(candidate);
    if (reason === 'probe-timed-out') {
      logger.warn(
        { sessionId, family: shell.family, reason },
        '[agent-shell] execution shell probe timed out; running with the bound shell',
      );
      return shell;
    }
    if (reason === 'not-installed') {
      const rebound = await this.rebindMissingShell(sessionId, shell);
      if (rebound) return rebound;
    }
    logger.warn(
      { sessionId, family: shell.family, reason },
      '[agent-shell] execution shell validation failed',
    );
    const recovery =
      reason === 'not-installed'
        ? `install ${shell.family} again and retry; no new conversation is needed`
        : `make sure ${shell.family} starts normally on this computer and retry; no new conversation is needed`;
    throw new Error(
      `AGENT_SHELL_UNAVAILABLE: ${shell.family} (${reason}); ${recovery}; conversation and other tools remain available`,
    );
  }

  private async probe(shell: ResolvedAgentShell): Promise<AgentShellCandidate | undefined> {
    try {
      return await this.options.detector.validate(shell);
    } catch {
      return undefined;
    }
  }

  /**
   * Same family only, so the conversation's shell syntax never changes. Fresh discovery is
   * shared by every Session and is skipped for REBIND_RETRY_MS after it found nothing.
   */
  private async rebindMissingShell(
    sessionId: string,
    shell: ResolvedAgentShell,
  ): Promise<ResolvedAgentShell | undefined> {
    let rebound = await this.validatedReplacement(shell, this.cachedCandidates() ?? []);
    if (!rebound) {
      if (this.nowMs() < this.rebindRetryAt) return undefined;
      let candidates: readonly AgentShellCandidate[] = [];
      try {
        candidates = await this.discover(true);
      } catch (error) {
        if (!(error instanceof AgentShellDetectionError)) throw error;
      }
      rebound = await this.validatedReplacement(shell, candidates);
    }
    if (!rebound) {
      this.rebindRetryAt = this.nowMs() + REBIND_RETRY_MS;
      return undefined;
    }
    const next = rebound;
    return this.serializeSession(async () => {
      const current = (await this.requireSession(sessionId)).agentShell;
      // A concurrent execution in this Session already replaced the missing binding.
      if (current && !sameExecutable(current, shell)) return current;
      await this.sessions!.save(sessionId, next);
      logger.info(
        { sessionId, family: next.family },
        '[agent-shell] rebound missing session shell to the same family',
      );
      return next;
    });
  }

  private async validatedReplacement(
    shell: ResolvedAgentShell,
    candidates: readonly AgentShellCandidate[],
  ): Promise<ResolvedAgentShell | undefined> {
    const found = candidates.find(
      (item) =>
        item.family === shell.family &&
        item.available &&
        item.version &&
        item.executablePath &&
        item.executablePath.toLowerCase() !== shell.executablePath.toLowerCase(),
    );
    if (!found?.executablePath || !found.version) return undefined;
    const next: ResolvedAgentShell = {
      schemaVersion: 1,
      requestedPreference: shell.requestedPreference,
      family: shell.family,
      executablePath: found.executablePath,
      version: found.version,
      resolvedAt: this.nowMs(),
    };
    // Cached discovery may be up to DISCOVERY_TTL_MS old; probe the exact path being bound.
    const candidate = await this.probe(next);
    return matchesBinding(next, candidate) ? { ...next, version: candidate.version } : undefined;
  }

  private async requireSession(sessionId: string): Promise<ShellSession> {
    if (!this.sessions) throw new Error('AGENT_SHELL_UNAVAILABLE: session owner is not ready');
    const session = await this.sessions.get(sessionId);
    if (!session) throw new Error('AGENT_SHELL_SESSION_NOT_FOUND');
    return session;
  }

  private async readSessionPreference(
    sessionId: string,
    ancestors: ReadonlySet<string> = new Set(),
  ): Promise<AgentShellPreference> {
    if (ancestors.has(sessionId) || ancestors.size >= 64)
      throw new Error('AGENT_SHELL_INVALID_SESSION_ANCESTRY');
    const session = await this.requireSession(sessionId);
    if (session.agentShell) return session.agentShell.requestedPreference;
    if (session.parentSessionId)
      return this.readSessionPreference(
        session.parentSessionId,
        new Set([...ancestors, sessionId]),
      );
    return session.agentShellPreference ?? 'auto';
  }

  private async resolveStoredSession(
    sessionId: string,
    ancestors: ReadonlySet<string> = new Set(),
    candidates = this.cachedCandidates(),
  ): Promise<ResolvedAgentShell | undefined> {
    if (ancestors.has(sessionId) || ancestors.size >= 64)
      throw new Error('AGENT_SHELL_INVALID_SESSION_ANCESTRY');
    const session = await this.requireSession(sessionId);
    if (session.agentShell) return session.agentShell;
    const shell = session.parentSessionId
      ? await this.resolveStoredSession(
          session.parentSessionId,
          new Set([...ancestors, sessionId]),
          candidates,
        )
      : this.capture(session.agentShellPreference ?? 'auto', candidates ?? []);
    if (!shell) return undefined;
    await this.sessions!.save(sessionId, shell);
    return shell;
  }

  private capture(
    preference: AgentShellPreference,
    candidates: readonly AgentShellCandidate[],
  ): ResolvedAgentShell | undefined {
    const shell = selectAgentShell(preference, candidates);
    if (!shell?.executablePath || !shell.version) return undefined;
    return {
      schemaVersion: 1,
      requestedPreference: preference,
      family: shell.family,
      executablePath: shell.executablePath,
      version: shell.version,
      resolvedAt: this.nowMs(),
    };
  }
}

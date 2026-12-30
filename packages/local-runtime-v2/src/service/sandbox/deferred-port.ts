import type { ShellConfig } from '@earendil-works/pi-coding-agent/shell';
import {
  createLocalBashOperations,
  prewarmWindowsJobHost,
  type BashOperations,
} from '@earendil-works/pi-coding-agent/tools';
import type {
  LocalBashEnvPolicySource,
  LocalSandboxBashOperationsFactory,
} from '@mavis/agent-tools/desktop';
import { nestedRuntimeGuardEnv } from '@mavis/shared/nested-runtime-guard';

import { settleInBackground } from '../../infra/async/settle.js';
import { initializeLocalBackgroundBashExecutor } from '../background-bash/index.js';
import type {
  DeferredLocalSandboxBashOperationsFactory,
  SessionShellBinding,
} from './contracts.js';
import type {
  LocalSandboxService,
  SandboxInvocationLease,
  NativeInvocationLease,
} from './local-sandbox-service.js';
import { SandboxError } from './sandbox-errors.js';
import { sandboxErrorOutcome } from './observability/invocation-trace.js';
import type { SandboxInvocationOutcome } from './observability/contracts.js';
import {
  HEAVY_COMMAND_ADMISSION_WAIT_SYMBOL,
  type HeavyCommandSignalWaitMetadata,
} from '../background-task/index.js';
import {
  HeavyCommandMemoryGate,
  sharedHeavyCommandMemoryGate,
} from './admission/heavy-command-memory-gate.js';

/**
 * Bridges the V1 tool graph constructed before the V2 service owner is ready.
 * An unbound disabled port preserves native execution; an enabled one fails closed.
 */
export function createDeferredLocalSandboxBashOperationsFactory(
  desiredEnabled: () => boolean,
  /** Carries the runtime's PATH shims into background bash; see ensureRmShim. */
  envPolicy: LocalBashEnvPolicySource,
  getSkipParentDeathGuard: () => boolean = () => false,
): DeferredLocalSandboxBashOperationsFactory {
  let current: LocalSandboxBashOperationsFactory | undefined;
  const fallback = createUnavailableSandboxBashOperationsFactory(
    desiredEnabled,
    (id) => port.resolveShell(id),
    getSkipParentDeathGuard,
  );
  let executor: ReturnType<typeof initializeLocalBackgroundBashExecutor>;
  let resolveShell: ((id: string) => Promise<SessionShellBinding | undefined>) | undefined;
  const port: DeferredLocalSandboxBashOperationsFactory = {
    bindShellResolver: (resolve) => {
      resolveShell = resolve;
    },
    resolveShell: async (id) => {
      if (process.platform !== 'win32') return undefined;
      const shell = await resolveShell?.(id);
      if (!shell) throw new Error('AGENT_SHELL_UNAVAILABLE: Session shell is not bound');
      return shell;
    },
    create: (input) => (current ?? fallback).create(input),
    execute: (input) => executor.execute(input),
    bind: (factory) => {
      current = factory;
    },
  };
  executor = initializeLocalBackgroundBashExecutor(port, envPolicy);
  return port;
}

/** Temporary owner adapter until the concrete operation factory is wired. */
function createUnavailableSandboxBashOperationsFactory(
  effectiveEnabled: () => boolean,
  resolveShell: (id: string) => Promise<SessionShellBinding | undefined>,
  getSkipParentDeathGuard: () => boolean,
): LocalSandboxBashOperationsFactory {
  return {
    create: (input) => {
      if (effectiveEnabled()) {
        throw new SandboxError(
          'SANDBOX_UNAVAILABLE',
          'invocation',
          'Sandbox Bash operations are unavailable',
        );
      }
      const nativeOperations = createLocalBashOperations({
        parentDeathGuard:
          input.identity.operationClass !== 'direct_foreground' && !getSkipParentDeathGuard(),
      });
      // Unbound and disabled still has to report admission, or a background
      // task started through this fallback would stay `queued` forever.
      return {
        separatesOutputStreams: nativeOperations.separatesOutputStreams,
        exec: async (command, cwd, options) => {
          const shell = await resolveShell(input.identity.sessionId);
          const operations = shell
            ? createLocalBashOperations({
                shellConfig: toShellConfig(shell),
                parentDeathGuard:
                  input.identity.operationClass !== 'direct_foreground' &&
                  !getSkipParentDeathGuard(),
              })
            : nativeOperations;
          await input.onPreflightComplete?.();
          return operations.exec(command, cwd, options);
        },
      };
    },
  };
}

/** Build the single operations path shared by all local Bash operation classes. */
export function createSandboxBashOperationsFactory(
  service: Pick<LocalSandboxService, 'beginInvocation'>,
  resolveShell: ((id: string) => Promise<SessionShellBinding | undefined>) | undefined = undefined,
  getSkipParentDeathGuard: () => boolean = () => false,
  memoryGate: HeavyCommandMemoryGate = sharedHeavyCommandMemoryGate,
): LocalSandboxBashOperationsFactory {
  if (process.platform === 'win32' && process.env.MAVIS_WIN_JOB_HOST_PATH?.trim()) {
    settleInBackground(prewarmWindowsJobHost());
  }
  return {
    create: (input) => {
      const nativeOperations = createLocalBashOperations({
        parentDeathGuard:
          input.identity.operationClass !== 'direct_foreground' && !getSkipParentDeathGuard(),
      });
      return {
        separatesOutputStreams: nativeOperations.separatesOutputStreams,
        exec: async (command, cwd, options) => {
          const shell = await resolveShell?.(input.identity.sessionId);
          const operations = shell
            ? createLocalBashOperations({
                shellConfig: toShellConfig(shell),
                parentDeathGuard:
                  input.identity.operationClass !== 'direct_foreground' &&
                  !getSkipParentDeathGuard(),
              })
            : nativeOperations;
          const waitMeta = options.signal
            ? (Reflect.get(options.signal, HEAVY_COMMAND_ADMISSION_WAIT_SYMBOL) as
                | HeavyCommandSignalWaitMetadata
                | undefined)
            : undefined;
          waitMeta?.beginAdmissionWait();
          let gatePermit: Awaited<ReturnType<HeavyCommandMemoryGate['acquire']>>;
          try {
            gatePermit = await memoryGate.acquire({
              command,
              identity: input.identity,
              signal: options.signal,
            });
          } finally {
            waitMeta?.endAdmissionWait();
          }
          try {
            const lease = await service.beginInvocation({
              identity: input.identity,
              workspaceRoot: input.workspaceRoot,
              ...(input.workspaceRoots ? { workspaceRoots: input.workspaceRoots } : {}),
              cwd,
            });
            return await executeObserved({
              nativeOperations: operations,
              lease,
              command,
              cwd,
              options,
              ...(input.onPreflightComplete
                ? { onPreflightComplete: input.onPreflightComplete }
                : {}),
            });
          } finally {
            gatePermit.release();
          }
        },
      };
    },
  };
}

/** Preserve the validated family instead of inferring it again from the executable name. */
function toShellConfig(shell: SessionShellBinding): ShellConfig {
  const types = { 'git-bash': 'bash', 'windows-powershell': 'powershell', pwsh: 'pwsh' } as const;
  return {
    shell: shell.executablePath,
    type: types[shell.family],
    args: shell.family === 'git-bash' ? ['-c'] : ['-NoProfile', '-NonInteractive', '-Command'],
  };
}

type ObservedExecutionInput = {
  readonly nativeOperations: BashOperations;
  readonly lease: SandboxInvocationLease | NativeInvocationLease;
  readonly command: string;
  readonly cwd: string;
  readonly options: Parameters<BashOperations['exec']>[2];
  readonly onPreflightComplete?: () => void | Promise<void>;
};

async function executeObserved(
  input: ObservedExecutionInput,
): Promise<{ exitCode: number | null }> {
  const { nativeOperations, lease, command, cwd, options } = input;
  let wrapped: Awaited<ReturnType<SandboxInvocationLease['backend']['wrap']>> | undefined;
  const processFacts = createProcessObserver(input);
  const signal = lease.sandboxed
    ? combineAbortSignals(options.signal, lease.signal)
    : options.signal;
  let outcome: SandboxInvocationOutcome = {
    termination: 'unknown',
    reasonCode: 'EXECUTION_OUTCOME_UNKNOWN',
  };
  try {
    wrapped = await wrapInvocation(input, signal);
    await input.onPreflightComplete?.();
    lease.trace.stage('exec.requested');
    const result = await nativeOperations.exec(wrapped?.command ?? command, cwd, {
      ...options,
      signal,
      env: resolveChildEnv(input, wrapped),
      onProcessEvent: processFacts.observe,
    });
    outcome = exitOutcome(result.exitCode);
    return result;
  } catch (error) {
    outcome = executionFailureOutcome(error, processFacts, {
      signal,
      callerSignal: options.signal,
    });
    throw error;
  } finally {
    await lease.finish(wrapped?.handle, outcome);
  }
}

/**
 * Environment handed to the managed Bash child.
 *
 * The bash tool's spawnHook already applied the runtime boundary strip before
 * `exec` was called, so adding the parent marker here — the last writer of the
 * child environment — is what makes it unforgeable from inherited env.
 * Restricted to the effective `delete_guard` cage: that is the only mode where
 * the child can create the nested Runtime's lock/ownership files without being
 * able to remove them again.
 */
function resolveChildEnv(
  input: ObservedExecutionInput,
  wrapped: Awaited<ReturnType<SandboxInvocationLease['backend']['wrap']>> | undefined,
): NodeJS.ProcessEnv | undefined {
  const base = wrapped?.env ?? input.options.env;
  if (!input.lease.sandboxed || input.lease.filesystemMode !== 'delete_guard') return base;
  return { ...base, ...nestedRuntimeGuardEnv() };
}

async function wrapInvocation(input: ObservedExecutionInput, signal?: AbortSignal) {
  const { lease, command, cwd, options } = input;
  if (!lease.sandboxed) return undefined;
  try {
    const wrapped = await lease.backend.wrap({
      command,
      cwd,
      baseEnv: options.env ?? {},
      sandboxTempDir: lease.context.sandboxTempDir,
      abortSignal: signal,
      commandId: lease.srtCommandId,
      commandText: lease.srtCommandId,
      gitSafeDirectories: lease.context.git.safeDirectories,
      filesystem: lease.context.filesystem,
    });
    lease.trace.stage('invocation.wrapped', wrapped.observation ?? { wrap_policy: 'unknown' });
    return wrapped;
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    throw new SandboxError(
      'SANDBOX_WRAP_FAILED',
      'pre-spawn',
      error instanceof Error ? error.message : 'Sandbox command wrapping failed',
    );
  }
}

function createProcessObserver(input: ObservedExecutionInput) {
  const facts = { spawned: false, spawnFailed: false, timedOut: false };
  const observe: NonNullable<ObservedExecutionInput['options']['onProcessEvent']> = (event) => {
    if (event.type === 'spawned') facts.spawned = true;
    if (event.type === 'spawn_failed') facts.spawnFailed = true;
    if (event.type === 'timeout') facts.timedOut = true;
    input.lease.trace.stage(
      event.type === 'spawned' ? 'process.started' : `process.${event.type}`,
      {
        process_role: event.processRole,
      },
    );
    try {
      input.options.onProcessEvent?.(event);
    } catch {
      /* best effort */
    }
  };
  return Object.assign(facts, { observe });
}

function exitOutcome(exitCode: number | null): SandboxInvocationOutcome {
  if (exitCode === 0)
    return { termination: 'exited_zero', exitCode, reasonCode: 'PROCESS_EXITED_ZERO' };
  if (exitCode === null)
    return { termination: 'unknown', exitCode, reasonCode: 'PROCESS_SIGNAL_EXIT' };
  return { termination: 'exited_nonzero', exitCode, reasonCode: 'PROCESS_NONZERO_EXIT' };
}

function executionFailureOutcome(
  error: unknown,
  facts: { spawned: boolean; spawnFailed: boolean; timedOut: boolean },
  signals: { signal?: AbortSignal; callerSignal?: AbortSignal },
): SandboxInvocationOutcome {
  if (signals.signal?.aborted)
    return {
      termination: 'aborted',
      reasonCode: signals.callerSignal?.aborted ? 'CALLER_ABORTED' : 'RUNTIME_SHUTDOWN',
    };
  if (facts.timedOut) return { termination: 'timed_out', reasonCode: 'PROCESS_TIMEOUT' };
  if (facts.spawnFailed) return { termination: 'spawn_failed', reasonCode: 'PROCESS_SPAWN_FAILED' };
  return { ...sandboxErrorOutcome(error), termination: facts.spawned ? 'unknown' : 'not_started' };
}

function combineAbortSignals(caller: AbortSignal | undefined, service: AbortSignal): AbortSignal {
  return caller ? AbortSignal.any([caller, service]) : service;
}

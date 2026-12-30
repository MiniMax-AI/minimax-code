import {
  WORKSPACE_GIT_NUMERIC_FIELDS,
  emitWorkspaceGitObservation,
  type WorkspaceGitNumericField,
  type WorkspaceGitReadObservation,
} from '@mavis/shared/runtime-transport';

export type GitReadObserver = (observation: WorkspaceGitReadObservation) => void | Promise<void>;
export type GitReadTrace = WorkspaceGitReadObservation;

function gitObservationNow(): number {
  try {
    return performance.now();
  } catch {
    return 0;
  }
}

export function addGitObservation(
  trace: GitReadTrace | undefined,
  field: WorkspaceGitNumericField,
  value = 1,
): void {
  if (trace && Number.isFinite(value)) trace[field] = (trace[field] ?? 0) + Math.max(0, value);
}

export function measureGitRead<T>(
  trace: GitReadTrace | undefined,
  field: WorkspaceGitNumericField,
  run: () => Promise<T>,
): Promise<T> {
  if (!trace) return run();
  const start = gitObservationNow();
  return (async () => {
    try {
      return await run();
    } finally {
      addGitObservation(trace, field, gitObservationNow() - start);
    }
  })();
}

/** Observation failures, including a rejected or pending sink, never change the operation. */
export async function observeGitRead<T>(
  mode: 'fast' | 'full',
  observer: GitReadObserver | undefined,
  run: (trace?: GitReadTrace) => Promise<T>,
): Promise<T> {
  if (!observer) return run();
  const trace: GitReadTrace = { schema: 1, mode, outcome: 'error' };
  for (const field of WORKSPACE_GIT_NUMERIC_FIELDS) trace[field] = 0;
  // Result-size fields are unknown until the business result exists.
  delete trace.changed_files;
  delete trace.result_untracked_files;
  const start = gitObservationNow();
  try {
    const result = await run(trace);
    trace.outcome = 'success';
    return result;
  } finally {
    trace.read_ms = Math.max(0, gitObservationNow() - start);
    emitWorkspaceGitObservation(observer, trace);
  }
}

export function gitWatcherErrorCode(error: unknown): NonNullable<GitReadTrace['watcher_error']> {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' &&
      ['EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EMFILE', 'ENFILE'].includes(code)
      ? (code as NonNullable<GitReadTrace['watcher_error']>)
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function startGitCommandObservation(trace?: GitReadTrace): number {
  if (!trace) return 0;
  addGitObservation(trace, 'command_count');
  return gitObservationNow();
}

export function finishGitCommandObservation(
  trace: GitReadTrace | undefined,
  args: string[],
  started: number,
): void {
  if (!trace) return;
  const elapsed = gitObservationNow() - started;
  addGitObservation(trace, 'command_ms', elapsed);
  if (args[0] === 'status') addGitObservation(trace, 'status_ms', elapsed);
  if (args[0] === 'diff' && args.includes('--numstat'))
    addGitObservation(trace, 'numstat_ms', elapsed);
}

/** Optional, bounded diagnostics. Never part of the DesktopService response body. */
export const WORKSPACE_GIT_OBSERVATION_HEADER = 'x-mavis-observation-workspace-git';
export const WORKSPACE_GIT_OBSERVATION_MAX_BYTES = 4096;

export const WORKSPACE_GIT_NUMERIC_FIELDS = [
  'read_ms',
  'changed_files',
  'result_untracked_files',
  'attempts',
  'base_cache_hits',
  'base_inflight_joins',
  'base_loads',
  'full_cache_hits',
  'full_inflight_joins',
  'full_loads',
  'watcher_setup_ms',
  'mutation_wait_ms',
  'classification_wait_ms',
  'base_wait_ms',
  'full_wait_ms',
  'base_compute_ms',
  'full_compute_ms',
  'command_count',
  'command_ms',
  'status_ms',
  'numstat_ms',
  'nonzero_exit_count',
  'untracked_files',
  'untracked_bytes',
  'untracked_ms',
  'max_active_base_loads',
  'max_active_full_loads',
] as const;

export type WorkspaceGitNumericField = (typeof WORKSPACE_GIT_NUMERIC_FIELDS)[number];
export type WorkspaceGitReadObservation = Partial<Record<WorkspaceGitNumericField, number>> & {
  schema: 1;
  mode: 'fast' | 'full';
  outcome: 'success' | 'error';
  is_git_repo?: boolean;
  result_error?: boolean;
  line_stats?: 'ready' | 'partial' | 'skipped';
  watcher_healthy?: boolean;
  watcher_error?:
    | 'none'
    | 'EACCES'
    | 'EPERM'
    | 'ENOENT'
    | 'ENOSPC'
    | 'EMFILE'
    | 'ENFILE'
    | 'unknown';
  invalidation_reason?:
    | 'none'
    | 'watcher'
    | 'watcher-error'
    | 'mutation'
    | 'manual'
    | 'recovery'
    | 'unhealthy-watcher';
  workspace_key?: string;
  start_snapshot?: string;
  end_snapshot?: string;
  base_compute_id?: string;
  full_compute_id?: string;
};

const IDENTIFIER = /^[a-zA-Z0-9._:-]{1,160}$/;
const IDS = [
  'workspace_key',
  'start_snapshot',
  'end_snapshot',
  'base_compute_id',
  'full_compute_id',
] as const;

/** Whitelisting also strips accidental paths, raw errors and future unknown fields. */
export function parseWorkspaceGitObservation(
  value: unknown,
): WorkspaceGitReadObservation | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const input = value as Record<string, unknown>;
    if (
      input.schema !== 1 ||
      (input.mode !== 'fast' && input.mode !== 'full') ||
      (input.outcome !== 'success' && input.outcome !== 'error')
    )
      return undefined;
    const result: WorkspaceGitReadObservation = {
      schema: 1,
      mode: input.mode as 'fast' | 'full',
      outcome: input.outcome as 'success' | 'error',
    };
    for (const key of WORKSPACE_GIT_NUMERIC_FIELDS) {
      const number = input[key];
      if (
        typeof number === 'number' &&
        Number.isFinite(number) &&
        number >= 0 &&
        number <= Number.MAX_SAFE_INTEGER
      )
        result[key] = Math.round(number * 1000) / 1000;
    }
    for (const key of IDS) {
      const id = input[key];
      if (typeof id === 'string' && IDENTIFIER.test(id)) result[key] = id;
    }
    for (const key of ['is_git_repo', 'result_error'] as const) {
      if (typeof input[key] === 'boolean') result[key] = input[key];
    }
    if (
      input.line_stats === 'ready' ||
      input.line_stats === 'partial' ||
      input.line_stats === 'skipped'
    )
      result.line_stats = input.line_stats;
    if (typeof input.watcher_healthy === 'boolean') result.watcher_healthy = input.watcher_healthy;
    if (
      typeof input.watcher_error === 'string' &&
      ['none', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EMFILE', 'ENFILE', 'unknown'].includes(
        input.watcher_error,
      )
    )
      result.watcher_error = input.watcher_error as WorkspaceGitReadObservation['watcher_error'];
    if (
      typeof input.invalidation_reason === 'string' &&
      [
        'none',
        'watcher',
        'watcher-error',
        'mutation',
        'manual',
        'recovery',
        'unhealthy-watcher',
      ].includes(input.invalidation_reason)
    )
      result.invalidation_reason =
        input.invalidation_reason as WorkspaceGitReadObservation['invalidation_reason'];
    return result;
  } catch {
    return undefined;
  }
}

export function encodeWorkspaceGitObservation(value: unknown): string | undefined {
  try {
    const parsed = parseWorkspaceGitObservation(value);
    if (!parsed) return undefined;
    const encoded = JSON.stringify(parsed);
    return encoded.length <= WORKSPACE_GIT_OBSERVATION_MAX_BYTES ? encoded : undefined;
  } catch {
    return undefined;
  }
}

export function decodeWorkspaceGitObservation(
  value: unknown,
): WorkspaceGitReadObservation | undefined {
  try {
    return typeof value === 'string' && value.length <= WORKSPACE_GIT_OBSERVATION_MAX_BYTES
      ? parseWorkspaceGitObservation(JSON.parse(value))
      : undefined;
  } catch {
    return undefined;
  }
}

/** A sink may write the optional header synchronously; its async work never gates a read. */
export function emitWorkspaceGitObservation(
  observer: (observation: WorkspaceGitReadObservation) => void | Promise<void>,
  observation: WorkspaceGitReadObservation,
): void {
  try {
    void Promise.resolve(observer({ ...observation })).catch(() => {});
  } catch {
    // Preserve the business result and original error, even for a broken sink.
  }
}

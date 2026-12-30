import {
  PTC_DEFAULT_FOREGROUND_BASH_TIMEOUT_MS,
  PTC_HARD_KILL_SHORT_BASH_TIMEOUT_MS,
  type ToolResult,
} from '@mavis/agent-core/tools';

export const DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS = 120;
export const MAX_FOREGROUND_BASH_TIMEOUT_SECONDS = 300;
export const MAX_MANAGED_BASH_TIMEOUT_SECONDS = 3_600;
export const MAX_BASH_TIMEOUT_SECONDS = 2_147_483;
/** Most seconds an explicit background command runs; a longer request is capped and stated. */
export const MAX_EXPLICIT_BACKGROUND_BASH_TIMEOUT_SECONDS = 86_400;
export const DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS = 60_000;
/** Default foreground wait window for a PTC tools.bash call without explicit timeout_ms (10 min). */
export const DEFAULT_PTC_FOREGROUND_BASH_TIMEOUT_SECONDS =
  PTC_DEFAULT_FOREGROUND_BASH_TIMEOUT_MS / 1_000;
/** Explicit short timeout threshold (<= 120s) that preserves hard SIGKILL for hang/deadlock probes. */
export const PTC_HARD_KILL_SHORT_TIMEOUT_SECONDS = PTC_HARD_KILL_SHORT_BASH_TIMEOUT_MS / 1_000;

export interface LocalBashTiming {
  commandTimeoutSeconds?: number;
  requestedTimeoutSeconds?: number;
  commandTimerStartedAt?: number;
  commandDeadlineAt?: number;
}

export function hasValidBashTimeout(timeout: number | undefined): timeout is number {
  return timeout !== undefined && Number.isFinite(timeout) && timeout > 0;
}

export function formatInvalidBashTimeoutError(): string {
  return `timeout_ms must be a finite positive number of milliseconds, at most ${MAX_BASH_TIMEOUT_SECONDS * 1000}.`;
}

/**
 * `maxManagedSeconds`: default and cap of a managed foreground command, for a
 * host whose limit is lower than the desktop one. `maxForegroundSeconds`: most
 * seconds a host runs one foreground command; a direct foreground command takes
 * the lower of it and the ordinary 300s.
 */
export function resolveLocalBashTiming(
  timeout: number | undefined,
  mode: 'direct_foreground' | 'managed_foreground' | 'explicit_background',
  maxManagedSeconds: number = MAX_MANAGED_BASH_TIMEOUT_SECONDS,
  maxForegroundSeconds: number = MAX_FOREGROUND_BASH_TIMEOUT_SECONDS,
): LocalBashTiming {
  const normalizedTimeout =
    mode === 'managed_foreground' && timeout !== undefined && !hasValidBashTimeout(timeout)
      ? undefined
      : timeout;
  if (
    normalizedTimeout !== undefined &&
    (!hasValidBashTimeout(normalizedTimeout) ||
      (mode === 'direct_foreground' && normalizedTimeout > MAX_BASH_TIMEOUT_SECONDS))
  ) {
    throw new Error(formatInvalidBashTimeoutError());
  }
  const commandTimeoutSeconds =
    mode === 'explicit_background'
      ? normalizedTimeout === undefined
        ? undefined
        : Math.min(normalizedTimeout, MAX_EXPLICIT_BACKGROUND_BASH_TIMEOUT_SECONDS)
      : mode === 'managed_foreground'
        ? Math.min(normalizedTimeout ?? maxManagedSeconds, maxManagedSeconds)
        : Math.min(
            normalizedTimeout ?? DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS,
            MAX_FOREGROUND_BASH_TIMEOUT_SECONDS,
            maxForegroundSeconds,
          );
  return {
    commandTimeoutSeconds,
    ...(normalizedTimeout !== undefined && normalizedTimeout !== commandTimeoutSeconds
      ? { requestedTimeoutSeconds: normalizedTimeout }
      : {}),
  };
}

/**
 * A timeout held in seconds, written as the model passes it (`timeout_ms`).
 * Rounded: a fractional second comes from a millisecond request.
 */
export function bashTimeoutMs(seconds: number): string {
  return `${Math.round(seconds * 1000)}ms`;
}

export function validateBashCommand(command: string): void {
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('command must be a non-empty shell command.');
  }
}

export function withLocalBashTiming(result: ToolResult, timing: LocalBashTiming): ToolResult {
  const text =
    timing.requestedTimeoutSeconds !== undefined
      ? `${result.text}\n\n[bash timeout: requested ${bashTimeoutMs(timing.requestedTimeoutSeconds)}; effective ${bashTimeoutMs(timing.commandTimeoutSeconds ?? 0)} command limit.]`
      : result.text;
  return {
    ...result,
    text,
    content: [{ type: 'text', text }],
    details: { ...result.details, timing: { ...(result.details?.timing as object), ...timing } },
  };
}

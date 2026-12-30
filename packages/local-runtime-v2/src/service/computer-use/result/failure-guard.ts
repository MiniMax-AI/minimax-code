import {
  type ToolExecutionContext,
  type ToolResult,
  withProgrammaticResult,
} from '@mavis/agent-core/tools';
import { isComputerUseEnabled, snapshotComputerUseState } from '../state.js';

const COMPUTER_USE_FAILURE_STREAK_LIMIT = 5;
const MAX_TRACKED_SESSIONS = 256;
const RECOVERY_EXHAUSTED_CODE = 'computer_recovery_exhausted';
const FAILURE_STREAK_STOP_GUIDANCE = `${COMPUTER_USE_FAILURE_STREAK_LIMIT} consecutive Computer Use calls failed in this turn without recovery. Stop calling computer_* tools, do not wait or poll for the application to recover, and report the problem to the user.`;
const FAILURE_STREAK_REFUSAL = `${RECOVERY_EXHAUSTED_CODE}: ${FAILURE_STREAK_STOP_GUIDANCE} The action was not started.`;

interface ComputerUseFailureStreak {
  readonly turnKey: string;
  readonly failures: number;
}

/** Per session: consecutive failed Computer Use tool calls in the active turn. */
export type ComputerUseFailureStreaks = Map<string, ComputerUseFailureStreak>;

export interface TurnFailureGuardInput {
  readonly streaks: ComputerUseFailureStreaks;
  readonly ctx: ToolExecutionContext;
  readonly name: string;
  readonly signal?: AbortSignal;
}

function turnFailureKey(ctx: ToolExecutionContext): string {
  return `${ctx.turnId ?? ''}:${snapshotComputerUseState().lastChangedAtMs}`;
}

const ABORT_OR_DISABLE_CODES: ReadonlySet<string> = new Set([
  'computer_aborted',
  'computer_disabled',
  'computer_closed',
]);

export function isAbortOrDisableError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error !== null && typeof error === 'object') {
    const code = Reflect.get(error, 'code');
    if (typeof code === 'string' && ABORT_OR_DISABLE_CODES.has(code)) return true;
    if (Reflect.get(error, 'name') === 'AbortError') return true;
  }
  return (
    error instanceof Error &&
    /^computer_(?:aborted|disabled|closed)(?:$|:|\.| )/u.test(error.message)
  );
}

/**
 * Pre-dispatch refusals that only direct the model to re-observe or try background input first.
 * Counting them as target failures would let a 5th call land on a redirect and block the recovery
 * call it asks for on the 6th.
 */
const PREREQUISITE_REDIRECT_CODES: ReadonlySet<string> = new Set([
  'computer_observation_required',
  'computer_target_changed',
  'computer_generation_mismatch',
  'screenshot_context_missing',
  'computer_foreground_requires_background_attempt',
]);

function leadingRedirectCode(line: string): string | undefined {
  const code = /^([a-z][a-z0-9_]*)(?::|$|\s)/u.exec(line.trimStart())?.[1];
  return code && PREREQUISITE_REDIRECT_CODES.has(code) ? code : undefined;
}

function batchRedirectCode(block: string): string | undefined {
  if (!block.startsWith('Stopped at action ')) return undefined;
  const failedLine = block.split('\n').at(-1) ?? '';
  const detail = /^\d+\.\s+[a-z_]+\s+failed:\s+(.*)$/u.exec(failedLine)?.[1];
  return detail ? leadingRedirectCode(detail) : undefined;
}

function redirectCodeFromText(text: string): string | undefined {
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    const found = leadingRedirectCode(trimmed) ?? batchRedirectCode(trimmed);
    if (found) return found;
  }
  return undefined;
}

function isPrerequisiteRedirect(input: {
  readonly code?: unknown;
  readonly completion?: unknown;
  readonly pressed?: unknown;
  readonly text: string;
}): boolean {
  if (input.pressed !== undefined) return false;
  if (input.completion !== undefined && input.completion !== 'not_started') return false;
  const code =
    typeof input.code === 'string' && input.code.length > 0
      ? input.code
      : redirectCodeFromText(input.text);
  return code !== undefined && PREREQUISITE_REDIRECT_CODES.has(code);
}

function recordTurnFailure(
  streaks: ComputerUseFailureStreaks,
  sessionId: string,
  turnKey: string,
): number {
  const current = streaks.get(sessionId);
  const failures = (current?.turnKey === turnKey ? current.failures : 0) + 1;
  if (!current && streaks.size >= MAX_TRACKED_SESSIONS) {
    const oldest = streaks.keys().next().value;
    if (oldest !== undefined) streaks.delete(oldest);
  }
  streaks.set(sessionId, { turnKey, failures });
  return failures;
}

function exhaustedResult(name: string): ToolResult {
  return withProgrammaticResult(
    {
      tool_name: name,
      text: FAILURE_STREAK_REFUSAL,
      content: [{ type: 'text' as const, text: FAILURE_STREAK_REFUSAL }],
      isError: true,
    },
    { data: { code: RECOVERY_EXHAUSTED_CODE, completion: 'not_started' } },
  );
}

function annotateFailureResult(
  input: TurnFailureGuardInput,
  turnKey: string,
  result: ToolResult,
): ToolResult {
  if (!result.isError) {
    input.streaks.delete(input.ctx.sessionId);
    return result;
  }
  if (!isComputerUseEnabled() || input.signal?.aborted) return result;
  const data = result.programmatic?.data;
  if (
    isPrerequisiteRedirect({
      code: data?.code,
      completion: data?.completion,
      pressed: data?.pressed,
      text: result.text,
    })
  ) {
    return result;
  }
  if (
    recordTurnFailure(input.streaks, input.ctx.sessionId, turnKey) <
    COMPUTER_USE_FAILURE_STREAK_LIMIT
  ) {
    return result;
  }
  const text = `${result.text}\n\n${FAILURE_STREAK_STOP_GUIDANCE}`;
  const guided = {
    ...result,
    text,
    content: [{ type: 'text' as const, text }, ...result.content.slice(1)],
  };
  return result.programmatic ? withProgrammaticResult(guided, result.programmatic) : guided;
}

function recordThrownFailure(input: TurnFailureGuardInput, turnKey: string, error: unknown): void {
  const objectError = error !== null && typeof error === 'object' ? error : undefined;
  if (
    isAbortOrDisableError(error, input.signal) ||
    isPrerequisiteRedirect({
      code: objectError ? Reflect.get(objectError, 'code') : undefined,
      completion: objectError ? Reflect.get(objectError, 'completion') : undefined,
      text: error instanceof Error ? error.message : '',
    })
  ) {
    return;
  }
  const failures = recordTurnFailure(input.streaks, input.ctx.sessionId, turnKey);
  if (failures >= COMPUTER_USE_FAILURE_STREAK_LIMIT && error instanceof Error) {
    error.message = `${error.message}\n\n${FAILURE_STREAK_STOP_GUIDANCE}`;
  }
}

export async function withTurnFailureGuard(
  input: TurnFailureGuardInput,
  execute: () => Promise<ToolResult>,
): Promise<ToolResult> {
  if (!isComputerUseEnabled() || input.signal?.aborted) return execute();
  const turnKey = turnFailureKey(input.ctx);
  const existing = input.streaks.get(input.ctx.sessionId);
  if (existing?.turnKey === turnKey && existing.failures >= COMPUTER_USE_FAILURE_STREAK_LIMIT) {
    return exhaustedResult(input.name);
  }
  try {
    return annotateFailureResult(input, turnKey, await execute());
  } catch (error) {
    recordThrownFailure(input, turnKey, error);
    throw error;
  }
}

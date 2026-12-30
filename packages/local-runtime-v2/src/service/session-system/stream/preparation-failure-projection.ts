import { publishBestEffort, type GlobalEventPublisher } from '@mavis/shared/global-events';
import type { MessageRepository } from '../messages/repo/contract.js';
import type { SessionRepository } from '../sessions/repo/contract.js';
import type { SessionStreamWriter } from './session-frame.js';

const MAX_TERMINAL_PROJECTED_TURNS = 512;

export function rememberProjectedTurn(
  seen: Set<string>,
  turn: { readonly sessionId: string; readonly turnId: string },
): boolean {
  const key = `${turn.sessionId}\0${turn.turnId}`;
  if (seen.has(key)) return false;
  if (seen.size >= MAX_TERMINAL_PROJECTED_TURNS) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(key);
  return true;
}

/**
 * Fallback terminal event emitted when `failures.project` settles a Turn outside normal
 * `TURN_TERMINAL` (for example ENOSPC during Turn execution or SQLITE_FULL during markTerminal).
 */
export async function publishFallbackTerminal(
  options: {
    readonly publishGlobalEvent?: GlobalEventPublisher;
    readonly sessions: Partial<Pick<SessionRepository, 'get'>>;
  },
  seen: Set<string>,
  input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly turnSequence: number;
    readonly status: 'failed' | 'aborted';
    readonly errorMessage: string;
    readonly errorSource?: string;
  },
): Promise<void> {
  if (!options.publishGlobalEvent || !rememberProjectedTurn(seen, input)) return;
  let agentName = 'mavis';
  try {
    const session = await options.sessions.get?.(input.sessionId);
    if (session?.agentName) agentName = session.agentName;
  } catch {
    // Disk-full or transient DB errors must never prevent fallback terminal publication.
  }
  const common = {
    sessionId: input.sessionId,
    agentName,
    turnId: input.turnId,
    turnSequence: input.turnSequence,
  };
  const event =
    input.status === 'aborted'
      ? ({ type: 'session.abort', payload: { ...common, status: 'aborted' } } as const)
      : ({
          type: 'session.error',
          payload: {
            ...common,
            status: 'error',
            error: input.errorMessage,
            ...(input.errorSource ? { errorSource: input.errorSource } : {}),
          },
        } as const);
  publishBestEffort(options.publishGlobalEvent, event);
}

export interface PublicPreparationFailure {
  readonly code: string;
  readonly message: string;
}

const MODEL_CONTEXT_WINDOW_PREPARATION_ERROR_RE =
  /^\[(MODEL_CONTEXT_WINDOW_TOO_SMALL:\d+)\]\s+([\s\S]+)$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPublicPreparationFailure(error: unknown): PublicPreparationFailure | undefined {
  const source = error instanceof AggregateError ? (error.cause ?? error.errors[0]) : error;
  if (!isRecord(source)) return undefined;
  const value = source.publicFailure;
  if (!isRecord(value)) return undefined;
  return typeof value.code === 'string' && typeof value.message === 'string'
    ? { code: value.code, message: value.message }
    : undefined;
}

export function parseRuntimePreparationFailure(
  message: string | undefined,
): PublicPreparationFailure | undefined {
  const match = message?.trim().match(MODEL_CONTEXT_WINDOW_PREPARATION_ERROR_RE);
  return match?.[1] && match[2] ? { code: match[1], message: match[2].trim() } : undefined;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function describePublicError(
  error: unknown,
  failure: { readonly message: string } | undefined,
): string {
  return failure?.message ?? describeError(error);
}

export async function persistPreparationFailure(
  options: {
    readonly messages: Pick<MessageRepository, 'listTurn' | 'upsert'>;
    readonly stream: Pick<SessionStreamWriter, 'write'>;
    readonly nowMs?: () => number;
  },
  input: { readonly sessionId: string; readonly turnId: string },
  publicFailure: PublicPreparationFailure,
  queryKey?: string,
): Promise<void> {
  const previous = (await options.messages.listTurn(input.sessionId, input.turnId)).find(
    (message) => message.msg_id === `${input.turnId}-preparation-error`,
  );
  const message = {
    msg_id: `${input.turnId}-preparation-error`,
    role: 'assistant',
    turn_id: input.turnId,
    finish_reason: 'error',
    msg_content: '',
    timestamp: previous?.timestamp ?? (options.nowMs ?? Date.now)(),
    preparation_error: publicFailure,
    ...(queryKey ? { query_key: queryKey } : {}),
  };
  await options.messages.upsert({
    sessionId: input.sessionId,
    turnId: input.turnId,
    source: 'turn-preparation',
    message,
  });
  options.stream.write({
    identity: `preparation-error:${input.turnId}`,
    sessionId: input.sessionId,
    turnId: input.turnId,
    kind: 'message-committed',
    data: { messages: [message] },
  });
}

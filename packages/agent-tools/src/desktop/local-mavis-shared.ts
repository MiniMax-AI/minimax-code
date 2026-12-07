import { z } from 'zod';

import type {
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisMcpAdapter,
  LocalMavisSessionAdapter,
} from './types.js';

export type LocalMavisErrorKind = 'validation' | 'local_runtime' | 'unknown';

interface LocalMavisSuccess {
  ok: true;
  command: string;
  response: unknown;
}

export interface LocalMavisFailure {
  ok: false;
  command: string;
  error: {
    kind: LocalMavisErrorKind;
    message: string;
    [extra: string]: unknown;
  };
}

export type LocalMavisOutput = LocalMavisSuccess | LocalMavisFailure;

export interface LocalMavisCommandContext {
  command: string;
  agentAdapter: LocalMavisAgentAdapter;
  cronAdapter?: LocalMavisCronAdapter;
  mcpAdapter?: LocalMavisMcpAdapter;
  sessionAdapter?: LocalMavisSessionAdapter;
  currentAgentName?: string;
  /**
   * True only when the calling Turn's trusted built-in profile declares the
   * coordinator role (`x-mavis.coordination`); trusted runtime context, never a model argument.
   */
  currentCoordinator?: boolean;
  currentSessionId?: string;
  /** The Turn running this tool call; trusted runtime context, never a model argument. */
  currentTurnId?: string;
  currentModel?: string;
}

export type LocalMavisCommandHandler<T extends z.ZodTypeAny = z.ZodTypeAny> = (
  ctx: LocalMavisCommandContext,
  args: z.infer<T>,
  signal?: AbortSignal,
) => Promise<LocalMavisOutput>;

export const optionalString = z.string().optional();
export const optionalNumber = z.number().int().nonnegative().optional();
export const optionalBoolean = z.boolean().optional();
export const idString = z.string().min(1, 'ID must be a non-empty string');

export function success(command: string, response: unknown): LocalMavisSuccess {
  return { ok: true, command, response };
}

export function failure(
  command: string,
  kind: LocalMavisErrorKind,
  message: string,
  extra: Record<string, unknown> = {},
): LocalMavisFailure {
  return { ok: false, command, error: { kind, message, ...extra } };
}

export class LocalMavisValidationError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'LocalMavisValidationError';
  }
}

export class LocalMavisRuntimeError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, details: { status?: number; code?: string } = {}) {
    super(message);
    this.name = 'LocalMavisRuntimeError';
    this.status = details.status;
    this.code = details.code;
  }
}

export function requireSessionAdapter(ctx: LocalMavisCommandContext): LocalMavisSessionAdapter {
  if (!ctx.sessionAdapter) {
    throw new LocalMavisRuntimeError('Local session service is not configured', {
      code: 'SESSION_UNAVAILABLE',
      status: 503,
    });
  }
  return ctx.sessionAdapter;
}

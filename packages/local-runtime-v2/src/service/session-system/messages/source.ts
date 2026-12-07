/** Stable provenance stored with display messages. */
export type MessageSource =
  | 'api'
  | 'cron'
  | 'thread-goal'
  | 'im'
  | `channel:${string}`
  | 'team'
  | 'background-task'
  | 'system'
  | (string & { readonly __messageSourceBrand?: never });

/** Optional source-specific identity kept as message metadata, never as metric tags. */
export interface MessageSourceContext {
  readonly channel?: string;
  readonly channel_id?: string;
  readonly platform?: string;
  readonly chatType?: string;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly clientName?: string;
  readonly senderId?: string;
  readonly [key: string]: unknown;
}

/**
 * Rewrites a message's explicit origin from its trusted provenance. The owner of an origin
 * marker supplies it; Session System only applies it.
 */
export type MessageOriginProjection = (
  message: Readonly<Record<string, unknown>>,
  explicitOrigin: unknown,
) => unknown;

/** Where a message's origin projection is supplied, as an option. */
export interface MessageOriginProjectionOptions {
  readonly originProjection?: MessageOriginProjection;
}

/**
 * Stream frame of a projected message: a greeting Turn's message carries the
 * trusted greeting origin and source, without the raw source context.
 */
export function streamMessageOrigin(
  message: Readonly<Record<string, unknown>>,
  provenance:
    | { readonly source: string; readonly sourceContext?: Readonly<Record<string, unknown>> }
    | undefined,
  { originProjection }: MessageOriginProjectionOptions = {},
): Readonly<Record<string, unknown>> {
  const origin = originProjection
    ? originProjection(
        { source: provenance?.source, sourceContext: provenance?.sourceContext },
        message.origin,
      )
    : message.origin;
  const greeting = provenance?.source === 'greeting';
  if (!greeting && origin === message.origin) return message;
  const projected: Record<string, unknown> = {
    ...message,
    origin,
    ...(greeting ? { source: 'greeting' } : {}),
  };
  if (greeting) {
    delete projected.sourceContext;
    delete projected.source_context;
  }
  return projected;
}

/** The peer attribution a message view carries; nothing else of its routing context. */
export interface PeerMessageOriginView {
  readonly fromSession: string;
  readonly command?: string;
  readonly remote?: true;
  readonly fromDevice?: string;
  readonly fromTitle?: string;
  readonly fromAgent?: string;
}

type RemoteSenderField = 'fromDevice' | 'fromTitle' | 'fromAgent';

const REMOTE_SENDER_FIELDS: readonly RemoteSenderField[] = ['fromDevice', 'fromTitle', 'fromAgent'];

/**
 * Project persisted peer attribution without exposing the rest of its routing
 * context. A message from another device (`remote: true`, the only value
 * accepted, as in `parsePeerSessionOrigin`) also carries the sender's device,
 * title and Agent when they are strings, so its bubble names the other device
 * instead of opening a session here. A message from this runtime keeps
 * `fromSession` and `command` only.
 */
export function projectPeerMessageOrigin(
  message: Readonly<Record<string, unknown>>,
): PeerMessageOriginView | undefined {
  if (message.source !== 'communication') return undefined;
  const context = message.sourceContext ?? message.source_context;
  if (!isRecord(context) || !isRecord(context.origin)) return undefined;
  const { origin } = context;
  const { fromSession, command } = origin;
  if (typeof fromSession !== 'string' || !fromSession.trim()) return undefined;
  return {
    fromSession,
    ...(typeof command === 'string' ? { command } : {}),
    ...(origin.remote === true ? remoteSender(origin) : {}),
  };
}

function remoteSender(
  origin: Readonly<Record<string, unknown>>,
): { remote: true } & Partial<Record<RemoteSenderField, string>> {
  const sender: { remote: true } & Partial<Record<RemoteSenderField, string>> = { remote: true };
  for (const field of REMOTE_SENDER_FIELDS) {
    const value = origin[field];
    if (typeof value === 'string') sender[field] = value;
  }
  return sender;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

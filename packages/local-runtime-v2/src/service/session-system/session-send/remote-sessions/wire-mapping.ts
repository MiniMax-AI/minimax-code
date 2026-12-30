import type { LocalMavisSessionInfo } from '@mavis/agent-tools/desktop';

/**
 * Maps remote session and message wire records (DesktopService views, cloud and
 * Remote Control projections; snake_case or camelCase) to the shapes the local
 * `session` commands already return, so the model reads one format.
 */

/** DesktopService SessionStatusView → local session status. */
const DESKTOP_STATUS = ['idle', 'started', 'error', 'aborted'] as const;
/** Remote Control SessionStatus: 1 idle, 2 thinking, 3 running, 4 awaiting permission. */
const RC_STATUS: Record<number, string> = { 1: 'idle', 2: 'started', 3: 'started', 4: 'started' };

export function toMavisSession(
  raw: unknown,
  options: { readonly statusScale?: 'desktop' | 'rc' } = {},
): LocalMavisSessionInfo | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const sessionId = text(wireField(value, 'session_id', 'sessionId', 'id'));
  if (!sessionId) return undefined;
  const sessionType = wireField(value, 'session_type', 'sessionType');
  const title = text(value.title);
  return compact({
    sessionId,
    agentName: text(wireField(value, 'agent_name', 'agentName')),
    ...(isWireSessionType(sessionType) ? { sessionType } : {}),
    ...(title !== undefined ? { title } : {}),
    parentSessionId: text(wireField(value, 'parent_session_id', 'parentSessionId')),
    archived: flag(value.archived),
    pinned: flag(value.pinned),
    status: toStatus(value.status, options.statusScale ?? 'desktop'),
    createdAt: numeric(wireField(value, 'created_at', 'createdAt')),
    updatedAt: numeric(wireField(value, 'updated_at', 'updatedAt')),
    lastActiveAt: numeric(wireField(value, 'last_active_at', 'lastActiveAt', 'last_msg_at_ms')),
    workspaceDir: text(wireField(value, 'workspace_dir', 'workspaceDir')),
    isDefaultWorkspace: flag(wireField(value, 'is_default_workspace', 'isDefaultWorkspace')),
    visibility: text(value.visibility),
    purpose: text(value.purpose),
  }) as LocalMavisSessionInfo;
}

/** A session type is carried through only in the two shapes the wire uses for it. */
function isWireSessionType(value: unknown): value is number | string {
  return typeof value === 'number' || typeof value === 'string';
}

/**
 * A remote message in the local display-message shape (`msg_id`, `msg_content`, …).
 *
 * @internal Exported only for focused tests.
 */
export function toMavisMessage(raw: unknown): Record<string, unknown> | undefined {
  const value = record(raw);
  if (!value) return undefined;
  const msgId = text(wireField(value, 'msg_id', 'msgId'));
  if (!msgId) return undefined;
  const toolCalls = list(wireField(value, 'tool_calls', 'toolCalls')).flatMap(toToolCall);
  const attachments = list(value.attachments).flatMap(toAttachment);
  return compact({
    msg_id: msgId,
    ...contentFields(value),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...provenanceFields(value),
  });
}

/** The message fields that map one wire spelling straight onto one local field. */
function contentFields(value: Record<string, unknown>): Record<string, unknown> {
  return {
    parent_msg_id: text(wireField(value, 'parent_msg_id', 'parentMsgId')),
    turn_id: text(wireField(value, 'turn_id', 'turnId')),
    timestamp: numeric(value.timestamp),
    role: text(value.role),
    msg_type: numeric(wireField(value, 'msg_type', 'msgType')),
    msg_content: text(wireField(value, 'msg_content', 'msgContent')),
    msg_content_source: text(wireField(value, 'msg_content_source', 'msgContentSource')),
    thinking_content: text(wireField(value, 'thinking_content', 'thinkingContent')),
    thinking_duration_ms: numeric(wireField(value, 'thinking_duration_ms', 'thinkingDurationMs')),
    finish_reason: text(wireField(value, 'finish_reason', 'finishReason')),
  };
}

/** Where a message came from, which the local shape carries after its content. */
function provenanceFields(value: Record<string, unknown>): Record<string, unknown> {
  return {
    source: text(value.source),
    source_message_id: text(wireField(value, 'source_message_id', 'sourceMessageId')),
    kind: text(value.kind),
    origin: toPeerOrigin(value),
  };
}

/** Maps a message page, dropping records without a message ID. */
export function toMavisMessages(raw: readonly unknown[]): Record<string, unknown>[] {
  return raw.flatMap((message) => {
    const mapped = toMavisMessage(message);
    return mapped ? [mapped] : [];
  });
}

/** Most recent activity first; rows without a timestamp go last. */
export function sessionActivityMs(session: LocalMavisSessionInfo): number {
  return (
    numeric(session.lastActiveAt) ?? numeric(session.updatedAt) ?? numeric(session.createdAt) ?? 0
  );
}

const REMOTE_SENDER_FIELDS = ['fromDevice', 'fromTitle', 'fromAgent'] as const;

/**
 * Who sent a communication message, as the remote runtime's message view
 * carries it (`origin_json` text, or an `origin` object). Same shape and rules
 * as application/conversation `projectPeerMessageOrigin`, which builds that
 * view on the remote side (this layer cannot import it): `fromSession` must be
 * a non-blank string, `command` is kept when it is a string, `remote` only when
 * it is `true`, and with it `fromDevice` / `fromTitle` / `fromAgent` when they
 * are strings. Anything else is dropped; an unreadable origin yields nothing.
 */
function toPeerOrigin(value: Record<string, unknown>): Record<string, unknown> | undefined {
  // Cron, background-task and other sources also carry an origin; it is not a sender.
  if (value.source !== 'communication') return undefined;
  const origin = parseOrigin(wireField(value, 'origin_json', 'originJson', 'origin'));
  return origin ? peerOriginFields(origin) : undefined;
}

function peerOriginFields(origin: Record<string, unknown>): Record<string, unknown> | undefined {
  const { fromSession } = origin;
  if (typeof fromSession !== 'string' || !fromSession.trim()) return undefined;
  const peer: Record<string, unknown> = { fromSession };
  if (typeof origin.command === 'string') peer.command = origin.command;
  if (origin.remote !== true) return peer;
  peer.remote = true;
  for (const field of REMOTE_SENDER_FIELDS) {
    if (typeof origin[field] === 'string') peer[field] = origin[field];
  }
  return peer;
}

function parseOrigin(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return record(raw);
  try {
    return record(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function toStatus(value: unknown, scale: 'desktop' | 'rc'): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return statusType(value, scale);
  if (typeof value === 'string') return { type: normalizeStatusText(value) };
  const status = record(value);
  if (!status) return undefined;
  const base = statusBase(wireField(status, 'status_type', 'statusType', 'type'), scale);
  const message = text(status.message);
  return message ? { ...base, message } : base;
}

/**
 * The status type a status view carries: a number on one of the two scales, or
 * text. Undefined for a number neither scale knows, so an unknown numeric
 * status adds nothing rather than guessing one.
 */
function statusBase(type: unknown, scale: 'desktop' | 'rc'): Record<string, unknown> | undefined {
  if (typeof type === 'number') return statusType(type, scale);
  if (typeof type === 'string') return { type: normalizeStatusText(type) };
  return {};
}

function statusType(value: number, scale: 'desktop' | 'rc'): { type: string } | undefined {
  const type = scale === 'rc' ? RC_STATUS[value] : DESKTOP_STATUS[value];
  return type ? { type } : undefined;
}

function normalizeStatusText(value: string): string {
  const lower = value.trim().toLowerCase();
  return lower === 'running' || lower === 'thinking' || lower === 'busy' ? 'started' : lower;
}

function toToolCall(raw: unknown): Record<string, unknown>[] {
  const value = record(raw);
  if (!value) return [];
  const name = text(wireField(value, 'tool_name', 'toolName'));
  const id = text(wireField(value, 'tool_call_id', 'toolCallId'));
  if (!name || !id) return [];
  return [
    compact({
      tool_name: name,
      tool_call_id: id,
      tool_call_status: numeric(wireField(value, 'tool_call_status', 'toolCallStatus')),
      tool_call_args: text(wireField(value, 'tool_call_args', 'toolCallArgs')),
      tool_call_result_data: text(wireField(value, 'tool_call_result_data', 'toolCallResultData')),
    }),
  ];
}

/** Keeps what the model can use: name, path and type; never data URLs or read URLs. */
function toAttachment(raw: unknown): Record<string, unknown>[] {
  const value = record(raw);
  if (!value) return [];
  const meta = record(value.meta) ?? {};
  const fileName = text(metaField(value, meta, 'file_name', 'fileName'));
  const filePath = text(metaField(value, meta, 'file_path', 'filePath'));
  const mimeType = text(metaField(value, meta, 'mime_type', 'mimeType'));
  if (!fileName && !filePath) return [];
  return [
    compact({
      type: attachmentType(value.type, mimeType),
      file_name: fileName,
      file_path: filePath,
      mime_type: mimeType,
    }),
  ];
}

/** Attachment metadata sits on the record itself or inside its `meta` object. */
function metaField(
  value: Record<string, unknown>,
  meta: Record<string, unknown>,
  ...names: readonly string[]
): unknown {
  return wireField(value, ...names) ?? wireField(meta, ...names);
}

/** The declared type when the record carries one, otherwise what its media type says. */
function attachmentType(raw: unknown, mimeType: string | undefined): string {
  const declared = text(raw);
  if (declared !== undefined) return declared;
  return mimeType?.startsWith('image/') ? 'image' : 'file';
}

/** The first spelling that carries a value, as an `a ?? b ?? c` chain would read it. */
function wireField(value: Record<string, unknown>, ...names: readonly string[]): unknown {
  for (const name of names) {
    const entry = value[name];
    if (entry !== undefined && entry !== null) return entry;
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** i64 values may arrive as numbers or numeric strings. */
function numeric(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/u.test(value.trim())) return Number(value);
  return undefined;
}

function compact<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

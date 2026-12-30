import type { ConversationChannelContext } from '@mavis/conversation-contract';

import type { MessageSourceRecord } from '../../session-system/index.js';

export function resolveChannelRoute(
  input:
    | MessageSourceRecord
    | {
        readonly source: string;
        readonly sourceContext?: Readonly<Record<string, unknown>>;
      }
    | undefined,
): ConversationChannelContext | undefined {
  const source = input?.source;
  if (!source || (!source.startsWith('channel:') && source !== 'questionnaire')) {
    return undefined;
  }
  const sourceContext = nestedChannelContext(input.sourceContext);
  if (!sourceContext) return undefined;
  const platform = readString(sourceContext, 'platform');
  const chatType = readString(sourceContext, 'chatType');
  const chatId = readString(sourceContext, 'chatId');
  const senderId = readString(sourceContext, 'senderId');
  const clientName = readString(sourceContext, 'clientName');
  if (!platform || !chatType || !chatId || !senderId || !clientName) return undefined;
  return {
    platform,
    chatType,
    chatId,
    senderId,
    clientName,
    ...optionalString(sourceContext, 'threadId'),
    ...optionalString(sourceContext, 'sourceMessageId'),
    ...optionalString(sourceContext, 'contextToken'),
    ...optionalString(sourceContext, 'channel'),
    ...optionalString(sourceContext, 'channel_id'),
  };
}

/**
 * The IM chat a Bunny report-back or verdict-wake Turn answers in. Those Turns
 * are ordinary communication Turns (no message channelContext, so typing,
 * permission cards and follow-up joins stay on the desktop); only the final
 * reply observer reads this, from the origin the assignment runtime wrote:
 * `assignmentReport.channel` or `verdictWake.channel`. The address carries no
 * WeChat context token; the transport uses the one it cached for the chat.
 */
export function resolveAssignmentReplyRoute(
  input:
    | MessageSourceRecord
    | {
        readonly source: string;
        readonly sourceContext?: Readonly<Record<string, unknown>>;
      }
    | undefined,
): ConversationChannelContext | undefined {
  return readReplyAddress(assignmentAddress(input));
}

/**
 * The IM chat a Bunny wake Turn answers in: a run of a schedule Bunny created
 * from that chat (`cron`, `sourceContext.replyChannel`), or the delivery of
 * background tasks it started from that chat (`background-task`,
 * `sourceContext.origin.replyChannel`). Like an assignment reply, only the
 * final reply observer reads this, so the rest of the Turn stays on the desktop.
 */
export function resolveWakeReplyRoute(
  input:
    | MessageSourceRecord
    | {
        readonly source: string;
        readonly sourceContext?: Readonly<Record<string, unknown>>;
      }
    | undefined,
): ConversationChannelContext | undefined {
  // Only a background-task wake carries the message that started the work, so
  // its reply can quote it. A schedule run has no such message and keeps its
  // plain send.
  return readReplyAddress(wakeAddress(input), {
    withSourceMessageId: isBackgroundTaskWake(input),
  });
}

/**
 * The IM chat a Turn's work came from: the chat that sent its input, or the chat a system wake
 * (report, verdict, schedule, background task) answers in. Address fields only: a transport token
 * such as the WeChat context token stays in the channel's own cache and is never returned here.
 */
export function turnOriginChannel(input: RouteInput): ConversationChannelContext | undefined {
  return readReplyAddress(
    resolveChannelRoute(input) ??
      resolveAssignmentReplyRoute(input) ??
      resolveWakeReplyRoute(input),
  );
}

/** The address fields two chats are compared by. */
export interface TurnReplyChannel {
  readonly platform: string;
  readonly clientName: string;
  readonly chatId: string;
  readonly threadId?: string;
}

/**
 * The IM chat a Turn answers in, whichever way that Turn was started.
 *
 * One resolver for the three shapes a reply address arrives in, so a caller never
 * has to know whether the Turn was an inbound IM message (`channel:*`), a Bunny
 * report-back / verdict wake (`communication`), or a schedule / background-task wake
 * (`cron`, `background-task`). Each of those is already parsed by the rules above;
 * this only picks the first that yields an address, in the order the final-reply
 * observer uses.
 */
export function resolveTurnReplyChannel(input: RouteInput): TurnReplyChannel | undefined {
  return (
    resolveChannelRoute(input) ?? resolveAssignmentReplyRoute(input) ?? resolveWakeReplyRoute(input)
  );
}

/**
 * Whether a notification and a running Turn belong to the SAME chat, so the
 * notification may join that Turn.
 *
 * Two desktop Turns (neither carries an address) are the same chat: there is no IM
 * reply to misroute. Every other pair must agree on platform, client, chat and
 * thread — a blank thread id and an absent one are the same thread, as everywhere
 * else here. One side addressed and the other not is NEVER the same chat: that is
 * exactly the case where one chat's completion would otherwise be answered inside
 * another chat's running Turn, and that whole Turn's reply would go to the wrong
 * chat.
 */
export function sameReplyChannel(
  left: TurnReplyChannel | undefined,
  right: TurnReplyChannel | undefined,
): boolean {
  if (!left || !right) return left === undefined && right === undefined;
  return (
    left.platform === right.platform &&
    left.clientName === right.clientName &&
    left.chatId === right.chatId &&
    (left.threadId ?? '') === (right.threadId ?? '')
  );
}

type RouteInput =
  | MessageSourceRecord
  | {
      readonly source: string;
      readonly sourceContext?: Readonly<Record<string, unknown>>;
    }
  | undefined;

/**
 * The fields a reply address a Bunny Turn carries is missing, when it carries
 * one that cannot be sent to; undefined when it carries none or a complete one.
 * A stored address may lack the sender (the store keeps it optional), but the
 * delivery gate needs it to check the chat's creator, so such a reply stays on
 * the desktop and the caller logs why.
 */
export function incompleteReplyAddress(input: RouteInput): readonly string[] | undefined {
  return missingReplyAddressFields(assignmentAddress(input) ?? wakeAddress(input));
}

/**
 * The fields a stored chat address is missing before a reply can go there; undefined when it
 * is complete or is no address at all. The one rule every Bunny reply address is checked by,
 * whether it rides on a Turn's origin or is read from a task's stored `originChannel`.
 */
export function missingReplyAddressFields(value: unknown): readonly string[] | undefined {
  const channel = readRecord(value);
  if (!channel) return undefined;
  const missing = REPLY_ADDRESS_FIELDS.filter((key) => !readString(channel, key));
  return missing.length ? missing : undefined;
}

function assignmentAddress(input: RouteInput): unknown {
  if (input?.source !== 'communication') return undefined;
  const origin = readRecord(input.sourceContext?.origin);
  return (
    readRecord(readRecord(origin?.assignmentReport)?.channel) ??
    readRecord(readRecord(origin?.verdictWake)?.channel)
  );
}

function wakeAddress(input: RouteInput): unknown {
  if (input?.source === 'cron') return input.sourceContext?.replyChannel;
  if (input?.source !== 'background-task') return undefined;
  const origin = readRecord(input.sourceContext?.origin);
  return origin?.kind === 'background-task-terminal' ? origin.replyChannel : undefined;
}

/**
 * A delivery of background tasks Bunny started from an IM chat.
 *
 * The single predicate behind BOTH halves of that reply's shape: whether it
 * quotes the message that started the work ({@link resolveWakeReplyRoute}) and
 * whether it runs as `replyScope: 'background'` (the final reply observer).
 * Exported so the two can never drift apart.
 */
export function isBackgroundTaskWake(input: RouteInput): boolean {
  return input?.source === 'background-task' && wakeAddress(input) !== undefined;
}

/**
 * Every field a reply needs. The sender is required too: the delivery gate
 * (`canDeliverToChannel`) checks a coordinator chat's creator by it.
 */
const REPLY_ADDRESS_FIELDS = ['platform', 'chatType', 'chatId', 'senderId', 'clientName'] as const;

/**
 * Only address fields; a partial address reads as none.
 *
 * `sourceMessageId` is opt-in: a reply quotes the message it answers only when
 * the caller says that message is the one being answered. QQ reports retain the
 * originating message because the platform requires an event for replies.
 * Scheduled runs explicitly omit that message.
 */
export function readReplyAddress(
  value: unknown,
  options: { readonly withSourceMessageId?: boolean } = {},
): ConversationChannelContext | undefined {
  const channel = readRecord(value);
  if (!channel) return undefined;
  const platform = readString(channel, 'platform');
  const chatType = readString(channel, 'chatType');
  const chatId = readString(channel, 'chatId');
  const senderId = readString(channel, 'senderId');
  const clientName = readString(channel, 'clientName');
  if (!platform || !chatType || !chatId || !senderId || !clientName) return undefined;
  return {
    platform,
    chatType,
    chatId,
    senderId,
    clientName,
    ...optionalString(channel, 'threadId'),
    ...((options.withSourceMessageId ?? platform === 'qq')
      ? optionalString(channel, 'sourceMessageId')
      : {}),
  };
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function nestedChannelContext(
  sourceContext: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!sourceContext) return undefined;
  const nested = sourceContext.channelContext;
  return nested && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as Readonly<Record<string, unknown>>)
    : sourceContext;
}

function optionalString(
  value: Readonly<Record<string, unknown>>,
  key: string,
): Readonly<Record<string, string>> {
  const field = readString(value, key);
  return field ? { [key]: field } : {};
}

function readString(value: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const field = value[key];
  return typeof field === 'string' && field.trim() ? field : undefined;
}

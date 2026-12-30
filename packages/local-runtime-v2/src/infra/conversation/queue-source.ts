/**
 * Where a queued message originated from. Channel-sourced items carry the
 * originating IM platform so the dispatcher can:
 *   1. Skip non-channel dispatchers (api / cron).
 *   2. Locate the originating channel binding / context for delivery.
 *
 * Kept in sync with the upstream UI contract `daemonQueueSource`:
 *   api | cron | thread-goal | channel:wechat | channel:feishu | channel:telegram
 */
export type LocalQueuedMessageSource =
  | 'api'
  | 'cron'
  | 'thread-goal'
  | 'channel:wechat'
  | 'channel:feishu'
  | 'channel:qq'
  | 'channel:telegram'
  | 'channel:wecom'
  | 'channel:dingtalk'
  | 'channel:slack'
  | 'channel:discord';

/** True iff the source identifies an IM-channel item that requires platform-aware drain. */
export function isChannelQueueSource(source: LocalQueuedMessageSource): boolean {
  return source.startsWith('channel:');
}

export type MessageQueueOpSourceLabel = 'api' | 'cron' | 'channel';

/**
 * Collapse a queue-item source into the bounded `source` label of
 * `message_queue_op_total`. Raw `channel:<platform>` values would grow the
 * label set per platform, so all IM channels share one `channel` bucket.
 */
export function normalizeQueueSourceLabel(
  source: LocalQueuedMessageSource,
): MessageQueueOpSourceLabel {
  if (source === 'cron') return 'cron';
  return isChannelQueueSource(source) ? 'channel' : 'api';
}

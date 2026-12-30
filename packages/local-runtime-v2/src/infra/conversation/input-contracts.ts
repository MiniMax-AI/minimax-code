export interface LocalMessageAttachment {
  type: 'file' | 'image';
  filePath: string;
  fileName: string;
  mimeType: string;
  desktopPath?: string;
  dataUrl?: string;
  assetId?: string;
  /**
   * Download failure marker. When set, `filePath` may be empty (or
   * point to a placeholder); downstream code should treat the
   * attachment as a text-only marker instead of fetching bytes from
   * disk. Per-platform sentinel values:
   *   - 'iLink_api_pending'  — WeChat iLink protocol not yet confirmed (P1-D)
   *   - 'download_failed'    — fetching or saving the attachment failed
   *   - 'asset_too_large'    — QQ attachment exceeds the download size limit
   *   - 'asset_remote_url_invalid' — QQ attachment URL or redirect failed HTTPS safety checks
   */
  error?: string;
}

/** Quoted message context for IM reply-in-thread. */
export interface LocalMessageQuotedMessage {
  /** Text content of the quoted message. */
  text: string;
  /** Display name of the quoted message sender (if available). */
  senderName?: string;
}

/** Channel origin metadata attached to IM-sourced messages. */
export interface LocalMessageChannelContext {
  platform: string;
  chatType: string;
  chatId: string;
  senderId: string;
  clientName: string;
  /**
   * Thread/topic the inbound message lived in (Telegram forum topic /
   * Feishu thread). Present only for genuinely threaded messages; used to
   * route turn-scoped outbound (e.g. permission cards) back into the thread.
   */
  threadId?: string;
  sourceMessageId?: string;
  contextToken?: string;
  /** Immutable custom-Agent owner identity captured at channel admission. */
  targetAgentId?: string;
}

export interface LocalMessageInput {
  content: string;
  attachments: LocalMessageAttachment[];
  queueItemId?: string;
  /** Optional protocol source for history-only synthetic user messages (e.g. cron reports). */
  source?: string;
  /** Optional structured origin metadata forwarded to UI renderers. */
  origin?: unknown;
  /** Present when the user replied to a specific message in an IM channel. */
  quotedMessage?: LocalMessageQuotedMessage;
  /** Present when the message originated from an IM channel (feishu/telegram/wechat). */
  channelContext?: LocalMessageChannelContext;
}

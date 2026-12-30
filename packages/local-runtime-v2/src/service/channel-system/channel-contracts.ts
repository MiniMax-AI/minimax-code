/**
 * Channel-domain wire/data contracts for the v2 IM owner.
 *
 * Migration copy (MR1 of the LocalRuntimeV2 IM migration): consolidated from
 * v1 `packages/local-runtime/src/channels/infra.ts` (contract section),
 * `messages/input.ts` (IM-facing message types) and
 * `channels/channel-im-receipts.ts` (receipt metadata types). The v1 sources
 * stay untouched until MR3 removes them; keep both sides field-compatible in
 * the meantime because they describe the same persisted YAML documents and
 * inbound payloads.
 *
 * Everything in this file must stay free of I/O, mutable state and transport
 * (Request/Response) types so every channel-system directory can depend on it.
 */

import type { ChannelPlatform, ChannelRoutingMode, SessionStrategy } from '@mavis/shared';

export type { ChannelPlatform, ChannelRoutingMode, SessionStrategy } from '@mavis/shared';

const CHANNEL_PLATFORM_REGISTRY: Record<string, true> = {
  feishu: true,
  telegram: true,
  wechat: true,
  qq: true,
  wecom: true,
  dingtalk: true,
  slack: true,
  discord: true,
};

/** @internal Exported only for focused tests. */
export const CHANNEL_PLATFORMS: readonly ChannelPlatform[] = Object.keys(
  CHANNEL_PLATFORM_REGISTRY,
) as ChannelPlatform[];

export function isChannelPlatform(value: unknown): value is ChannelPlatform {
  return typeof value === 'string' && Object.hasOwn(CHANNEL_PLATFORM_REGISTRY, value);
}

// ── IM-facing message contracts (v1 source: messages/input.ts) ──────────────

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

// ── Channel runtime contracts (v1 source: channels/infra.ts) ────────────────

export type LocalChannelLaneName = 'interactive' | 'control' | 'proactive' | string;

/** Live provenance supplied by the credential-backed WS adapter, never by JSON payloads. */
export interface FeishuWsSource {
  clientName: string;
  appId: string;
}

export interface LocalChannelContext {
  platform: ChannelPlatform;
  chatType: string;
  chatId: string;
  senderId: string;
  clientName: string;
  /** Live provider open_id, never inferred from a flat senderId or user_id. */
  feishuSenderOpenId?: string;
  feishuWsSource?: FeishuWsSource;
  /** Captured from the live iLink monitor's QR binding; never accepted from payload JSON. */
  wechatPollBindingId?: string;
  /** Proof attached only by the live, paired QQ gateway adapter. */
  qqPairingProofId?: string;
  /** Optional bound workspace directory for multi-IM channels (wecom/dingtalk/slack). */
  workspaceDir?: string;
  /**
   * Thread/topic ID (Feishu `thread_id`, Slack `thread_ts`, etc.). Present
   * ONLY when the inbound message actually lives inside a thread/topic — a
   * plain quoted reply (Feishu `parent_id` without a thread) does NOT set it.
   * Outbound adapters use this to route the reply back into the same thread
   * instead of the top-level conversation.
   */
  threadId?: string;
  /**
   * Platform message ID of the inbound message that triggered this turn.
   * Thread-aware outbound (e.g. Feishu `reply` + `reply_in_thread`) needs a
   * concrete message ID inside the thread to anchor the reply. Best-effort:
   * absent when the ctx is reconstructed without the original message id.
   */
  sourceMessageId?: string;
  /** iLink reply context token carried by WeChat inbound messages. */
  contextToken?: string;
  /** Internal custom-Agent owner identity retained while rebuilding a queued IM turn. */
  targetAgentId?: string;
  lane?: LocalChannelLaneName;
  hasMention?: boolean;
  /** Feishu group message contains a platform-level @all mention. */
  mentionAll?: boolean;
}

export interface LocalChannelBinding {
  key: string;
  platform: ChannelPlatform;
  clientName: string;
  chatId: string;
  senderId: string;
  threadId: string;
  lane: LocalChannelLaneName;
  agentName: string;
  sessionId: string;
  strategy: SessionStrategy;
  pinned: boolean;
  routeRuleId?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Additive v2 owner, Project, intent and CAS fields. */
  exactOwnerName: string;
  ownerInstanceId?: string;
  projectKey: string;
  routingMode: ChannelRoutingMode;
  generation: number;
}

export interface LocalChannelMessageFilter {
  mode: 'result' | 'full';
  includeToolSummary: boolean;
  /**
   * Whether a Feishu card patched in place after a long turn may send the
   * extra in-thread reminder. Resolved on read: an explicit boolean on disk
   * wins, otherwise the per-client default (coordinator off, everyone else on).
   */
  taskExtraReminder: boolean;
}

export interface LocalChannelBindingWrite {
  agentName: string;
  sessionId: string;
  strategy: SessionStrategy;
  pinned?: boolean;
  routeRuleId?: string | null;
  exactOwnerName?: string;
  ownerInstanceId?: string;
  projectKey?: string;
  routingMode?: ChannelRoutingMode;
}

export interface LocalChannelResolvedRoute {
  blocked: boolean;
  agentName: string;
  sessionId?: string;
  strategy: SessionStrategy;
  ruleId: string | null;
  sessionTitle: string;
  binding?: LocalChannelBinding;
  /** Present only for the V2 Connection -> Binding route. */
  imRoute?: LocalImRouteMetadata;
  targetAgentId?: string;
}

export interface LocalChannelInboundResult {
  handled: boolean;
  command?: LocalChannelSlashCommandName;
  reply?: string;
  route?: LocalChannelResolvedRoute;
  sessionId?: string;
  queueItemId?: string;
  /** Snapshot of active/queued work ahead at the owner enqueue boundary. */
  queueAhead?: number;
  /**
   * 1-based rank among still-queued (unclaimed) messages at admission. Unlike
   * `queueAhead` it never counts the running Turn.
   */
  queuePosition?: number;
  /**
   * Why an IM follow-up that asked for immediate send was queued instead.
   * The runner replaces the generic queued notice with a reason notice.
   */
  queueReason?: LocalChannelQueueReason;
  /** Set when the message was merged into the running IM Turn instead of queued. */
  steered?: LocalChannelSteerOutcome;
  lane: LocalChannelLaneName;
  /**
   * Set to true when the inbound event was suppressed by the dedup cache
   * inside `checkChannelAccess`. The HTTP layer turns this into the runner's
   * `deduplicated` flag so callers can distinguish a 200 dedup from a real
   * 200 inbound.
   */
  deduplicated?: boolean;
  /**
   * Optional human-readable reason returned when the inbound was rejected by
   * the owner gate or hard-blocked because it is a non-p2p message. Exposed
   * to IM clients as a private `reply` so the sender understands why their
   * message was dropped.
   */
  accessDeniedReason?: string;
  /** Enables the runner to log the actual delivery result for a V2 IM receipt. */
  imReceipt?: LocalChannelImReceipt;
}

interface LocalChannelInboundInput {
  ctx: LocalChannelContext;
  text: string;
  /** Formatted after downloads and used only for ordinary conversation enqueue. */
  conversationText?: string;
  attachments?: LocalMessageAttachment[];
  quotedMessage?: LocalMessageQuotedMessage;
  /** The platform's event ID for inbound deduplication. */
  eventId?: string;
  /** One-shot access decision for the original text and event. */
  preflight?: LocalChannelPreflightToken;
}

export interface LocalChannelRunnerInboundInput extends LocalChannelInboundInput {
  /** Original platform event for permission or questionnaire replies. */
  raw?: unknown;
  /** When true, only permission/questionnaire interceptors run; unmatched events never enqueue a chat turn. */
  interactiveOnly?: boolean;
}

export interface LocalChannelBridgeInboundInput extends LocalChannelInboundInput {
  /** Interim reply for commands that report progress. */
  onProgress?: (text: string) => Promise<void>;
}

/**
 * One-shot access decision shared by transports that need to gate side effects
 * before entering the runner (Feishu WS reactions/cards are one example).
 * The token is intentionally tied to the exact normalized input so a caller
 * cannot reuse it for another message or after changing the payload.
 */
export interface LocalChannelPreflightToken {
  readonly ctx: LocalChannelContext;
  readonly text: string;
  readonly eventId?: string;
  readonly lane: LocalChannelLaneName;
}

export type LocalChannelPreflightResult =
  | { allowed: true; token: LocalChannelPreflightToken }
  | { allowed: false; inbound: LocalChannelInboundResult };

/**
 * Why an IM follow-up under the "immediate send" preference still queued:
 * - `non_im_turn`: the running Turn was not started from IM (desktop, cron,
 *   task, ...), so merging would leave the reply off this IM chat;
 * - `other_im_chat`: the running Turn replies to a different IM chat.
 */
export type LocalChannelQueueReason = 'non_im_turn' | 'other_im_chat';

/**
 * `merged`: joined the running Turn of the same IM chat; `duplicate`: a replay
 * of an event this Session already admitted (merged, queued, or the start of a
 * Turn), so nothing is delivered again and no acknowledgement is sent.
 */
type LocalChannelSteerOutcome = 'merged' | 'duplicate';

export interface LocalChannelEnqueueReceipt {
  itemId: string;
  ahead?: number;
  position?: number;
  queueReason?: LocalChannelQueueReason;
}

/** Enqueue result when the message joined the running Turn instead of the queue. */
export interface LocalChannelSteerReceipt {
  steered: LocalChannelSteerOutcome;
  /** Turn holding the message; unknown for a replay of a still-queued message. */
  turnId?: string;
}

export interface LocalChannelEnqueueMessage {
  content: string;
  attachments?: LocalMessageAttachment[];
  quotedMessage?: LocalMessageQuotedMessage;
  channelContext?: LocalMessageChannelContext;
}

/**
 * Single source of truth for the local-runtime IM slash commands. The parser
 * allowlist, the `LocalChannelSlashCommandName` union and the slash-command
 * dispatch registry all derive from this constant so a new command is added in
 * exactly one place. `/pin` is intentionally NOT listed — the slash command
 * was retired (see knowledge/proposals/im-slash-compact-command.md §2.1). The
 * historical `bindingStore.pin()` storage API and `SessionStrategy='pin'`
 * value remain only to read old data; routing treats them as the normal Root
 * strategy.
 *
 * `/btw` is intentionally hidden this iteration — it is NOT a supported
 * command for now. The parser therefore treats `/btw …` as an ordinary message
 * (returns undefined → normal enqueue → LLM), same as retired `/pin`.
 */
export const LOCAL_CHANNEL_SLASH_COMMANDS = ['new', 'clear', 'stop', 'compact'] as const;

export type LocalChannelSlashCommandName = (typeof LOCAL_CHANNEL_SLASH_COMMANDS)[number];

export interface LocalChannelSlashCommand {
  name: LocalChannelSlashCommandName;
  args: string;
}

/**
 * Transport-agnostic extras threaded from the inbound pipeline into a
 * slash-command handler. Today only carries the `onProgress` seam the
 * `/compact` handler uses for its two-stage progress line; keeping it a struct
 * lets future commands add per-command context without changing the registry
 * signature.
 */
export interface LocalSlashCommandExtras {
  onProgress?: (text: string) => Promise<void>;
  /** Stable inbound id used to make conversation-level `/new` replay-safe. */
  requestId?: string;
}

// ── IM receipt metadata (v1 source: channels/channel-im-receipts.ts) ────────

/** Internal identifiers for a V2 IM Connection route; never a legacy Binding. */
export interface LocalImRouteMetadata {
  connectionId: string;
  bindingId: string;
  /** Retained only for a Binding that was migrated from the old YAML map. */
  imConversationId?: string;
}

/** Metadata for a generated V2 IM receipt. It intentionally contains no external identity or text. */
export interface LocalChannelImReceipt {
  /** Hashed request correlation key; never log the raw mutation receipt id. */
  requestKey: string;
  code: string;
  stage: 'route_validation' | 'enqueue' | 'new_receipt';
  imRoute: LocalImRouteMetadata;
  sessionId?: string;
}

/**
 * Side-effect-free authorization verdict for interactive channel actions
 * (Feishu card clicks, Telegram inline-keyboard callbacks, numbered/command replies).
 */
export type ChannelInteractiveAuthResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly kind: 'coordinator' | 'access_control';
      readonly reason: string;
    };

/**
 * Safe variant of {@link channelContextFromMessageContext} for recovery paths:
 * returns `undefined` when a persisted row carries an unknown/future platform
 * so one unrecognised row is skipped instead of aborting the recovery batch.
 */
export function tryChannelContextFromMessageContext(
  ctx: LocalMessageChannelContext,
): LocalChannelContext | undefined {
  if (!isChannelPlatform(ctx.platform)) return undefined;
  return {
    platform: ctx.platform,
    chatType: ctx.chatType,
    chatId: ctx.chatId,
    senderId: ctx.senderId,
    clientName: ctx.clientName,
    ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
    ...(ctx.sourceMessageId ? { sourceMessageId: ctx.sourceMessageId } : {}),
    ...(ctx.contextToken ? { contextToken: ctx.contextToken } : {}),
    ...(ctx.targetAgentId ? { targetAgentId: ctx.targetAgentId } : {}),
  };
}

/** Convert a persisted origin to the transport context for a delayed reply. */
export function channelContextFromMessageContext(
  ctx: LocalMessageChannelContext,
): LocalChannelContext {
  const converted = tryChannelContextFromMessageContext(ctx);
  if (!converted) {
    throw new Error(`Unsupported questionnaire channel platform: ${ctx.platform}`);
  }
  return converted;
}

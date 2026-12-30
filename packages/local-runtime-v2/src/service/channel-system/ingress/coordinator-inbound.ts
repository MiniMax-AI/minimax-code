const isP2pChat = (chatType?: string): boolean => chatType === "p2p" || chatType === "direct" || chatType === "private";
/**
 * Coordinator (Bunny) IM admission. A Connection bound to Bunny routes into
 * Bunny's single main conversation. On platforms whose binding carries a
 * creator proof (see {@link coordinatorRequiresCreatorProof}) its inbound
 * surface is deliberately narrower than an ordinary Agent's:
 *   - only the Bot owner's direct (p2p) messages are admitted; group traffic
 *     never reaches the main conversation (a mention gets a short notice,
 *     anything else is dropped silently);
 * Telegram proves its creator through the binding's own one-time claim code
 * (`telegram-store.ts`), so it runs the same gate.
 * On every platform:
 *   - `/new` / `/clear` never create a replacement conversation;
 *   - admitted text carries a one-line origin header so Bunny can tell the
 *     message came from an IM channel rather than the desktop composer.
 */
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';

const isChannelSenderAuthorized = (..._args: any[]): boolean => false;
const normalizeAccessSenderId = (v: unknown): string => String(v ?? "");
import type {
  ChannelPlatform,
  LocalChannelContext,
  LocalChannelInboundResult,
  LocalChannelLaneName,
} from '../channel-contracts.js';
import { channelPrefersZh, channelText as t } from '../delivery/receipt-locale.js';

/** Internal reason surfaced on a rejected coordinator inbound. */
const COORDINATOR_ACCESS_DENIED_REASON = 'coordinator-owner-p2p-only';

export function isCoordinatorAgentName(agentName: string | undefined): boolean {
  return isBunnyAgentName(agentName);
}

/**
 * Platforms whose Bunny binding stores a proof of the Bot creator: Feishu keeps
 * the app-registration `open_id`, WeChat the scanning account's
 * `ilink_user_id`, Telegram the owner recorded when the binding's one-time
 * claim code was presented. Only these run the creator + p2p gate below.
 *
 * A BotFather token says nothing about who owns the bot, so Telegram's proof is
 * only as strong as the claim code: nobody can present it except someone who
 * already has the desktop that bound the bot.
 */
const COORDINATOR_CREATOR_PROOF_PLATFORMS: ReadonlySet<string> = new Set<string>([
  'feishu',
  'telegram',
  'wechat',
  'qq',
  'wecom',
  'dingtalk',
  'slack',
]);

const COORDINATOR_PLATFORM_CREATOR_IDENTITY_PLATFORMS: ReadonlySet<string> =
  new Set<string>(['feishu', 'wechat', 'qq', 'wecom', 'dingtalk', 'slack']);

/**
 * Whether `platform` qualifies for automatic closed-task deliverable attachment
 * on Bunny report replies. Includes platforms with native creator identity
 * (Feishu, WeChat, QQ) and claimed multi-IM channels (WeCom, DingTalk, Slack),
 * while keeping Telegram and Discord excluded.
 */
export function coordinatorHasPlatformCreatorIdentity(platform: ChannelPlatform): boolean {
  return COORDINATOR_PLATFORM_CREATOR_IDENTITY_PLATFORMS.has(platform);
}

/** Whether a coordinator route on `platform` must pass the Bot-creator gate. */
export function coordinatorRequiresCreatorProof(platform: ChannelPlatform): boolean {
  return COORDINATOR_CREATOR_PROOF_PLATFORMS.has(platform);
}

/**
 * Inbound gate for a coordinator route: the owner + p2p gate below on every
 * creator-proof platform.
 */
export async function gateCoordinatorInbound(
  ctx: LocalChannelContext,
  lane: LocalChannelLaneName,
  checkCreator: ((ctx: LocalChannelContext, mode: 'inbound') => Promise<boolean>) | undefined,
): Promise<LocalChannelInboundResult | undefined> {
  if (!coordinatorRequiresCreatorProof(ctx.platform)) return undefined;
  return denyCoordinatorInbound({
    ctx,
    lane,
    checkCreator: checkCreator ? (context) => checkCreator(context, 'inbound') : undefined,
  });
}

/**
 * Owner + p2p gate for a coordinator route. Returns the terminal inbound
 * result when the message must not enter the main conversation, undefined
 * when it may proceed. Missing registration proof fails closed.
 */
async function denyCoordinatorInbound(input: {
  ctx: LocalChannelContext;
  lane: LocalChannelLaneName;
  checkCreator: ((ctx: LocalChannelContext) => Promise<boolean>) | undefined;
}): Promise<LocalChannelInboundResult | undefined> {
  const { ctx, lane, checkCreator } = input;
  const isZh = channelPrefersZh(ctx.platform);
  if (!isP2pChat(ctx.chatType)) {
    return {
      handled: true,
      lane,
      accessDeniedReason: COORDINATOR_ACCESS_DENIED_REASON,
      // Replying to every group message would spam the group; answer only
      // when the Bot was explicitly mentioned.
      ...(ctx.hasMention
        ? {
            reply: isZh
              ? 'Bunny 暂不支持群聊，请私聊我。'
              : 'Bunny does not support group chats yet. Please message me directly.',
          }
        : {}),
    };
  }
  // Registration proof only. Historical first-DM owner rows are never consulted.
  try {
    if ((await checkCreator?.(ctx)) === true) return undefined;
  } catch {
    // Identity storage/provider failures cannot authorize access.
  }
  return {
    handled: true,
    lane,
    accessDeniedReason: COORDINATOR_ACCESS_DENIED_REASON,
    reply: unverifiedCreatorReply(ctx.platform),
  };
}

const UNVERIFIED_CREATOR_REPLIES: Partial<Record<string, (loc: string) => string>> = {
  wechat: (loc) =>
    t(
      '请用绑定 Bunny 时扫码的微信私聊我。如果是你本人，请在桌面的 Bunny 设置 → 远程中重新扫码连接微信。',
      'Please message me directly from the WeChat account used to scan the QR code when binding Bunny. If that is you, re-scan to connect WeChat in Bunny Settings -> Remote on Desktop.',
      loc,
    ),
  telegram: (loc) =>
    t(
      'Bunny 只接受已确认身份的主人私聊。请在桌面端查看确认码并私聊发送给我；如果找不到确认码，请在桌面的 Bunny 设置 → 远程中重新连接 Telegram。',
      'Bunny only accepts its verified owner in a direct message. Send the confirmation code shown on Desktop to this bot; if you cannot find it, reconnect Telegram in Bunny Settings -> Remote on Desktop.',
      loc,
    ),
  qq: (loc) =>
    t(
      '请用桌面上配对的 QQ 账号私聊 Bunny。',
      'Please message Bunny using the QQ account paired on Desktop.',
      loc,
    ),
  wecom: (loc) =>
    t(
      'Bunny 只接受已批准认主的企业微信本人私聊。如果是你本人，请在桌面端确认或重新绑定企业微信。',
      'Bunny only accepts direct messages from the approved WeCom owner. Re-verify or reconnect WeCom on Desktop if that is you.',
      loc,
    ),
  dingtalk: (loc) =>
    t(
      'Bunny 只接受已批准认主的钉钉本人私聊。如果是你本人，请在桌面端确认或重新绑定钉钉。',
      'Bunny only accepts direct messages from the approved DingTalk owner. Re-verify or reconnect DingTalk on Desktop if that is you.',
      loc,
    ),
  slack: (loc) =>
    t(
      'Bunny 只接受已批准认主的 Slack 本人私聊。如果是你本人，请在桌面端确认或重新绑定 Slack。',
      'Bunny only accepts direct messages from the approved Slack owner. Re-verify or reconnect Slack on Desktop if that is you.',
      loc,
    ),
};

function defaultUnverifiedCreatorReply(loc: string): string {
  return t(
    'Bunny 仅接受已验证的 Bot 创建者私聊。旧绑定或身份缺失时，请在桌面重新完成 Bot 创建授权。',
    'Bunny only accepts its verified Bot creator. Legacy or unverified bindings require Bot creation authorization on Desktop.',
    loc,
  );
}

/** What an unproven sender is told, per platform. */
function unverifiedCreatorReply(platform: ChannelPlatform): string {
  const loc = channelPrefersZh(platform) ? 'zh' : 'en';
  const entry = UNVERIFIED_CREATOR_REPLIES[platform] ?? defaultUnverifiedCreatorReply;
  return entry(loc);
}

/** `/new` and `/clear` reply for a coordinator route: no new conversation. */
export function coordinatorNewCommandReply(platform: ChannelPlatform): string {
  const loc = channelPrefersZh(platform) ? 'zh' : 'en';
  return t(
    'Bunny 只有一个主对话，无需新建；继续发消息即可。',
    'Bunny has a single main conversation, so there is nothing to start; just keep messaging.',
    loc,
  );
}

const PLATFORM_LABELS: Record<string, (loc: string) => string> = {
  feishu: (loc) => t('飞书', 'Feishu', loc),
  telegram: () => 'Telegram',
  qq: () => 'QQ',
  wechat: (loc) => t('微信', 'WeChat', loc),
  wecom: (loc) => t('企业微信', 'WeCom', loc),
  dingtalk: (loc) => t('钉钉', 'DingTalk', loc),
  slack: () => 'Slack',
  discord: () => 'Discord',
};

/**
 * One-line origin header prepended to an admitted coordinator message. It is
 * built only after {@link denyCoordinatorInbound} admitted the message, and
 * that gate admits only the verified Bot creator's direct messages, so the
 * sender is the owner. The platform sender id stays out of the conversation
 * text; the Turn's channelContext still carries it.
 */
function coordinatorOriginHeader(ctx: LocalChannelContext): string {
  const loc = channelPrefersZh(ctx.platform) ? 'zh' : 'en';
  const label = PLATFORM_LABELS[ctx.platform](loc);
  const chat = isP2pChat(ctx.chatType)
    ? t('私聊', 'direct message', loc)
    : t('群聊', 'group chat', loc);
  return t(
    '[来自{label} · {chat} · 发送者：本人]',
    '[From {label} · {chat} · sender: owner]',
    loc,
  )
    .replace('{label}', label)
    .replace('{chat}', chat);
}

export function withCoordinatorOrigin(ctx: LocalChannelContext, text: string): string {
  return `${coordinatorOriginHeader(ctx)}\n${text}`;
}

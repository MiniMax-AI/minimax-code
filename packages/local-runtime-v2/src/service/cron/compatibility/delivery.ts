/**
 * Local-runtime implementation of the cron `ChannelDeliveryPort`.
 *
 * Bridges the agent-core cron executor's delivery surface (explicit
 * `delivery: { channel, chatId }` targets and IM auto-delivery to bound
 * chats — daemon `MultiChannelClient.getRunner` + `channelBindingStore`
 * parity) onto the local channel stack:
 *
 * - `getRunner(clientName)` resolves the platform from the local client-id
 *   convention (`<agent>` = feishu, `telegram:<agent>`, `wechat:<agent>`)
 *   and sends through `LocalChannelRunner`'s registered clients.
 * - Unconfigured channels are skipped with one structured log at the send
 *   boundary instead of failing the cron run (daemon offline-runner parity).
 * - `listBindingsByAgent` (the IM auto-delivery gate via
 *   `supportsImAutoDelivery`) is intentionally NOT exposed for now — see the
 *   TODO on the returned port. The desktop product has no IM-binding surface
 *   yet, so the gate only produced a misleading prompt note with no delivery.
 */

import type { ChannelDeliveryPort, CronChannelRunner } from '@mavis/cron';

import type { HostChannelSubsystemPort } from '../../channel-system/index.js';
import { imLogger as logger } from '../../../infra/logging/im-logger.js';

/**
 * MR2: cron delivery consumes the host channel port instead of concrete
 * runner/store/Api instances, so the same code path serves both the internal
 * (standalone v1) and external (Local Runtime V2-owned) channel subsystems.
 */
export interface LocalCronChannelDeliveryDeps {
  channel: Pick<HostChannelSubsystemPort, 'sendChannelText' | 'isChannelConfigured'>;
}

interface ResolvedCronChannelTarget {
  platform: 'feishu' | 'telegram' | 'wechat' | 'wecom' | 'dingtalk' | 'slack';
  agentName: string;
}

/**
 * Local client-id convention (mirrors `feishuClientId` / `telegramClientId`
 * / `wechatClientId` and multi-IM `<platform>:<agent>`): a bare agent name
 * addresses the feishu client; the other platforms carry a `<platform>:` prefix.
 */
const CRON_CHANNEL_PREFIX_RULES: ReadonlyArray<{
  readonly platform: Exclude<ResolvedCronChannelTarget['platform'], 'feishu'>;
  readonly prefix: string;
  readonly splitConnectionId: boolean;
}> = [
  { platform: 'telegram', prefix: 'telegram:', splitConnectionId: false },
  { platform: 'wechat', prefix: 'wechat:', splitConnectionId: false },
  { platform: 'wecom', prefix: 'wecom:', splitConnectionId: true },
  { platform: 'dingtalk', prefix: 'dingtalk:', splitConnectionId: true },
  { platform: 'slack', prefix: 'slack:', splitConnectionId: true },
];

function resolveCronChannelTarget(clientName: string): ResolvedCronChannelTarget | undefined {
  const trimmed = clientName.trim();
  if (!trimmed) return undefined;
  for (const rule of CRON_CHANNEL_PREFIX_RULES) {
    if (!trimmed.startsWith(rule.prefix)) continue;
    const rest = trimmed.slice(rule.prefix.length);
    const sep = rule.splitConnectionId ? rest.indexOf(':') : -1;
    const agentName = (sep >= 0 ? rest.slice(0, sep) : rest) || 'mavis';
    return { platform: rule.platform, agentName };
  }
  return { platform: 'feishu', agentName: trimmed };
}

export function buildLocalCronChannelDelivery(
  deps: LocalCronChannelDeliveryDeps,
): ChannelDeliveryPort {
  const isConfigured = (target: ResolvedCronChannelTarget): Promise<boolean> =>
    deps.channel.isChannelConfigured(target.platform, target.agentName);

  return {
    getRunner(clientName: string): CronChannelRunner | undefined {
      const target = resolveCronChannelTarget(clientName);
      if (!target) return undefined;
      return {
        isRunning: true,
        sendProactiveMessage: async (chatId, text, meta) => {
          // Daemon parity: an unbound/unconfigured channel is an offline
          // runner — skip the send (never appending an outbound record)
          // instead of failing the cron delivery fan-out.
          if (!(await isConfigured(target))) {
            logger.info(
              {
                platform: target.platform,
                agentName: target.agentName,
                reason: 'channel_not_configured',
              },
              'Cron channel delivery skipped: channel not configured',
            );
            return;
          }
          await deps.channel.sendChannelText({
            ctx: {
              platform: target.platform,
              chatType: 'p2p',
              chatId,
              senderId: 'cron-executor',
              clientName,
            },
            text,
            ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
          });
        },
      };
    },
    // TODO(cron-im-auto-delivery): `listBindingsByAgent` is intentionally
    // omitted so IM auto-delivery stays OFF. Its presence is what flips
    // `supportsImAutoDelivery` to true, which (a) appends
    // IM_AUTO_DELIVERY_PROMPT_NOTE to the cron prompt and (b) fans the result
    // out via `deliverToAllBoundChannels` after the turn. The desktop product
    // has no IM/Feishu binding UI yet, so bindings are always empty — the note
    // was misleading noise on manually-triggered crons with no real delivery.
    // Re-add when desktop IM binding is wired and useful:
    //   async listBindingsByAgent(agentName) {
    //     const bindings = await <port>.listBindingsByAgent(agentName);
    //     return bindings.map((b) => ({ clientName: b.clientName, chatId: b.chatId }));
    //   }
  };
}

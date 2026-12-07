import type { SessionContext } from '../../contracts/session.js';
import { arrivedThroughChannel } from '../assembly-context.js';
import type { AgentHostRunInput } from '../contracts.js';

/**
 * Computer Use grants a coordinator hands on to the tasks it dispatches
 * (`assignment_create` / `assignment_send` with `computer_use`), and sub-Agent inheritance.
 *
 * A grant is the user deciding, in a message, that one task may operate this computer's desktop.
 * It is not the conversation default (`resolveComputerUseDefault`), which only an ordinary local
 * conversation uses and which no task, Cron, background delivery, sub-Agent or IM Turn inherits.
 *
 * Two grant paths exist, decided here at the Turn level and checked again by the runtime:
 *
 * - **Desktop**: the message was typed in a local MCode client (`source: 'api'`, not Remote
 *   Control, no producer `origin`, not through a channel, and `computerUse.enable` not explicitly
 *   `false`). Host preconditions verify the official Plugin and global toggle are enabled.
 * - **IM channel** ({@link ComputerUseChannelGrantPolicy}): a direct message on a listed platform
 *   that says `@computer-use` in plain text. IM clients cannot send `plugin://` links, so the
 *   mention only expresses intent; the authorization is that the runtime verifies the sender as
 *   the Bot's registered creator (`verifyChannelSender` in the assignment service), using the
 *   address from the Turn's trusted `channelContext`, never anything the message text claims.
 *
 * Producers with nobody deciding in the moment never grant on either path: Cron and scheduled
 * runs, webhooks and Hooks, background results, task reports and peer messages
 * (`communication`), continuations, and sub-Agents (`task` Sessions).
 */
export type ComputerUseGrantSource = 'desktop' | 'channel';

interface ComputerUseChannelGrantPolicy {
  /** Current value: `true`. `false` turns the IM grant path off without touching anything else. */
  readonly enabled: boolean;
  /**
   * Current value: Feishu and WeChat — the platforms whose Bunny Bot has a registration-creator
   * proof the runtime can verify. Telegram has none, so it is not listed.
   */
  readonly platforms: readonly string[];
  /** Current value: direct messages only. Group chats share the Bot with other senders. */
  readonly chatTypes: readonly string[];
}

export interface ComputerUseGrantPolicy {
  readonly channel: ComputerUseChannelGrantPolicy;
  /**
   * Whether a sub-Agent Session (a `task` child) uses the Computer Use selection its parent
   * Session already holds from an explicit selection or grant.
   *
   * Current value: `false` — pending the user's decision. With `false` a sub-Agent never has
   * Computer Use unless its own Session holds a selection.
   */
  readonly subAgentsInheritParentSelection: boolean;
}

/** The policy in force. Each switch documents its current value and what changing it means. */
export const COMPUTER_USE_GRANT_POLICY: ComputerUseGrantPolicy = Object.freeze({
  channel: Object.freeze({
    enabled: true,
    platforms: Object.freeze(['feishu', 'wechat']),
    chatTypes: Object.freeze(['p2p']),
  }),
  subAgentsInheritParentSelection: false,
});

type GrantSession = Pick<SessionContext, 'sessionKind' | 'archived' | 'originCronId'>;
type GrantRequest = AgentHostRunInput['request'];

/**
 * The grant path this Turn's own user message opens, under `policy`, or undefined.
 *
 * On the local desktop path any direct person-authored message qualifies once host preconditions
 * (trusted Plugin enabled, global switch on) hold; `intentMentioned` says whether an IM message
 * names the trusted Plugin (`detectReferencedOfficialHostCapabilityPlugins`).
 */
export function computerUseGrantSource(
  input: {
    readonly session: GrantSession;
    readonly request: GrantRequest;
    readonly intentMentioned: boolean;
  },
  policy: ComputerUseGrantPolicy = COMPUTER_USE_GRANT_POLICY,
): ComputerUseGrantSource | undefined {
  const { session, request } = input;
  if (!isPersonAuthoredTurn(session, request)) return undefined;
  if (isChannelTurn(request)) {
    return input.intentMentioned && isChannelGrantMessage(request, policy.channel)
      ? 'channel'
      : undefined;
  }
  return isDesktopGrantMessage(request) ? 'desktop' : undefined;
}

/**
 * Re-evaluates an active coordinator Turn's grant when a steered message joins the Turn.
 * Never escalates an ungranted Turn; revokes an existing grant if the steered message comes from
 * Remote Control, an unverified channel, or a non-person producer.
 */
export function reconcileSteeredComputerUseGrant(input: {
  readonly currentSource: ComputerUseGrantSource | undefined;
  readonly session: GrantSession;
  readonly steering: {
    readonly message: GrantRequest['input'];
    readonly genuineUserQueryText: string;
    readonly provenance: GrantRequest['provenance'];
  };
  readonly intentMentioned: boolean;
  readonly policy?: ComputerUseGrantPolicy;
}): {
  readonly computerUseGrantSource?: ComputerUseGrantSource;
  readonly computerUseGrantRoute: ComputerUseGrantRoute;
} {
  const policy = input.policy ?? COMPUTER_USE_GRANT_POLICY;
  const steeredRequest: GrantRequest = {
    input: input.steering.message,
    genuineUserQueryText: input.steering.genuineUserQueryText,
    provenance:
      input.steering.provenance.source === 'composer-steer'
        ? { ...input.steering.provenance, source: 'api' }
        : input.steering.provenance,
  };
  const route = computerUseGrantRoute(steeredRequest, policy);
  if (!input.currentSource) return { computerUseGrantRoute: route };
  const steeredSource = computerUseGrantSource(
    {
      session: input.session,
      request: steeredRequest,
      intentMentioned: input.intentMentioned,
    },
    policy,
  );
  return {
    ...(steeredSource ? { computerUseGrantSource: steeredSource } : {}),
    computerUseGrantRoute: route,
  };
}

/**
 * Where the person behind this Turn could grant Computer Use at all, under `policy`. The
 * coordinator's refusal names only that way (`local-assignment-tools.ts`):
 * - `desktop`: a direct message sent from the local MCode desktop app with Computer Use enabled;
 * - `channel`: an IM chat the channel policy covers, by writing `@computer-use`;
 * - `channel_unsupported`: an IM chat the policy leaves out (another platform, a group, or
 *   channel grants switched off), so only the desktop app can grant;
 * - `remote_control`: a Remote Control client (excluded by `remoteControl: true`), so only the
 *   local desktop app can grant.
 */
export type ComputerUseGrantRoute =
  | 'desktop'
  | 'channel'
  | 'channel_unsupported'
  | 'remote_control';

export function computerUseGrantRoute(
  request: GrantRequest,
  policy: ComputerUseGrantPolicy = COMPUTER_USE_GRANT_POLICY,
): ComputerUseGrantRoute {
  if (isChannelTurn(request)) {
    const channel = request.input.channelContext;
    return channel && isChannelGrantSurface(channel, policy.channel)
      ? 'channel'
      : 'channel_unsupported';
  }
  return request.provenance.sourceContext?.remoteControl === true ? 'remote_control' : 'desktop';
}

/** The chat itself is one the channel policy grants in: switched on, listed platform and type. */
function isChannelGrantSurface(
  channel: { readonly platform: string; readonly chatType?: string },
  policy: ComputerUseChannelGrantPolicy,
): boolean {
  if (!policy.enabled || !policy.platforms.includes(channel.platform)) return false;
  return Boolean(channel.chatType && policy.chatTypes.includes(channel.chatType));
}

/** A Turn whose input, or any message batched into it, arrived through an IM channel. */
export function isChannelTurn(request: GrantRequest): boolean {
  return arrivedThroughChannel(request) || request.provenance.source.startsWith('channel:');
}

/**
 * The parent Session whose selection a sub-Agent uses under `policy`, or undefined when it uses
 * none (the current policy).
 */
export function computerUseInheritanceParent(
  session: Pick<SessionContext, 'sessionKind' | 'parentSessionId'>,
  policy: ComputerUseGrantPolicy = COMPUTER_USE_GRANT_POLICY,
): string | undefined {
  if (!policy.subAgentsInheritParentSelection || session.sessionKind !== 'task') return undefined;
  return session.parentSessionId?.trim() || undefined;
}

/**
 * A message a person wrote for this Turn: not a continuation (no new message), not a Cron or
 * sub-Agent Session, and no message in the Turn written by another producer (`origin`).
 */
function isPersonAuthoredTurn(session: GrantSession, request: GrantRequest): boolean {
  if (request.executionMode === 'continuation') return false;
  if (session.archived || session.originCronId) return false;
  if (session.sessionKind !== 'conversation' && session.sessionKind !== 'channel') return false;
  return !request.input.origin && !request.input.queuedMessages?.some((message) => message.origin);
}

/** Desktop path: typed in a local MCode client (excludes Remote Control and explicit opt-out). */
function isDesktopGrantMessage(request: GrantRequest): boolean {
  return (
    request.provenance.source === 'api' &&
    request.provenance.sourceContext?.remoteControl !== true &&
    request.input.computerUse?.enable !== false
  );
}

/**
 * IM path, Turn-level half: a direct message on a listed platform, every batched message from
 * the same chat and sender. Sender verification is the runtime's half.
 */
function isChannelGrantMessage(
  request: GrantRequest,
  policy: ComputerUseChannelGrantPolicy,
): boolean {
  const channel = request.input.channelContext;
  if (!channel?.chatId || !channel.senderId) return false;
  if (!isChannelGrantSurface(channel, policy)) return false;
  return (request.input.queuedMessages ?? []).every(
    (message) =>
      message.channelContext?.platform === channel.platform &&
      message.channelContext.chatId === channel.chatId &&
      message.channelContext.senderId === channel.senderId,
  );
}

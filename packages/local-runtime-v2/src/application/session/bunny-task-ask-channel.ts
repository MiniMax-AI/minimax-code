import { isBunnyAgentName } from '@mavis/shared/agent-avatar';

import {
  isAssignedByBunny,
  type AssignmentOriginChannel,
  type MessageSourceRecord,
} from '../../service/session-system/index.js';
import {
  incompleteReplyAddress,
  missingReplyAddressFields,
  readReplyAddress,
  resolveTurnReplyChannel,
} from '../../service/channel-system/index.js';
import { continuedFromTurnIdOf } from './effective-turn-source.js';

/** The fields of a task this lookup reads. */
interface AskingTask {
  readonly assignerAgentName: string;
  readonly originChannel?: AssignmentOriginChannel;
  readonly completion?: unknown;
}

/** The fields of a Session this lookup reads. */
interface AskingSession {
  readonly agentName: string;
  readonly archived?: boolean;
  readonly parentSessionId?: string | null;
}

export interface BunnyTaskAskChannelPorts {
  readonly tasks: { get(sessionId: string): Promise<AskingTask | undefined> };
  /** Needed only to answer for Bunny's own main conversation. */
  readonly sessions?: { get(sessionId: string): Promise<AskingSession | undefined> };
  readonly root?: {
    getRootSessionByAgent(agentName: string): Promise<{ readonly sessionId: string }>;
  };
  readonly messages?: {
    resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
  };
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

/** A complete chat address an ask can be sent to. */
export type BunnyTaskAskChannel = NonNullable<ReturnType<typeof readReplyAddress>>;

/**
 * The IM chat an ask raised by Bunny's own work goes to.
 *
 * Two owners can ask:
 *
 *   - A task Turn. A task Turn is a desktop Turn, so its ask_user carries no chat of
 *     its own; without this the question shows only in the desktop Bunny conversation
 *     while the user talks to Bunny in the chat. Answered from the chat the task was
 *     dispatched from. Desktop-dispatched tasks, other assigners and closed tasks
 *     answer undefined.
 *   - Bunny's main conversation in a SYSTEM-WOKEN Turn (a task report, a verdict
 *     wake, a schedule run, a finished background task). Such a Turn has no inbound
 *     message and therefore no chat of its own either, but it does carry the address
 *     it must answer in on its persisted source — the same address its final reply
 *     goes to. Without this a synchronous ask_user in such a Turn suspends the Turn
 *     with the question visible only on the desktop, and the user waiting in the chat
 *     never sees it. Needs the ask's `runId` (its Turn id) to find that source.
 *
 * Whether a stored address can be sent to, and which of its fields go out, is the
 * channel system's one reply-address rule, the same one report-back and wake replies
 * are checked by; an incomplete address stays on the desktop.
 */
const MAX_ANCESTOR_DEPTH = 8;

async function findOwningBunnyTask(
  ports: BunnyTaskAskChannelPorts,
  sessionId: string,
): Promise<{ taskSessionId: string; task: AskingTask } | undefined> {
  const seen = new Set<string>();
  let currentId: string | undefined = sessionId;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && currentId && !seen.has(currentId); depth++) {
    seen.add(currentId);
    const task = await ports.tasks.get(currentId);
    if (isAssignedByBunny(task) && !task.completion) {
      return { taskSessionId: currentId, task };
    }
    if (!ports.sessions) break;
    const session = await ports.sessions.get(currentId);
    currentId = session?.parentSessionId ?? undefined;
  }
  return undefined;
}

export function createBunnyTaskAskChannel(ports: BunnyTaskAskChannelPorts) {
  return async (sessionId: string, runId?: string): Promise<BunnyTaskAskChannel | undefined> => {
    const owning = await findOwningBunnyTask(ports, sessionId);
    if (owning) {
      return completeAddress(
        ports,
        owning.taskSessionId,
        owning.task.originChannel,
        'origin_channel_incomplete',
      );
    }
    if (!runId) return undefined;
    return mainSessionAddress(ports, sessionId, runId);
  };
}

/**
 * The chat Bunny's main conversation answers in for one of its own Turns, or
 * undefined when this is not Bunny's current root Session or that Turn names no chat.
 */
async function mainSessionAddress(
  ports: BunnyTaskAskChannelPorts,
  sessionId: string,
  runId: string,
): Promise<BunnyTaskAskChannel | undefined> {
  const { sessions, root, messages } = ports;
  if (!sessions || !root || !messages) return undefined;
  const session = await sessions.get(sessionId);
  if (!session || session.archived || !isBunnyAgentName(session.agentName)) return undefined;
  const current = await root.getRootSessionByAgent(session.agentName);
  if (current.sessionId !== sessionId) return undefined;
  const resolved = await resolveAskChannel(messages, sessionId, runId);
  if (!resolved.channel) {
    // The route parsers drop an address they cannot send to, so an ask that named
    // one has to be told apart from an ask that named none — and said out loud.
    const missing = incompleteReplyAddress(resolved.source);
    if (missing) {
      ports.logger?.warn(
        { sessionId, missing, reason: 'turn_reply_channel_incomplete' },
        'Bunny ask stays on the desktop: its chat address is incomplete',
      );
    }
    return undefined;
  }
  return completeAddress(ports, sessionId, resolved.channel, 'turn_reply_channel_incomplete');
}

/**
 * The chat the asking Turn answers in, and the source it was read from.
 *
 * A retry has a fresh Turn id and no new user message, so when the asking Turn is a
 * continuation and names no chat of its own, the Turn it continued is the one that
 * can name it.
 */
async function resolveAskChannel(
  messages: NonNullable<BunnyTaskAskChannelPorts['messages']>,
  sessionId: string,
  runId: string,
): Promise<{ channel: BunnyTaskAskChannel | undefined; source: MessageSourceRecord | undefined }> {
  const source = await messages.resolveTurnSource(sessionId, runId);
  const channel = resolveTurnReplyChannel(source);
  if (channel) return { channel: readReplyAddress(channel), source };
  const continuedFromTurnId = continuedFromTurnIdOf(source);
  if (!continuedFromTurnId) return { channel: undefined, source };
  const continued = await messages.resolveTurnSource(sessionId, continuedFromTurnId);
  const continuedChannel = resolveTurnReplyChannel(continued);
  return {
    channel: continuedChannel ? readReplyAddress(continuedChannel) : undefined,
    source: continued,
  };
}

/** An address is used only when it is complete; an incomplete one stays on the desktop. */
function completeAddress(
  ports: BunnyTaskAskChannelPorts,
  sessionId: string,
  channel: unknown,
  reason: string,
): BunnyTaskAskChannel | undefined {
  if (!channel) return undefined;
  const missing = missingReplyAddressFields(channel);
  if (missing) {
    ports.logger?.warn(
      {
        sessionId,
        platform: (channel as { platform?: string }).platform,
        missing,
        reason,
      },
      'Bunny ask stays on the desktop: its chat address is incomplete',
    );
    return undefined;
  }
  return readReplyAddress(channel);
}

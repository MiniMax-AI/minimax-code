import { isBunnyAgentName } from '@mavis/shared/agent-avatar';

import {
  isAssignedByBunny,
  type AssignmentOriginChannel,
  type MessageSourceRecord,
} from '../../service/session-system/index.js';
import {
  missingReplyAddressFields,
  readReplyAddress,
  resolveTurnReplyChannel,
} from '../../service/channel-system/index.js';

/** The IM conversation a permission card may be rendered to. */
type BunnyPermissionAskOrigin = NonNullable<ReturnType<typeof readReplyAddress>>;

/** What the bridge needs to route one Bunny ask. */
export interface BunnyPermissionAskRoute {
  readonly origin: BunnyPermissionAskOrigin;
  /**
   * The Session whose IM Binding carries the card. A task's own Session is not the
   * bound one — Bunny's main conversation is — so the binding check needs it.
   */
  readonly routeOwnerSessionId?: string;
  /** Shown on the card so several tasks in one chat stay tellable apart. */
  readonly taskTitle?: string;
}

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
  readonly title?: string | null;
  readonly parentSessionId?: string | null;
}

export interface BunnyPermissionAskOriginPorts {
  readonly tasks: { get(sessionId: string): Promise<AskingTask | undefined> };
  readonly sessions: { get(sessionId: string): Promise<AskingSession | undefined> };
  readonly root: {
    getRootSessionByAgent(agentName: string): Promise<{ readonly sessionId: string }>;
  };
  readonly messages: {
    resolveTurnSource(sessionId: string, turnId: string): Promise<MessageSourceRecord | undefined>;
  };
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

/**
 * The trusted IM chat a Bunny permission ask may be answered in, for an ask that
 * carries no inbound origin of its own.
 *
 * Two owners reach this:
 *
 *   - A task Bunny dispatched from an IM chat. Its Turn is a desktop Turn, so the ask
 *     has no origin and the bridge would drop it as `no_origin`, leaving the task
 *     waiting for an approval the user never sees. The chat is the one the task was
 *     dispatched from, and the card names the task.
 *   - Bunny's main conversation in a system-woken Turn (a task report, a verdict wake,
 *     a schedule run, a finished background task). That Turn has no inbound message
 *     either, but its persisted source names the chat its final reply goes to.
 *
 * Both stay inside Bunny's existing boundary: the address is only ever the chat the
 * work came from, and the outbound gate still verifies the creator of a coordinator
 * chat before anything is rendered. An address that is missing a field is refused
 * rather than guessed. Nothing here approves anything — the user still decides, and
 * the reply settles the asking Session's own request.
 */
const MAX_ANCESTOR_DEPTH = 8;

export function createBunnyPermissionAskOrigin(ports: BunnyPermissionAskOriginPorts) {
  return async (input: {
    readonly sessionId: string;
    readonly turnId?: string;
  }): Promise<BunnyPermissionAskRoute | undefined> => {
    const owning = await findOwningBunnyTask(ports, input.sessionId);
    if (owning) {
      return taskRoute(ports, owning.sessionId, owning.task);
    }
    if (!input.turnId) return undefined;
    return mainSessionRoute(ports, input.sessionId, input.turnId);
  };
}

/**
 * Resolves the open Bunny-assigned task that owns `sessionId`: either the task
 * Session itself or an ancestor task Session when a subagent under a Bunny task
 * asks for approval. Ordinary Mavis Sessions and their subagents never match.
 */
async function findOwningBunnyTask(
  ports: BunnyPermissionAskOriginPorts,
  sessionId: string,
): Promise<{ readonly sessionId: string; readonly task: AskingTask } | undefined> {
  const visited = new Set<string>();
  let currentId: string | undefined = sessionId;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && currentId; depth += 1) {
    if (visited.has(currentId)) return undefined;
    visited.add(currentId);
    const task = await ports.tasks.get(currentId);
    if (isAssignedByBunny(task) && !task.completion) {
      return { sessionId: currentId, task };
    }
    const session = await ports.sessions.get(currentId);
    currentId = session?.parentSessionId ?? undefined;
  }
  return undefined;
}

/** A task's card goes to the chat it was dispatched from, and names the task. */
async function taskRoute(
  ports: BunnyPermissionAskOriginPorts,
  sessionId: string,
  task: AskingTask,
): Promise<BunnyPermissionAskRoute | undefined> {
  const origin = originOf(ports, sessionId, task.originChannel, 'origin_channel_incomplete');
  if (!origin) return undefined;
  const session = await ports.sessions.get(sessionId);
  const routeOwnerSessionId = await bunnyRootSessionId(ports, task.assignerAgentName);
  return {
    origin,
    ...(routeOwnerSessionId ? { routeOwnerSessionId } : {}),
    taskTitle: session?.title?.trim() || sessionId,
  };
}

/**
 * The Session a Bot's IM Binding points at: Bunny's CURRENT root, resolved from the
 * assigner Agent the task itself names, never a hardcoded one. An unreadable root
 * leaves the binding check on the asking Session, which then fails closed.
 */
async function bunnyRootSessionId(
  ports: BunnyPermissionAskOriginPorts,
  agentName: string,
): Promise<string | undefined> {
  try {
    return (await ports.root.getRootSessionByAgent(agentName)).sessionId;
  } catch {
    return undefined;
  }
}

/** Bunny's own main conversation in a system-woken Turn. */
async function mainSessionRoute(
  ports: BunnyPermissionAskOriginPorts,
  sessionId: string,
  turnId: string,
): Promise<BunnyPermissionAskRoute | undefined> {
  const session = await ports.sessions.get(sessionId);
  if (!session || session.archived || !isBunnyAgentName(session.agentName)) return undefined;
  const current = await ports.root.getRootSessionByAgent(session.agentName);
  if (current.sessionId !== sessionId) return undefined;
  const channel = resolveTurnReplyChannel(
    await ports.messages.resolveTurnSource(sessionId, turnId),
  );
  const origin = originOf(ports, sessionId, channel, 'turn_reply_channel_incomplete');
  // The asking Session IS the bound one here, so no route owner is named.
  return origin ? { origin } : undefined;
}

/** A stored address becomes an origin only when every field a reply needs is there. */
function originOf(
  ports: BunnyPermissionAskOriginPorts,
  sessionId: string,
  channel:
    | {
        readonly platform?: string;
        readonly clientName?: string;
        readonly chatId?: string;
        readonly senderId?: string;
        readonly chatType?: string;
        readonly threadId?: string;
      }
    | undefined,
  reason: string,
): BunnyPermissionAskOrigin | undefined {
  if (!channel) return undefined;
  const missing = missingReplyAddressFields(channel);
  if (missing) {
    ports.logger?.warn(
      { sessionId, platform: channel.platform, missing, reason },
      'Bunny permission ask stays on the desktop: its chat address is incomplete',
    );
    return undefined;
  }
  return readReplyAddress(channel);
}

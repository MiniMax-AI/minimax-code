import type { LocalCommunicationMessageStore } from '../../../infra/legacy-db/contracts.js';
import type { LocalSessionRecord } from '../../../infra/conversation/session-record.js';
import type { MatrixToolLogger } from '@mavis/agent-tools/desktop';
import type { RuntimeConversation } from '@mavis/conversation-contract';
import { queuesPeerDelivery, type AgentCoordinationConfig } from '@mavis/shared/agent-coordination';
import {
  json,
  notFound,
  readFirstString,
  readJsonBody,
} from '../../../infra/transport/host-http.js';
import { observeSteerCompletion } from '../conversation/conversation-steer.js';
import { logger } from '../../../infra/logging/logger.js';
import { routeLocalCommunicationMessagesApi } from './communication-messages-api.js';

export async function routeLocalCommunicationApi(input: {
  request: Request;
  method: string;
  parts: string[];
  nowMs: () => number;
  getSessionById: (sessionId: string) => Promise<LocalSessionRecord | undefined>;
  listAllSessions: (agentName?: string) => Promise<LocalSessionRecord[]>;
  communicationMessageStore: LocalCommunicationMessageStore;
  conversation?: { ingress: Pick<RuntimeConversation['ingress'], 'steer' | 'submit'> };
  /** Coordination the target's Agent declares; absent, every target takes steer delivery. */
  coordinationOf?: (agentName: string) => AgentCoordinationConfig | undefined;
}): Promise<Response> {
  const tail = input.parts.slice(1).join('/');
  if (input.method === 'POST' && tail === 'send') {
    return routeLocalCommunicationSend(input, tail);
  }

  if (input.method === 'GET' && tail === 'messages') {
    return routeLocalCommunicationMessagesApi({
      url: new URL(input.request.url),
      store: input.communicationMessageStore,
    });
  }
  if (input.method === 'GET' && tail === 'peers') {
    return routeLocalCommunicationPeers(input, new URL(input.request.url));
  }
  return notFound(`/communication/${tail || input.method.toLowerCase()}`);
}

async function routeLocalCommunicationSend(
  input: Parameters<typeof routeLocalCommunicationApi>[0],
  tail: string,
): Promise<Response> {
  void tail;
  const body = await readJsonBody(input.request);
  const fromSession = readFirstString(body, ['fromSession', 'from_session']);
  const toSession = readFirstString(body, ['toSession', 'to_session']);
  const command = readFirstString(body, ['command']);
  const content = readFirstString(body, ['content']) ?? '';
  const messageId = input.nowMs();

  if (!fromSession) {
    return json({ error: 'fromSession is required', code: 'bad_request' }, { status: 400 });
  }
  if (!command) {
    return json({ error: 'command is required', code: 'bad_request' }, { status: 400 });
  }
  if (command !== 'prompt') {
    return unsupportedCommunicationCommand(input, {
      messageId,
      fromSession,
      toSession,
      command,
      content,
    });
  }
  if (!toSession) {
    return json(
      {
        messageId,
        status: 'failed',
        error: 'Command "prompt" requires a toSession parameter',
        code: 'bad_request',
      },
      { status: 400 },
    );
  }

  const sender = await input.getSessionById(fromSession);
  if (!sender) {
    await recordCommunicationMessage(input, {
      messageId: String(messageId),
      fromSession,
      toSession,
      command,
      content,
      status: 'failed',
      error: `fromSession not found: ${fromSession}`,
    });
    return json(
      {
        messageId,
        status: 'failed',
        error: `fromSession not found: ${fromSession}`,
        code: 'session_not_found',
      },
      { status: 404 },
    );
  }
  const target = await input.getSessionById(toSession);
  if (!target) {
    await recordCommunicationMessage(input, {
      messageId: String(messageId),
      fromSession,
      toSession,
      command,
      content,
      status: 'failed',
      error: `toSession not found: ${toSession}`,
    });
    return json(
      {
        messageId,
        status: 'failed',
        error: `toSession not found: ${toSession}`,
        code: 'session_not_found',
      },
      { status: 404 },
    );
  }
  if (target.runtime !== 'pi-agent') {
    await recordCommunicationMessage(input, {
      messageId: String(messageId),
      fromSession,
      toSession,
      command,
      content,
      status: 'failed',
      error: 'Communication to non-Pi sessions is disabled in clean local-runtime mode.',
    });
    return json(
      {
        messageId,
        status: 'failed',
        error: 'Communication to non-Pi sessions is disabled in clean local-runtime mode.',
        code: 'legacy_runtime_disabled',
      },
      { status: 409 },
    );
  }

  if (!input.conversation) {
    return json(
      {
        messageId,
        status: 'failed',
        error: 'Runtime Conversation is unavailable',
        code: 'conversation_unavailable',
      },
      { status: 503 },
    );
  }
  return sendThroughConversation(input, {
    messageId,
    fromSession,
    toSession,
    command,
    content,
    queueWhileBusy: queuesEveryPeerMessage(input, target),
  });
}

async function unsupportedCommunicationCommand(
  input: Parameters<typeof routeLocalCommunicationApi>[0],
  message: {
    messageId: number;
    fromSession: string;
    toSession: string | undefined;
    command: string;
    content: string;
  },
): Promise<Response> {
  const error = `Local runtime communication command "${message.command}" is not supported in clean mode.`;
  if (message.toSession) {
    await recordCommunicationMessage(input, {
      ...message,
      messageId: String(message.messageId),
      toSession: message.toSession,
      status: 'failed',
      error,
    });
  }
  return json(
    {
      messageId: message.messageId,
      status: 'failed',
      error,
      code: 'local_communication_command_unsupported',
    },
    { status: 400 },
  );
}

/**
 * This route has no host-injected logger in scope, so the completion observer
 * gets a facade-backed adapter. Without it an `activated` steer's rejection is
 * consumed and left untraced.
 */
function createSteerCompletionLogger(message: {
  messageId: number;
  fromSession: string;
}): MatrixToolLogger {
  const origin = {
    component: 'local-runtime.communication',
    fromSession: message.fromSession,
    messageId: String(message.messageId),
  };
  return {
    info: (ctx, text) =>
      logger.info({ ...origin, sessionId: ctx.sessionId, turnId: ctx.turnId }, text),
    warn: (ctx, text) =>
      logger.warn({ ...origin, sessionId: ctx.sessionId, turnId: ctx.turnId }, text),
  };
}

/**
 * The main conversation of an Agent that declares `peerDelivery: queue` never
 * takes a peer message into its running Turn: the message queues and starts a
 * Turn of its own (for Bunny, spec 4.3: judged `peer`).
 */
function queuesEveryPeerMessage(
  input: Pick<Parameters<typeof routeLocalCommunicationApi>[0], 'coordinationOf'>,
  target: LocalSessionRecord,
): boolean {
  return (
    target.sessionType === 'root' && queuesPeerDelivery(input.coordinationOf?.(target.agentName))
  );
}

async function sendThroughConversation(
  input: Parameters<typeof routeLocalCommunicationApi>[0],
  {
    queueWhileBusy,
    ...message
  }: {
    messageId: number;
    fromSession: string;
    toSession: string;
    command: string;
    content: string;
    queueWhileBusy: boolean;
  },
): Promise<Response> {
  try {
    const ingress = input.conversation!.ingress;
    const delivery = {
      sessionId: message.toSession,
      source: 'communication' as const,
      message: {
        content: message.content,
        attachments: [],
        origin: { fromSession: message.fromSession, command: message.command },
      },
    };
    if (queueWhileBusy) {
      await ingress.submit({ ...delivery, allowQueue: true });
    } else {
      const steered = await ingress.steer({
        ...delivery,
        producerId: `communication:${message.fromSession}`,
        idempotencyKey: String(message.messageId),
      });
      // Communication reports delivery on admission; the target Turn runs on.
      observeSteerCompletion(steered, {
        sessionId: message.toSession,
        producer: 'Local communication send',
        matrixLogger: createSteerCompletionLogger(message),
      });
    }
    await recordCommunicationMessage(input, {
      ...message,
      messageId: String(message.messageId),
      status: 'delivered',
    });
    return json({
      messageId: message.messageId,
      status: 'delivered',
      data: {
        fromSession: message.fromSession,
        toSession: message.toSession,
        command: message.command,
      },
    });
  } catch (error) {
    return communicationFailure(
      input,
      message,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function communicationFailure(
  input: Parameters<typeof routeLocalCommunicationApi>[0],
  message: {
    messageId: number;
    fromSession: string;
    toSession: string;
    command: string;
    content: string;
  },
  error: string,
): Promise<Response> {
  await recordCommunicationMessage(input, {
    ...message,
    messageId: String(message.messageId),
    status: 'failed',
    error,
  });
  return json(
    {
      messageId: message.messageId,
      status: 'failed',
      error,
      code: 'local_communication_send_failed',
    },
    { status: 400 },
  );
}

async function recordCommunicationMessage(
  input: Parameters<typeof routeLocalCommunicationApi>[0],
  record: {
    messageId: string;
    fromSession: string;
    toSession: string;
    command: string;
    content: string;
    status: 'delivered' | 'failed';
    error?: string;
  },
): Promise<void> {
  await input.communicationMessageStore.append({
    ...record,
    createdAtMs: input.nowMs(),
  });
}

async function routeLocalCommunicationPeers(
  input: Parameters<typeof routeLocalCommunicationApi>[0],
  url: URL,
): Promise<Response> {
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) {
    return json(
      { error: 'sessionId query parameter is required', code: 'bad_request' },
      { status: 400 },
    );
  }
  const session = await input.getSessionById(sessionId);
  if (!session) return json({ sessions: [], count: 0 });
  const agentFilter = url.searchParams.get('agent') ?? undefined;
  const sessions = (await input.listAllSessions(agentFilter)).filter(
    (item) => item.sessionId !== sessionId && !item.archived && item.visibility !== 'hidden',
  );
  return json({
    sessions: sessions.map((item) => ({
      sessionId: item.sessionId,
      agentName: item.agentName,
      agentRole: item.parentSessionId ? 'child' : 'root',
      title: item.title ?? undefined,
      status: item.status,
    })),
    count: sessions.length,
  });
}

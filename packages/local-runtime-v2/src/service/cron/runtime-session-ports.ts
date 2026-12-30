import { decodeCronModel } from '@mavis/shared/cron-model';
import {
  createCronSessionPurpose,
  formatCronRunTitle,
  isSelfReminderId,
} from '@mavis/shared/cron-purpose';

import type { SessionLifecycleService, SessionSystemOwner } from '../session-system/index.js';
import type { TurnService } from '../turn-system/index.js';
import { createHostCronSessionCreation } from './adapters/session-creation.adapter.js';
import {
  CRON_DELIVERY_HANDED_OFF,
  NO_MAIN_CONVERSATION_AGENTS,
  type CronDeliveryHandoff,
  type CronDeliveryRequest,
  type CronDeliveryResult,
  type CronMainConversationAgents,
  type CronReplyChannel,
  type CronSessionPorts,
} from './contracts.js';
import { deliverRuntimeCron } from './runtime-delivery.js';
import { CronDeliveryDeferredError } from './errors.js';

export interface RuntimeCronSessionPortsOptions {
  readonly agentSessionPorts: RuntimeCronAgentSessionPorts;
  readonly sessions: SessionSystemOwner;
  readonly turns: Pick<TurnService, 'steer' | 'dispatchQueue'>;
  readonly reportFailure: ((sessionId: string, message: string) => void) | undefined;
  readonly lifecycle: Pick<SessionLifecycleService, 'renameSession'>;
  readonly deletion: {
    deleteTaskOwnedSessionById(sessionId: string): Promise<void>;
  };
  readonly resolveDefaultWorkspaceDir: () => string;
  /** Agents whose schedules wake their current main conversation; defaults to none. */
  readonly mainConversationAgents?: CronMainConversationAgents;
  /**
   * Rewrites the text a schedule delivers to one of those main conversations, e.g. to name the
   * task space its stored prompt points at; absent delivers the stored text unchanged.
   */
  readonly mainConversationText?: (text: string) => string;
  /**
   * The IM chat a main-conversation Agent created this schedule from. Its runs carry the
   * address so their final reply is also sent there; absent keeps every run on the desktop.
   */
  readonly scheduleOrigin?: (cronId: string) => CronReplyChannel | undefined;
  /**
   * Read at each delivery: the owner that takes runs into the Sessions it accepts and delivers
   * them itself later. Absent or unbound, every run is delivered here.
   */
  readonly deliveryHandoff?: () => CronDeliveryHandoff | undefined;
}

interface RuntimeCronAgentSessionPorts {
  readonly directory: {
    get(agentName: string): Promise<{ readonly defaultWorkspaceDir?: string } | undefined>;
  };
  readonly resolveWriteTarget: (requestRef: string) => Promise<string>;
}

/** Binds Cron's session ports to the V2 Agent, Session, and Turn capabilities. */
export function createRuntimeCronSessionPorts(
  options: RuntimeCronSessionPortsOptions,
): CronSessionPorts {
  const { agentSessionPorts, sessions, turns, reportFailure, lifecycle, deletion } = options;
  const mainConversationAgents = options.mainConversationAgents ?? NO_MAIN_CONVERSATION_AGENTS;
  const sessionCreation = createHostCronSessionCreation({
    getAgent: async (agentName) => {
      const defaults = await agentSessionPorts.directory.get(agentName);
      return defaults
        ? {
            agentName,
            ...(defaults.defaultWorkspaceDir
              ? { defaultWorkspaceDir: defaults.defaultWorkspaceDir }
              : {}),
          }
        : undefined;
    },
    getSession: async (sessionId) => {
      const session = await sessions.sessions.repository.get(sessionId);
      return session
        ? {
            sessionId,
            agentName: session.agentName,
            archived: session.archived,
            workspaceDir: session.workspaceDir,
          }
        : undefined;
    },
    resolveAgentWriteTarget: agentSessionPorts.resolveWriteTarget,
    createSession: async (request) => {
      const session = await sessions.sessions.records.createInternalSession({
        agentName: request.agentName,
        workspaceDir: request.workspaceDir,
        isDefaultWorkspace: request.isDefaultWorkspace,
        ...(request.model?.trim() ? sessionModelFields(request.model) : {}),
        sessionType: 'branch',
        sessionKind: 'cron',
        originCronId: request.cronId,
        purpose: createCronSessionPurpose(request.agentName, request.cronName),
        title: formatCronRunTitle(request.cronName, request.runCreatedAtMs),
      });
      return { sessionId: session.sessionId, agentName: session.agentName };
    },
    renameSession: async (sessionId, title, signal) => {
      signal?.throwIfAborted();
      const session = await sessions.sessions.repository.get(sessionId);
      signal?.throwIfAborted();
      if (!session || session.title?.trim()) return;
      await lifecycle.renameSession(sessionId, title, session.title ?? null, signal);
    },
    discardSession: async (sessionId) => {
      await deletion.deleteTaskOwnedSessionById(sessionId);
    },
    detachCronSessions: async (cronId, targetSessionId, signal) => {
      signal?.throwIfAborted();
      await sessions.sessions.repository.detachCronSessions(cronId, targetSessionId);
    },
    resolveDefaultWorkspaceDir: options.resolveDefaultWorkspaceDir,
  });
  return {
    sessionCreation: {
      ...sessionCreation,
      async create(request) {
        if (mainConversationAgents(request.agentName) && !isSelfReminderId(request.cronId))
          return {
            sessionId: (await sessions.sessions.root.getRootSessionByAgent(request.agentName))
              .sessionId,
          };
        // A fixed target keeps its own model: borrowing the user's conversation must not rewrite
        // what they selected in it. A conversation this run creates still takes the definition's
        // model, applied by the adapter when it creates the Session.
        return sessionCreation.create(request);
      },
      // Level-triggered: the Queue re-checks every gate on this wake.
      ownerReleased: (sessionId) => turns.dispatchQueue(sessionId),
    },
    delivery: {
      deliver: async (request) => {
        const handedOff = handOff(options.deliveryHandoff?.(), request);
        if (handedOff) return handedOff;
        const replyChannel = mainConversationAgents(request.agentName)
          ? readScheduleOrigin(options.scheduleOrigin, request.cronId)
          : undefined;
        return deliverRuntimeCron(
          turns,
          {
            ...request,
            ...(replyChannel ? { replyChannel } : {}),
            text:
              options.mainConversationText && mainConversationAgents(request.agentName)
                ? options.mainConversationText(request.text)
                : request.text,
            // A schedule into the busy main conversation waits for the running Turn.
            deferWhileBusy:
              mainConversationAgents(request.agentName) &&
              request.sessionId ===
                (await sessions.sessions.root.getRootSessionByAgent(request.agentName)).sessionId,
            beforeDelivery: async () => {
              await request.beforeDelivery?.();
              const snapshot = await sessions.queue.committed.snapshot(request.sessionId);
              if (snapshot.pause) throw new CronDeliveryDeferredError('CRON_DELIVERY_QUEUE_PAUSED');
            },
          },
          reportFailure,
        );
      },
    },
  };
}

/**
 * Hands the run to the owner of its Session when that owner takes it. A run already handed off
 * is being delivered by that owner now; a hand-off that throws is delivered here as before.
 */
function handOff(
  handoff: CronDeliveryHandoff | undefined,
  request: CronDeliveryRequest,
): CronDeliveryResult | undefined {
  if (!handoff || request.handedOff) return undefined;
  try {
    if (!handoff.accepts(request.sessionId)) return undefined;
    handoff.handOff({
      cronId: request.cronId,
      runId: request.runId,
      sessionId: request.sessionId,
      agentName: request.agentName,
      ...(request.scheduledForMs === undefined ? {} : { scheduledForMs: request.scheduledForMs }),
      selfReminder: isSelfReminderId(request.cronId),
    });
  } catch {
    return undefined;
  }
  return { delivered: false, handedOff: true, errorCode: CRON_DELIVERY_HANDED_OFF };
}

/** A lookup failure only keeps the run on the desktop. */
function readScheduleOrigin(
  lookup: RuntimeCronSessionPortsOptions['scheduleOrigin'],
  cronId: string,
): CronReplyChannel | undefined {
  try {
    return lookup?.(cronId);
  } catch {
    return undefined;
  }
}

/** New configurations replace all parameters; legacy keys keep the previous same-model policy. */
function sessionModelFields(model: string) {
  const { modelKey, selection } = decodeCronModel(model);
  return {
    effectiveModel: modelKey,
    effectiveModelVariant: selection?.variant ?? null,
    effectiveModelThinking: selection?.thinking ?? null,
    effectiveModelContextWindow: selection?.contextLimit ?? null,
    effectiveModelMaxOutputTokens: null,
  };
}

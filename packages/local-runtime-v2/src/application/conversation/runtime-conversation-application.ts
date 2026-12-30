import type { RuntimeConversation } from '@mavis/conversation-contract';

import type { SessionSystemOwner, UserInputInbox } from '../../service/session-system/index.js';
import type { TurnSystemOwner } from '../../service/turn-system/index.js';
import {
  createConversationApplication,
  type QueryCollapseKeyResolver,
  type ConversationApplication,
  DirectSendDeliveryService,
  QueueSteerWorkflow,
  TurnContinuationDeliveryService,
} from './index.js';
import type { LocalAttachmentRegistrationPort } from './attachment-registration.js';
import type { TaskChildResumePort } from './task-child-resume-port.js';
import type { UndeliveredSideMessages } from './undelivered-side-messages.js';
import type { ApplicationMetricsClient } from '../session/metrics.js';

export interface CreateRuntimeConversationApplicationOptions {
  readonly sessionSystem: SessionSystemOwner;
  readonly turnSystem: TurnSystemOwner;
  readonly runtimeConversation: RuntimeConversation;
  readonly prepareForSessionStart: (sessionId: string) => Promise<unknown>;
  readonly attachmentRegistration: LocalAttachmentRegistrationPort;
  readonly pauseActiveForAbort: (sessionId: string) => Promise<void>;
  /** Best effort: an accepted user submission retires any pending auto-resume plan. */
  readonly noteUserMessageAccepted: (sessionId: string) => Promise<void>;
  readonly metrics: ApplicationMetricsClient | undefined;
  readonly queryCollapseKeys: QueryCollapseKeyResolver;
  readonly undeliveredMessages?: UndeliveredSideMessages;
  /**
   * Binds a round the user opens in a finished task child Session to its owner.
   * Absent means no such round is ever opened.
   */
  readonly taskChildResume?: TaskChildResumePort;
  /** Read at each submission: where a coordinator takes the user's own input first (spec 5). */
  readonly userInputInbox?: () => UserInputInbox | undefined;
}

export function createRuntimeConversationApplication(
  options: CreateRuntimeConversationApplicationOptions,
): ConversationApplication {
  const taskChildResume = options.taskChildResume;
  const directSend = new DirectSendDeliveryService({
    turns: options.turnSystem.turns,
    queue: options.sessionSystem.queue.committed,
    stream: options.sessionSystem.stream,
    activation: options.sessionSystem.sessions.activation,
    workspaceGate: { prepareForSessionStart: options.prepareForSessionStart },
    ...(taskChildResume ? { taskChildResume } : {}),
  });
  const queueSteer = new QueueSteerWorkflow({
    queue: options.sessionSystem.queue.committed,
    turn: options.turnSystem.turns,
    control: options.turnSystem.queueSteer,
    stream: options.sessionSystem.stream,
    activation: options.sessionSystem.sessions.activation,
    workspaceGate: { prepareForSessionStart: options.prepareForSessionStart },
    ...(taskChildResume ? { taskChildResume } : {}),
  });
  const continuation = new TurnContinuationDeliveryService({
    turns: options.turnSystem.turns,
    ...(taskChildResume ? { taskChildResume } : {}),
    stream: options.sessionSystem.stream,
    queryCollapse: {
      resolve: (sessionId, turnId) =>
        options.queryCollapseKeys.queryKeyForContinuation(sessionId, turnId),
      start: (request) => options.sessionSystem.queryCollapse.state.start(request),
    },
  });
  return createConversationApplication({
    directSend,
    continuation,
    turn: options.turnSystem.turns,
    queue: options.sessionSystem.queue.committed,
    stream: options.sessionSystem.stream,
    sessionReader: options.sessionSystem.sessions.query,
    sideChats: options.sessionSystem.sideChats,
    attachmentRegistration: options.attachmentRegistration,
    threadGoal: { pauseActiveForAbort: options.pauseActiveForAbort },
    noteUserMessageAccepted: options.noteUserMessageAccepted,
    ...(options.userInputInbox ? { userInputInbox: options.userInputInbox } : {}),
    steer: (input) => options.runtimeConversation.ingress.steer(input),
    queueSteer,
    ...(options.undeliveredMessages ? { undeliveredMessages: options.undeliveredMessages } : {}),
    ...(options.turnSystem.inspection ? { turnInspection: options.turnSystem.inspection } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
  });
}

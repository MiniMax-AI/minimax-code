import type { LocalMavisSessionAdapter } from '@mavis/agent-tools/desktop';
import type { ConversationTurnResult, RuntimeConversation } from '@mavis/conversation-contract';
import type { AgentCoordinationConfig } from '@mavis/shared/agent-coordination';

import type { SubSessionRoundAttribution } from '../../../infra/conversation/sub-session-round-attribution.js';

/**
 * The narrow slice of the host the SessionSend flow needs. It is declared here
 * rather than in the adapter module so the flow, its reclaim half and its
 * error mapping can all depend on one type without importing the assembly.
 */
export interface SessionSendDeps {
  conversation: {
    readonly query: Pick<RuntimeConversation['query'], 'getSession'>;
    readonly ingress: Pick<RuntimeConversation['ingress'], 'steer' | 'submit' | 'abort'>;
  };
  /**
   * Coordination the target's Agent declares, from the built-in coordinator
   * roster. Absent or unbound: no Agent declares any, so every target is
   * steered.
   */
  coordinationOf?: (agentName: string) => AgentCoordinationConfig | undefined;
  /**
   * Late-bound Goal owner told which caller Turn started a new round in one of
   * the caller's descendant Sessions. Absent or unbound: nothing is reported
   * and the send keeps the runtime-chosen Turn id.
   */
  subSessionRoundAttribution?: () => SubSessionRoundAttribution | undefined;
  /**
   * Whether another live runtime on the same data directory owns the target's
   * running Turn, which this runtime can neither steer nor stop. Absent or
   * unbound: every busy target reads as busy here.
   */
  turnOwnedByOtherRuntime?: (sessionId: string) => Promise<boolean>;
  /**
   * Read at each send: the owner of a main conversation that queues peer messages
   * (`peerDelivery: queue`) takes such a message and admits it itself, answering what the queue
   * submit answers. Absent or unbound, the message is submitted here.
   */
  queuedPeerDelivery?: () => QueuedPeerDelivery | undefined;
}

/** The queue submit of a peer message to a main conversation that queues them. */
export type QueuedPeerSubmission = Parameters<RuntimeConversation['ingress']['submit']>[0];
export type QueuedPeerAdmission = Awaited<ReturnType<RuntimeConversation['ingress']['submit']>>;

/** See {@link SessionSendDeps.queuedPeerDelivery}. */
export interface QueuedPeerDelivery {
  deliver(
    submission: QueuedPeerSubmission & { readonly callerSessionId: string },
  ): Promise<QueuedPeerAdmission>;
}

export type SessionSendConversation = SessionSendDeps['conversation'];
export type SessionSendRequest = Parameters<LocalMavisSessionAdapter['sendSession']>[0] & {
  readonly assignmentOrigin?: unknown;
  readonly externalDispatchId?: string;
  /** Called once the message was admitted; a later failure no longer means "not delivered". */
  readonly onAdmitted?: () => void;
};
/** A local send always owns or joins a Turn it can name. */
export type SessionSendResponse = Awaited<ReturnType<LocalMavisSessionAdapter['sendSession']>> & {
  turnId: string;
};

/**
 * `steer` is every local send; `queue` is the exception for a target that must
 * not take a peer message into its running Turn (a main conversation whose
 * Agent declares `peerDelivery: queue`) or a sender that asked for the next
 * Turn (`forceQueue`).
 */
export type SessionSendRoute = 'steer' | 'queue';

/**
 * One admission. `activated` started a Turn of its own and carries its
 * completion; `steered` / `duplicate` merged into a Turn another producer owns;
 * `queued` waits in the target's Queue as `queue.itemId`. A queue-route send
 * (see `SessionSendRoute`) answers `activated` or `queued` only.
 */

export interface SessionSendAdmission {
  readonly turnId: string;
  readonly mode: 'activated' | 'steered' | 'duplicate' | 'queued';
  readonly completion?: Promise<ConversationTurnResult>;
  readonly queue?: {
    readonly itemId: string;
    readonly position: number;
    readonly ahead: number;
  };
}

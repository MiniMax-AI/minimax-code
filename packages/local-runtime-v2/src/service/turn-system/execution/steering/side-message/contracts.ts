import type {
  AgentHostInputAttachment,
  AgentHostTurnProvenance,
  AgentHostUserInput,
} from '@mavis/harness';
import type { UserMessageId } from '../../../../session-system/index.js';

/**
 * Turn-switch race outcomes after which a user side message falls back to the
 * Session Queue instead of being rejected. `continuation-unavailable` is never
 * produced by the baseline steer path; only a verification fault substitutes it.
 */
export type SideMessageRaceReason =
  | 'active-turn'
  | 'delivery-closed'
  | 'compaction-active'
  | 'ingress-conflict'
  | 'priority-blocked'
  | 'computer-use-requires-new-turn'
  | 'active-model-override-unsupported'
  | 'continuation-unavailable';

/** Verification-only outcome substituted at an already selected steer target. */
export type SteerDeliveryFaultKind =
  | 'turn-ended'
  | 'closing'
  | 'continuation-unavailable'
  | 'ingress-conflict'
  | 'undeliverable';

/**
 * Verification-only port: consumes the first fault rule matching a side
 * message whose active delivery target was just selected. Production configs
 * leave it inert, so it answers undefined.
 */
export interface SteerDeliveryFaultPort {
  consume(input: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<SteerDeliveryFaultKind | undefined>;
}

/** Everything known about a side message the runtime received but could neither steer nor queue. */
export interface UndeliveredSideMessage {
  readonly sessionId: string;
  readonly userMessageId: UserMessageId;
  readonly content: string;
  readonly attachments: readonly AgentHostInputAttachment[];
  readonly displayContent?: string;
  readonly displayAttachments?: readonly Readonly<Record<string, unknown>>[];
  /** The user's model choice for the message, so a retry re-sends it faithfully. */
  readonly model?: AgentHostUserInput['model'];
  /** The Computer Use choice, so a retry still needs a Computer Use Turn. */
  readonly computerUse?: AgentHostUserInput['computerUse'];
  readonly provenance: AgentHostTurnProvenance;
  /** Unix ms at which the runtime received the message. */
  readonly createdAtMs: number;
  readonly race: SideMessageRaceReason;
  readonly failure: unknown;
}

/** The durable display record of an undelivered side message, bound to the Goal it paused. */
export interface UndeliveredSideMessageRecord {
  readonly messageId: string;
  /** Absent once an objective replacement detached the row from its Goal. */
  readonly goalId?: string;
}

/**
 * Records an undelivered side message (spec 4.1-4.4). The Application owns it:
 * it keeps a display-only row and pauses an `active` Goal; with no active Goal
 * it records nothing and the caller keeps its existing failure reply.
 */
export interface UndeliveredSideMessageRecorder {
  record(message: UndeliveredSideMessage): Promise<UndeliveredSideMessageRecord | undefined>;
  /** The still-undelivered record of this exact message, for a repeated request. */
  find(sessionId: string, messageId: string): Promise<UndeliveredSideMessageRecord | undefined>;
}

/** Per-call options of {@link TurnService.deliverSideMessage}. */
export interface SideMessageDeliveryCallOptions {
  /** False for a retry of an already recorded message: a failure keeps that row instead. */
  readonly recordUndelivered?: boolean;
}

/** Observable record of one side message that hit a race and took the Queue fallback. */
export interface SideMessageFallbackEvent {
  readonly sessionId: string;
  readonly producerId: string;
  readonly race: SideMessageRaceReason | 'already-queued';
  readonly outcome: 'queued' | 'failed';
  readonly targetTurnId?: string;
  readonly queueItemId?: string;
  readonly queuedTurnId?: string;
  readonly injectedFault?: SteerDeliveryFaultKind;
  readonly failure?: string;
}

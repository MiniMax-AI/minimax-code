import type { ToolCallContentAccessor } from '@mavis/agent-core/event-bridge';
import type { RuntimeEvent } from '@mavis/agent-core/protocol';
import type { TurnAssemblyCtx } from '@mavis/agent-runtime';

import type { CommittedHistoryChange } from '../history/contracts.js';
import type {
  AgentHostCanonicalUserInput,
  AgentHostTurnProvenance,
  TurnWakeReason,
} from '../preparation/contracts.js';
import type { AgentHostTurnOutcome } from '../runner/contracts.js';
import type { TurnSafetyWithdrawal } from '../runner/gateway/safety-withdrawal.js';

export interface AgentEventContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly turnSequence: number;
  /** Queue-owned delivery identity retained only for provenance routing. */
  readonly queueItemIds?: readonly string[];
  /**
   * Secret-free model projection from the resolved Agent execution snapshot.
   * It is absent only when failure happens before AgentHost completes preflight.
   */
  readonly executionModel?: TurnAssemblyCtx['model'];
  /** Frozen physical Agent resource owner from successful preflight. */
  readonly resourceAgentName?: string;
  readonly clientRequestId?: string;
  readonly provenance?: AgentHostTurnProvenance;
  /** Why the Turn started, from its starting batch; see `resolveTurnWakeReasons`. */
  readonly wakeReasons?: readonly TurnWakeReason[];
}

/**
 * Process-local content of the running Turn, handed beside each committed frame to best-effort
 * observers only. Readers call it lazily; it never enters a snapshot, replay identity, persistence,
 * telemetry or wire frame. Tool content is gone once the Turn has ended.
 */
export interface AgentTurnObservedContent {
  release?(toolCallId: string): void;
  /** The admitted user input that started the Turn. */
  userInput(): AgentHostCanonicalUserInput;
  /** Raw arguments and model-facing result of one tool call of this Turn. */
  toolCall(toolCallId: string): ToolCallContentAccessor | undefined;
}

export type AgentRuntimeEventAttachment =
  | AgentTurnObservedContent
  | {
      readonly content?: AgentTurnObservedContent;
      readonly safetyWithdrawal?: TurnSafetyWithdrawal;
    };

export type AgentEventResult =
  | { readonly terminal: false }
  | {
      readonly terminal: true;
      readonly outcome: AgentHostTurnOutcome['status'];
    };

export interface AgentEventDelivery {
  observesTurnContent?(sessionId: string): Promise<boolean>;
  handleRuntimeEvent(
    context: AgentEventContext,
    event: RuntimeEvent,
    signal?: AbortSignal,
    attachment?: AgentRuntimeEventAttachment,
  ): Promise<AgentEventResult>;
  handleHistoryCommitted(context: AgentEventContext, change: CommittedHistoryChange): Promise<void>;
}

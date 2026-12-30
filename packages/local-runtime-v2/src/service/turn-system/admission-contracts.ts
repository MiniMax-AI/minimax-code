import type { AppDb } from '../../infra/db/client.js';
import type { UserMessageId } from '../session-system/index.js';
import type { AgentHostTurnProvenance } from '@mavis/harness';

export type TurnAdmissionRejectionReason =
  | 'invalid-session'
  | 'invalid-input'
  | 'active-turn'
  | 'compaction-active'
  | 'session-deleting'
  | 'session-mutating'
  | 'priority-blocked'
  | 'ingress-conflict'
  | `policy:${string}`;

/**
 * Queue ownership stays in SessionSystem/TurnSystem. AgentHost receives the
 * same immutable ingress facts without the claim identity.
 */
export interface QueueIngressIdentity {
  readonly claimId: string;
  readonly itemId: string;
  readonly userMessageId?: UserMessageId;
  readonly clientRequestId?: string;
  /** Receipt ids bound to the admitted Turn with `clientRequestId`; existing ids are kept. */
  readonly receiptAliases?: readonly string[];
  readonly provenance: AgentHostTurnProvenance;
}

/**
 * Durable identity of the persisted user-input wait a resume Turn continues.
 * The owning reply is only marked consumed after this admission succeeds, so
 * policies must be able to exclude exactly this request from their fences.
 */
export interface TurnAdmissionUserInputResume {
  readonly kind: 'questionnaire';
  readonly requestId: string;
  readonly owner?: {
    readonly kind: 'thread-goal';
    readonly goalId: string;
  };
}

/** Immutable facts exposed to optional product admission policy. */
export interface TurnAdmissionCandidate {
  readonly sessionId: string;
  readonly candidateCreatedAtMs: number;
  readonly genuineUserMessage?: boolean;
  readonly clientIntent?: string;
  readonly queueIngress?: QueueIngressIdentity;
  readonly userInputResume?: TurnAdmissionUserInputResume;
}

/** Product-owned policy evaluated inside the Turn admission transaction. */
export interface TurnAdmissionPolicy {
  applyInTransaction(
    db: AppDb,
    input: TurnAdmissionCandidate,
  ): TurnAdmissionRejectionReason | undefined;
}

export function composeTurnAdmissionPolicies(
  ...policies: readonly TurnAdmissionPolicy[]
): TurnAdmissionPolicy {
  return {
    applyInTransaction(db, input) {
      for (const policy of policies) {
        const rejection = policy.applyInTransaction(db, input);
        if (rejection) return rejection;
      }
      return undefined;
    },
  };
}

export interface TurnIngressReceipt {
  readonly sessionId: string;
  readonly turnId: string;
  readonly inputDigest: string;
  readonly acceptedSequence: number;
}

/** One client request id and the Turn it was durably admitted to or steered into. */
export interface TurnClientRequestBinding {
  readonly clientRequestId: string;
  readonly turnId: string;
}

export interface FindTurnClientRequestBindingsInput {
  readonly sessionId: string;
  readonly clientRequestIds: readonly string[];
  readonly clientRequestIdPrefix?: string;
  readonly completedOnly?: boolean;
}

export interface TurnSessionAdmissionCapability {
  rejectionInTransaction(
    db: AppDb,
    input: { readonly sessionId: string },
  ): 'invalid-session' | 'session-deleting' | 'session-mutating' | undefined;
}

export type TurnSubmissionPreparationResult =
  | {
      readonly status: 'rejected';
      readonly reason: TurnAdmissionRejectionReason;
      readonly queueDisposition?: 'defer' | 'cancel';
    }
  | {
      readonly status: 'ready';
      /** Runs after the display input is durable and before AgentHost entry. */
      beforeHost?(signal: AbortSignal): Promise<void>;
      commit(): Promise<void>;
      rollback(): Promise<void>;
      compensate(): Promise<void>;
    };

/** Optional product preparation wrapped around durable Turn admission. */
export interface TurnSubmissionPreparation {
  prepare(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly provenance: AgentHostTurnProvenance;
    readonly queueItemId?: string;
    readonly clientIntent?: string;
    /**
     * The display-owned query of this submission, present only when the user authored one.
     * Admission runs before the user message is committed, so participants that need the
     * current request cannot read it back from Session history.
     */
    readonly genuineUserQueryText?: string;
    readonly userInputResume?: TurnAdmissionUserInputResume;
  }): Promise<TurnSubmissionPreparationResult | undefined>;
}

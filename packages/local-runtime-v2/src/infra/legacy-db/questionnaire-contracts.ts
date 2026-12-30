import type {
  AskQuestionnaireReplyPayload,
  AskQuestionnaireRequest,
  AskQuestionnaireResponseMode,
  AskQuestionnaireStatus,
} from '@mavis/shared/questionnaire';
import type { LocalMessageChannelContext } from '../conversation/input-contracts.js';

/**
 * The IM chat a questionnaire answer belongs to: platform, client, chat and
 * thread. A subset of {@link LocalMessageChannelContext} on purpose — the
 * sender and the transport credentials identify who asked, not where an
 * answer goes, so two asks in one chat are the same reply target whatever
 * they carry. A blank thread id and an absent one are the same target.
 */
export interface QuestionnaireReplyTarget {
  readonly platform: string;
  readonly clientName: string;
  readonly chatId: string;
  readonly threadId?: string;
}

/**
 * Why a v2 questionnaire's `dismissed_at` was written.
 *
 * `dismissedAt` alone cannot tell the three apart, and they mean different
 * things to a surface that may still answer the row:
 *
 *   - `new_message`: the user sent a new message instead of answering, which
 *     ended the sync wait. The ask is skipped, and the IM surfaces that were
 *     waiting on it stop accepting an answer for it there.
 *   - `dismiss`: a manual skip / close, including an async card whose
 *     countdown reached zero. The row stays answerable from IM.
 *   - `skip_only_reply`: a reply in which every step was skipped.
 *
 * Runtime-INTERNAL on purpose: only the IM adapters read it, so it is NOT part
 * of the public `questionnaire.state` product event and NOT part of
 * {@link AskQuestionnaireState} — it travels the questionnaire service's own
 * committed-state channel instead, in the same notification as the state it
 * explains. The row does not store it, so a plain row read cannot report one.
 */
export type QuestionnaireDismissReason = 'new_message' | 'dismiss' | 'skip_only_reply';

export interface QuestionnaireRequestRecord {
  requestId: string;
  sessionId: string;
  agentName?: string;
  msgId?: string;
  originChannelContext?: LocalMessageChannelContext;
  request: AskQuestionnaireRequest;
  /**
   * `response_mode` column, the authoritative v2 marker. Present only for
   * AskUser v2 questionnaires; absent rows keep every legacy rule
   * (replacement, dismiss, Plan conflicts, queue and Goal gates).
   */
  responseMode?: AskQuestionnaireResponseMode;
  status: AskQuestionnaireStatus;
  createdAt: number;
  answeredAt?: number;
  replyPayload?: AskQuestionnaireReplyPayload;
  injectedAt?: number;
  dismissedAt?: number;
}

export type BeginPendingWithPolicyResult =
  | {
      readonly status: 'created';
      readonly supersededRequestIds: readonly string[];
      /** Pending v2 rows the new request deliberately left in place (for logging). */
      readonly retainedV2RequestIds?: readonly string[];
      /** Pending Plan cards a new v2 request left in place (for logging). */
      readonly retainedOwnedRequestIds?: readonly string[];
    }
  | { readonly status: 'pending-conflict' };

export interface ReplacePendingWhenResult {
  inserted: boolean;
  supersededRequestIds: string[];
}

/**
 * An owner's condition for a questionnaire write, evaluated synchronously
 * inside the write transaction so the owner's state and the questionnaire row
 * change atomically.
 */
export type QuestionnaireWritePrecondition = () => boolean;

export interface QuestionnaireRequestStore {
  /**
   * `exclusive` conflicts with any session-gating pending row; `replaceable`
   * supersedes them; `coexist` (Plugin preparation cards) neither conflicts
   * nor supersedes. Plugin preparation rows never take part in the first two.
   */
  beginPendingWithPolicy(input: {
    record: QuestionnaireRequestRecord;
    policy: 'replaceable' | 'exclusive' | 'coexist';
    createdAtCutoff: number;
  }): Promise<BeginPendingWithPolicyResult>;
  upsert(record: QuestionnaireRequestRecord): Promise<void>;
  /**
   * Atomically check the owner's precondition, persist the new pending
   * request, and supersede older pending requests for the session. A failed
   * precondition must not mutate questionnaire state.
   */
  replacePendingWhen(
    record: QuestionnaireRequestRecord,
    precondition: QuestionnaireWritePrecondition,
  ): Promise<ReplacePendingWhenResult>;
  get(requestId: string): Promise<QuestionnaireRequestRecord | null>;
  delete(requestId: string): Promise<boolean>;
  getAll(): Promise<QuestionnaireRequestRecord[]>;
  findAllPending?(createdAtCutoff: number): Promise<QuestionnaireRequestRecord[]>;
  deleteBySession(sessionId: string): Promise<number>;
  markAnswered(
    requestId: string,
    answeredAt: number,
    replyPayload?: AskQuestionnaireReplyPayload,
  ): Promise<boolean>;
  settleReply(
    requestId: string,
    answeredAt: number,
    replyPayload: AskQuestionnaireReplyPayload,
    options: { readonly requirePending: boolean },
  ): Promise<boolean>;
  markInjected(requestId: string, injectedAt: number): Promise<boolean>;
  /** Sets `injected_at` only while it is still NULL; true for the single winning write. */
  markInjectedOnce(requestId: string, injectedAt: number): Promise<boolean>;
  markDismissed(requestId: string, dismissedAt: number): Promise<boolean>;
  /**
   * v2 skip/close: records `dismissed_at` on a pending v2 row. The status
   * stays `pending`, so the question can still be answered; only the first
   * skip writes (true for that single winning write).
   */
  markV2Skipped(requestId: string, dismissedAt: number): Promise<boolean>;
  expirePendingRequest(requestId: string, cutoff: number): Promise<boolean>;
  /**
   * Atomically settle an owned questionnaire only while it is the session's
   * canonical pending request and the owner's precondition still holds.
   */
  markAnsweredIfLatestPendingWhen(
    input: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly answeredAt: number;
      readonly replyPayload?: AskQuestionnaireReplyPayload;
    },
    precondition: QuestionnaireWritePrecondition,
  ): Promise<boolean>;
  markSuperseded(requestId: string): Promise<boolean>;
  supersedePendingBySession(sessionId: string, keepRequestId: string): Promise<string[]>;
  /** Expire stale unowned waits; owner-claimed waits follow their owner's lifecycle. */
  expirePendingOlderThan(cutoff: number): Promise<number>;
  findAllPendingForRecovery(): Promise<QuestionnaireRequestRecord[]>;
  findAnsweredPendingInject(): Promise<QuestionnaireRequestRecord[]>;
  findOwnedActionsPendingCompletion(): Promise<QuestionnaireRequestRecord[]>;
  /**
   * Latest pending request in the session, never a Plugin preparation card.
   * `legacyOnly` restricts it to rows without `response_mode`, i.e. the
   * questionnaires that still gate queued user messages; v2 rows stay
   * answerable without holding the session. `excludeSkipped` leaves out v2
   * rows the user skipped (`dismissed_at` set): still answerable, but no
   * longer waiting for the user.
   */
  findLatestPendingBySession(
    sessionId: string,
    createdAtCutoff?: number,
    options?: { readonly legacyOnly?: boolean; readonly excludeSkipped?: boolean },
  ): Promise<QuestionnaireRequestRecord | null>;
  /** Every pending v2 questionnaire (response_mode set) in the session, newest first. */
  findUnansweredV2BySession(
    sessionId: string,
    createdAtCutoff: number,
  ): Promise<QuestionnaireRequestRecord[]>;
  /**
   * The newest ordinary questionnaire of one IM reply target inside one session,
   * in ANY status, or null when that session has none for the target.
   *
   * Deliberately unfiltered by status: once the newest row for a target was
   * answered or expired elsewhere, an older pending row must not become "the
   * newest" again, or a cold-start replay would revive an old IM card. The
   * caller decides whether the returned row is still answerable; older rows stay
   * answerable from the desktop regardless.
   *
   * Ordering is the stored one (`created_at`, then insertion order), so two rows
   * created in the same millisecond resolve by which was written last — never by
   * request id. Plan cards, consent prompts and Plugin preparation cards are not
   * ordinary questionnaires and never take part. Scoped to one session on
   * purpose: an index-friendly point query, never a whole-table scan.
   */
  findLatestOrdinaryByOriginChannelTarget(
    sessionId: string,
    target: QuestionnaireReplyTarget,
  ): Promise<QuestionnaireRequestRecord | null>;
  findLatestPlanReviewBySession(
    sessionId: string,
    createdAtCutoff?: number,
  ): Promise<QuestionnaireRequestRecord | null>;
  findUnresolvedForRewind(sessionId: string): Promise<QuestionnaireRequestRecord[]>;
  deleteUnresolvedForRewind(input: {
    sessionId: string;
    requestIds: readonly string[];
  }): Promise<QuestionnaireRequestRecord[]>;
  /**
   * Legacy pending UI request or answered reply whose direct admission is not
   * acknowledged yet. v2 rows and Plugin preparation cards are excluded: they
   * must not stop Goal continuation.
   */
  hasUnresolvedBySession(sessionId: string): Promise<boolean>;
  /**
   * Latest legacy request regardless of terminal state; used by the Goal
   * questionnaire guards. v2 rows are excluded because they never replace a
   * legacy questionnaire and never carry Goal ownership.
   */
  findLatestBySession(sessionId: string): Promise<QuestionnaireRequestRecord | null>;
  /** With a turn ID, only synchronous requests issued in that turn. */
  listByMode(
    sessionId: string,
    mode: string,
    syncTurnId?: string,
  ): Promise<QuestionnaireRequestRecord[]>;
}

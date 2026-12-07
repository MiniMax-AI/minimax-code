import type { PromptSnapshotSource } from '@mavis/agent-runtime';

import { readPromptWithBuiltinFallback } from '../../../agent/index.js';
import { SessionServiceError } from '../errors.js';
import {
  SessionTitleConflictError,
  type SessionRecord,
  type SessionRepository,
  type SessionTitleExpectation,
} from '../repo/contract.js';
import {
  normalizeSessionTitleCandidate,
  readTitleLocale,
  stripSessionTitleInjectedTags,
  TITLE_ATTEMPTS,
  TITLE_MAX_TOKENS,
  TITLE_PROVIDER_RETRY_DELAYS_MS,
  TITLE_TIMEOUT_MS,
  type SessionTitleModel,
  type SessionTitleReviewDecision,
  type SessionTitleServiceOptions,
} from './session-title-service.js';
import {
  SESSION_TITLE_REVIEW_PROMPT,
  SESSION_TITLE_REVIEW_PROMPT_KEY,
} from './session-title-review-prompt.js';
import { TitleGenerationBudget } from './title-generation-budget.js';

/** Replies that may try to name a Session still showing a fallback title. */
const MAX_FALLBACK_NAMING_ATTEMPTS = 3;

/**
 * `review` checks an automatic title once against the reply. `fallback` names a Session that
 * still shows truncated user text, always from the Session's first request.
 */
export type SessionTitleReviewMode = 'review' | 'fallback';

interface SessionTitleReviewContent {
  readonly userInputs: readonly string[];
  /** Empty only for `fallback`, when the first request ended without a final reply. */
  readonly finalReply: string;
}

interface SessionTitleReviewContentRequest {
  /** `first-request` reads the Session's first request instead of the reply that triggered it. */
  readonly scope: 'reply' | 'first-request';
  readonly session: SessionRecord;
}

export type SessionTitleReviewInput = {
  readonly sessionId: string;
  readonly turnId: string;
} & (
  | SessionTitleReviewContent
  | {
      /** Read persisted messages only after this Session is eligible for review. */
      readonly loadContent: (
        request: SessionTitleReviewContentRequest,
      ) => Promise<SessionTitleReviewContent | null>;
    }
);

export type SessionTitleReviewOutcome =
  | 'kept'
  | 'updated'
  | 'invalid_output'
  | 'failed'
  | 'skipped_race';

export interface SessionTitleReviewOptions {
  readonly sessions: Pick<SessionRepository, 'get' | 'update'>;
  readonly model: Pick<SessionTitleModel, 'review'>;
  readonly waitForGeneration: (sessionId: string) => Promise<void>;
  readonly commitTitle: (
    sessionId: string,
    title: string,
    expected: SessionTitleExpectation & { readonly signal: AbortSignal },
  ) => Promise<void>;
  readonly promptSnapshots?: PromptSnapshotSource;
  /** The UI locale; it decides the title language only when the user inputs have none. */
  readonly locale?: () => string;
  /** Backoff before each provider-error retry while naming; length bounds the retry count. */
  readonly providerRetryDelaysMs?: readonly number[];
  readonly onOutcome?: (outcome: SessionTitleReviewOutcome, mode: SessionTitleReviewMode) => void;
  readonly onFailure?: SessionTitleServiceOptions['onFailure'];
}

interface AdmittedReview {
  readonly session: SessionRecord;
  readonly mode: SessionTitleReviewMode;
}

interface PreparedReview extends AdmittedReview {
  readonly userInputs: readonly string[];
  readonly finalReply: string;
}

/** What one reply's title work has reached; failures and an abandoned claim are judged by it. */
interface ReviewAttempt {
  stage: 'read' | 'model' | 'write';
  mode: SessionTitleReviewMode;
  claimed?: SessionRecord;
  named?: boolean;
}

/**
 * Best-effort title work after a committed reply, owned by its Runtime: one review of an
 * automatic title, or bounded naming of a Session that only has a fallback title.
 */
export class SessionTitleReviewService {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();

  constructor(private readonly options: SessionTitleReviewOptions) {}

  review(input: SessionTitleReviewInput): Promise<void> {
    if (this.shutdown.signal.aborted || !this.options.model.review) return Promise.resolve();
    // Serialize replies per Session: a later reply sees the claim of the attempt before it.
    const previous = this.pending.get(input.sessionId) ?? Promise.resolve();
    const run = async (): Promise<void> => {
      await previous;
      try {
        await this.run(input);
      } finally {
        if (this.pending.get(input.sessionId) === operation) this.pending.delete(input.sessionId);
      }
    };
    const operation = run();
    this.pending.set(input.sessionId, operation);
    return operation;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.pending.values());
  }

  private async run(input: SessionTitleReviewInput): Promise<void> {
    const attempt: ReviewAttempt = { stage: 'read', mode: 'review' };
    let budget: TitleGenerationBudget | undefined;
    try {
      const admitted = await this.admit(input);
      if (!admitted) return;
      // Known before any content is read, so a failed first-request read counts as fallback.
      attempt.mode = admitted.mode;
      const prepared = await this.prepare(input, admitted);
      if (!prepared) return;
      attempt.stage = 'write';
      attempt.claimed = await this.claim(input.sessionId, input.turnId, prepared);
      if (!attempt.claimed || this.shutdown.signal.aborted) return;
      attempt.stage = 'model';
      budget = new TitleGenerationBudget(TITLE_TIMEOUT_MS, [this.shutdown.signal]);
      await this.request(input.sessionId, attempt, prepared, budget);
    } catch (error) {
      this.handleFailure(attempt.stage, attempt.mode, input.sessionId, error);
    } finally {
      budget?.dispose();
      await this.releaseAbandonedClaim(input.sessionId, attempt);
    }
  }

  private async admit(input: SessionTitleReviewInput): Promise<AdmittedReview | null> {
    await this.options.waitForGeneration(input.sessionId);
    if (this.shutdown.signal.aborted) return null;
    const session = await this.options.sessions.get(input.sessionId);
    const mode = session && eligibleMode(session, input.turnId);
    return session && mode ? { session, mode } : null;
  }

  private async prepare(
    input: SessionTitleReviewInput,
    admitted: AdmittedReview,
  ): Promise<PreparedReview | null> {
    const content = await loadReviewContent(input, {
      scope: admitted.mode === 'fallback' ? 'first-request' : 'reply',
      session: admitted.session,
    });
    if (!content || this.shutdown.signal.aborted) return null;
    return preparedReview(admitted.session, admitted.mode, content);
  }

  private async request(
    sessionId: string,
    attempt: ReviewAttempt,
    prepared: PreparedReview,
    budget: TitleGenerationBudget,
  ): Promise<void> {
    const { claimed } = attempt;
    if (!claimed) return;
    const systemPrompt = await readPromptWithBuiltinFallback({
      source: this.options.promptSnapshots,
      key: SESSION_TITLE_REVIEW_PROMPT_KEY,
      builtin: SESSION_TITLE_REVIEW_PROMPT,
    });
    const ask = (active: TitleGenerationBudget) =>
      this.requestDecision(claimed, prepared, systemPrompt, active);
    if (attempt.mode === 'review') {
      const decision = await ask(budget);
      if (budget.remainingMs === 0) {
        this.observeExpired('review');
        return;
      }
      attempt.stage = 'write';
      await this.applyReview(sessionId, claimed, decision, budget.signal);
      return;
    }
    const title = await this.nameFallback(sessionId, budget, ask);
    if (!title) return;
    attempt.stage = 'write';
    await this.options.commitTitle(sessionId, title, {
      ...expectation(claimed),
      signal: budget.signal,
    });
    attempt.named = true;
    this.observe('updated', 'fallback');
  }

  /**
   * A fallback claim abandoned because the service is closing gives its cross-turn attempt back.
   * The claimed turn stays recorded, so the same Turn still cannot claim again. Provider errors and
   * an expired budget keep the attempt: that is what bounds naming while the model keeps failing.
   */
  private async releaseAbandonedClaim(sessionId: string, attempt: ReviewAttempt): Promise<void> {
    const { claimed } = attempt;
    if (attempt.mode !== 'fallback' || !claimed || attempt.named) return;
    if (!this.shutdown.signal.aborted) return;
    try {
      await this.options.sessions.update(
        sessionId,
        {
          titleReviewState: 'pending',
          titleReviewAttempts: Math.max(0, (claimed.titleReviewAttempts ?? 1) - 1),
        },
        undefined,
        expectation(claimed),
      );
    } catch {
      /* Best effort while closing: the attempt stays used, which only tightens the bound. */
    }
  }

  /**
   * Claims before the request, so crashes, invalid output and provider failures cannot repeat a
   * billable call in the same Turn. A review is terminal at once. A fallback stays `pending` so a
   * later reply can retry naming from the same first request, until its attempts run out; a claim
   * abandoned by closing is given back (`releaseAbandonedClaim`).
   */
  private claim(
    sessionId: string,
    turnId: string,
    prepared: PreparedReview,
  ): Promise<SessionRecord | undefined> {
    const { session } = prepared;
    if (prepared.mode === 'review') {
      return this.options.sessions.update(
        sessionId,
        { titleReviewState: 'completed', titleReviewTurnId: turnId },
        undefined,
        expectation(session),
      );
    }
    const attempts = (session.titleReviewAttempts ?? 0) + 1;
    return this.options.sessions.update(
      sessionId,
      {
        titleReviewState: attempts >= MAX_FALLBACK_NAMING_ATTEMPTS ? 'completed' : 'pending',
        titleReviewTurnId: turnId,
        titleReviewAttempts: attempts,
      },
      undefined,
      expectation(session),
    );
  }

  private async requestDecision(
    claimed: SessionRecord,
    prepared: PreparedReview,
    systemPrompt: string,
    budget: TitleGenerationBudget,
  ): Promise<SessionTitleReviewDecision | null> {
    const model = this.options.model;
    if (!model.review) return null;
    const appLocale = readTitleLocale(this.options.locale);
    budget.assertActive();
    // Call it on the model: the production adapter is a class and `review` reads `this`.
    return model.review({
      session: claimed,
      systemPrompt,
      // No tool history, thinking or system prompt. Never truncate the reply.
      userPrompt: JSON.stringify({
        currentTitle: claimed.title ?? '',
        // A fallback title is truncated user text, not a name; the prompt must produce one.
        titleState: prepared.mode === 'fallback' ? 'fallback' : 'automatic',
        userInputs: prepared.userInputs,
        finalReply: prepared.finalReply,
        // Last, after the inputs and the reply: it only fills in for inputs without a language.
        ...(appLocale ? { appLocale } : {}),
      }),
      maxTokens: TITLE_MAX_TOKENS,
      timeoutMs: budget.remainingMs,
      deadlineAt: budget.deadlineAt,
      signal: budget.signal,
    });
  }

  /**
   * Retries inside one budget the way first-message generation does: a provider error backs off,
   * unusable output, `keep` included, is asked again at once. A Session without a name must leave
   * with one, so only `replace` counts.
   */
  private async nameFallback(
    sessionId: string,
    budget: TitleGenerationBudget,
    ask: (budget: TitleGenerationBudget) => Promise<SessionTitleReviewDecision | null>,
  ): Promise<string | null> {
    const retryDelays = this.options.providerRetryDelaysMs ?? TITLE_PROVIDER_RETRY_DELAYS_MS;
    let invalidAttempts = 0;
    let providerRetries = 0;
    let outcome: 'invalid_output' | 'failed' = 'invalid_output';
    while (budget.remainingMs > 0) {
      try {
        const decision = await ask(budget);
        // The budget ran out before the model answered: the result is void, not invalid output.
        if (budget.remainingMs === 0) {
          this.observeExpired('fallback');
          return null;
        }
        const title = fallbackTitle(decision);
        if (title) return title;
        outcome = 'invalid_output';
        invalidAttempts += 1;
        if (invalidAttempts >= TITLE_ATTEMPTS) break;
      } catch (error) {
        // A request cancelled by closing is neither a failure nor worth a diagnostic.
        if (this.shutdown.signal.aborted) break;
        outcome = 'failed';
        this.report('model', sessionId, error);
        const delayMs = retryDelays[providerRetries];
        providerRetries += 1;
        if (!(await retryAfter(budget, delayMs))) break;
      }
    }
    if (!this.shutdown.signal.aborted) this.observe(outcome, 'fallback');
    return null;
  }

  /** A budget that ran out is a failed attempt, as for first-message generation; closing is not. */
  private observeExpired(mode: SessionTitleReviewMode): void {
    if (!this.shutdown.signal.aborted) this.observe('failed', mode);
  }

  private async applyReview(
    sessionId: string,
    claimed: SessionRecord,
    decision: SessionTitleReviewDecision | null,
    signal: AbortSignal,
  ): Promise<void> {
    if (!decision) {
      this.observe('invalid_output', 'review');
      return;
    }
    if (decision.action === 'keep' || decision.title === claimed.title) {
      this.observe('kept', 'review');
      return;
    }
    const title = normalizeSessionTitleCandidate(decision.title);
    if (!title) {
      this.observe('invalid_output', 'review');
      return;
    }
    await this.options.commitTitle(sessionId, title, { ...expectation(claimed), signal });
    this.observe('updated', 'review');
  }

  private handleFailure(
    stage: 'read' | 'model' | 'write',
    mode: SessionTitleReviewMode,
    sessionId: string,
    error: unknown,
  ): void {
    // Closing cancels in-flight work; that is not a failure to count or report.
    if (this.shutdown.signal.aborted) return;
    if (
      error instanceof SessionTitleConflictError ||
      (error instanceof SessionServiceError && error.reason === 'session-not-found')
    ) {
      this.observe('skipped_race', mode);
    } else {
      this.observe('failed', mode);
      this.report(stage, sessionId, error);
    }
  }

  private report(stage: 'read' | 'model' | 'write', sessionId: string, error: unknown): void {
    try {
      this.options.onFailure?.({ stage, sessionId, error });
    } catch {
      /* Diagnostics are best-effort. */
    }
  }

  private observe(outcome: SessionTitleReviewOutcome, mode: SessionTitleReviewMode): void {
    try {
      this.options.onOutcome?.(outcome, mode);
    } catch {
      /* Metrics cannot fail a Turn. */
    }
  }
}

/** Backs off before the next provider-error retry; no delay left means no retry. */
function retryAfter(budget: TitleGenerationBudget, delayMs: number | undefined): Promise<boolean> {
  return delayMs === undefined ? Promise.resolve(false) : budget.waitForRetry(delayMs);
}

/** A Session without a name must leave with one, so only a usable `replace` names it. */
function fallbackTitle(decision: SessionTitleReviewDecision | null): string | null {
  return decision?.action === 'replace' ? normalizeSessionTitleCandidate(decision.title) : null;
}

function loadReviewContent(
  input: SessionTitleReviewInput,
  request: SessionTitleReviewContentRequest,
): Promise<SessionTitleReviewContent | null> {
  return 'loadContent' in input ? input.loadContent(request) : Promise.resolve(input);
}

function preparedReview(
  session: SessionRecord,
  mode: SessionTitleReviewMode,
  content: SessionTitleReviewContent,
): PreparedReview | null {
  const userInputs = content.userInputs.map(stripSessionTitleInjectedTags).filter(Boolean);
  // Only a fallback may be named from the inputs alone, when its first request had no reply.
  if (!userInputs.length || (mode === 'review' && !content.finalReply.trim())) return null;
  return {
    session,
    mode,
    userInputs,
    finalReply: content.finalReply,
  };
}

/** Which pass this reply may run, if any; either pass claims at most once per Turn. */
function eligibleMode(session: SessionRecord, turnId: string): SessionTitleReviewMode | undefined {
  if (!acceptsTitleWork(session, turnId)) return undefined;
  if (session.titleSource === 'auto') {
    return session.titleReviewState === 'pending' ? 'review' : undefined;
  }
  return session.titleSource === 'default' && canNameFallback(session) ? 'fallback' : undefined;
}

function acceptsTitleWork(session: SessionRecord, turnId: string): boolean {
  return (
    session.sessionType === 'branch' &&
    session.sessionKind !== 'task' &&
    session.visibility !== 'hidden' &&
    !session.archived &&
    session.titleReviewTurnId !== turnId
  );
}

/** A fallback written before reviews took over naming carries no state; it is named the same way. */
function canNameFallback(session: SessionRecord): boolean {
  const open = session.titleReviewState === 'pending' || session.titleReviewState === undefined;
  return open && (session.titleReviewAttempts ?? 0) < MAX_FALLBACK_NAMING_ATTEMPTS;
}

function expectation(session: SessionRecord): SessionTitleExpectation {
  return {
    title: session.title ?? null,
    source: session.titleSource === 'default' ? 'default' : 'auto',
    reviewState: session.titleReviewState,
    reviewTurnId: session.titleReviewTurnId ?? null,
  };
}

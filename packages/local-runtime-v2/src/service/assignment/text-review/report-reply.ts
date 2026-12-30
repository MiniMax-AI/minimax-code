import { createDefaultTokenEstimator } from '@mavis/context-manager';
import {
  escapeAssignmentData,
  FULL_REPLY_TOKENS,
  PREVIEW_EDGE_TOKENS,
  REPORT_REPLY_TOKENS,
  REPORT_TEXT_ONLY_REPLY_TOKENS,
  renderTaskReport as renderTaskReportText,
  replyOmissionLine,
  replyPreviewNote,
} from '../../coordinator-text/index.js';
import type { SessionAssignment } from '../../session-system/index.js';
import type {
  AssignmentOptions,
  AssignmentReportItem,
  AssignmentWrapUp,
  AssignmentWriteReviews,
} from '../contracts.js';
import { settleInBackground } from '../../../infra/async/settle.js';
import { isBlockingWrapUp } from '../state/assignment-status-facts.js';
import { taskErrorReason } from '../state/task-error-reason.js';
import { criterionText } from '../review-checks/done-checks.js';
import {
  replyRefused,
  reviewedReply,
  WITHHELD_SUMMARY,
  withheldReply,
  writableSummary,
} from './task-text.js';

/** A round's final reply as its report carries it, reviewed before the report is made. */
export interface ReviewedReport {
  /** The reply, or the notice that stands for it when the review refused it. */
  readonly text: string;
  readonly withheld?: true;
  /**
   * The reply's first sentence as the task row may record it: the summary of a review Bunny
   * opens, or of the user's round that closes the task. Only a completed round records one,
   * so only a completed round's sentence is reviewed; any other round has ''.
   */
  readonly summary: string;
  /** Blocking wrap_up card only when it passed report write review alongside the reply. */
  readonly wrapUp?: AssignmentWrapUp;
  /** Set when re-reading round messages confirmed a blocking wrap_up card (even if review withheld it). */
  readonly wrapUpBlocked?: true;
  /** Set when round messages were successfully read so any prior `wrapUpUnverified` flag is resolved. */
  readonly wrapUpVerified?: true;
}

function wrapUpReviewText(wrapUp: AssignmentWrapUp): string {
  const actions = (wrapUp.actions ?? [])
    .map((action) => action.label ?? action.action ?? '')
    .filter((label) => label.trim().length > 0);
  return [wrapUp.recap ?? '', wrapUp.ask ?? '', ...actions]
    .filter((part) => part.trim().length > 0)
    .join('\n');
}

async function reviewReportWrapUp(
  gates: Pick<AssignmentWriteReviews, 'report' | 'summary'> | undefined,
  wrapUp: AssignmentWrapUp | undefined,
  replyWithheld: boolean,
): Promise<{ readonly wrapUp?: AssignmentWrapUp; readonly refused: boolean }> {
  if (!isBlockingWrapUp(wrapUp)) return { refused: false };
  if (replyWithheld) return { refused: true };
  const text = wrapUpReviewText(wrapUp);
  if (!text) return { wrapUp, refused: false };
  const [reportBlocked, summaryBlocked] = await Promise.all([
    replyRefused(gates?.report, text),
    gates?.summary && gates.summary !== gates.report
      ? replyRefused(gates.summary, text)
      : Promise.resolve(false),
  ]);
  return reportBlocked || summaryBlocked ? { refused: true } : { wrapUp, refused: false };
}

async function reviewByokReport(
  gates: Pick<AssignmentWriteReviews, 'summary'> | undefined,
  reply: string,
  completed: boolean,
  wrapUp: AssignmentWrapUp | undefined,
): Promise<ReviewedReport> {
  const byokWrapUp = isBlockingWrapUp(wrapUp) ? { wrapUp } : {};
  if (!completed) return { text: reply, summary: '', ...byokWrapUp };
  return {
    text: reply,
    summary: await writableSummary(gates?.summary, firstSentence(reply)),
    ...byokWrapUp,
  };
}

async function reviewedSummary(
  gates: Pick<AssignmentWriteReviews, 'report' | 'summary'> | undefined,
  text: string,
  completed: boolean,
): Promise<string> {
  if (!completed) return '';
  const sentence = firstSentence(text);
  const kept = await Promise.all([
    writableSummary(gates?.report, sentence),
    writableSummary(gates?.summary, sentence),
  ]);
  return kept.every((summary) => summary === sentence) ? sentence : WITHHELD_SUMMARY;
}

export async function reviewedReport(
  gates: Pick<AssignmentWriteReviews, 'report' | 'summary' | 'isByokSession'> | undefined,
  reply: string,
  sessionId: string,
  options:
    | boolean
    | {
        readonly completed: boolean;
        readonly targetSessionId?: string;
        readonly wrapUp?: AssignmentWrapUp;
      },
): Promise<ReviewedReport> {
  const normalized = typeof options === 'boolean' ? { completed: options } : options;
  if (
    Boolean(normalized.targetSessionId) &&
    (await gates?.isByokSession?.(normalized.targetSessionId)) === true
  ) {
    return reviewByokReport(gates, reply, normalized.completed, normalized.wrapUp);
  }
  const reviewed = await reviewedReply(gates?.report, reply, sessionId);
  const reviewedCard = await reviewReportWrapUp(
    gates,
    normalized.wrapUp,
    reviewed.withheld === true,
  );
  const replyWithheld =
    reviewed.withheld === true || (reviewedCard.refused && !reviewed.text.trim());
  const text = replyWithheld && !reviewed.withheld ? withheldReply(sessionId) : reviewed.text;
  const summary = await reviewedSummary(gates, text, normalized.completed);
  return {
    text,
    summary,
    ...(replyWithheld ? { withheld: true as const } : {}),
    ...(reviewedCard.wrapUp ? { wrapUp: reviewedCard.wrapUp } : {}),
  };
}

/** What {@link OffChainReviews.inOrderOnce} runs: one review a key shares between its callers. */
export interface SharedReview<T> {
  /** The reply the review is for: while one review of it runs, no other starts. */
  readonly key: string;
  /** The task whose earlier results this caller's handover waits for. */
  readonly task: string;
  readonly review: () => Promise<T | undefined>;
  readonly apply: (reviewed: T) => void;
  /** Ends this caller's part whatever the review answered, so nothing it waits on waits for good. */
  readonly after?: () => void;
}

/**
 * Write reviews the report service runs beside its serial chain: a review is a gateway call of up
 * to seconds, and on the chain one slow or refused reply would hold every other task's report,
 * flush and verdict behind it. A job hands what it found back to the chain itself.
 *
 * Reviews run at once, but each task hands its results over in the order its rounds ended: a
 * slow review of an earlier round must not land after, and so replace, a later round's report.
 * A reply two paths can reach at once is reviewed once, through {@link inOrderOnce}.
 */
export class OffChainReviews {
  private readonly running = new Map<number, Promise<void>>();
  /** Each task's latest handover, which the task's next one waits for. */
  private readonly latest = new Map<string, Promise<void>>();
  /** The review each key runs now, which every caller naming that key waits for instead. */
  private readonly reviewing = new Map<string, Promise<unknown>>();
  private next = 0;

  constructor(private readonly logger: Pick<AssignmentOptions['logger'], 'warn'>) {}

  /** Runs a job that hands nothing over, so it waits for no other. */
  run(job: () => Promise<void>): void {
    this.inOrder(`job:${String(this.next)}`, job, () => undefined);
  }

  /** Runs `review` now, then hands its result to `apply` after the task's earlier results. */
  inOrder<T>(
    task: string,
    review: () => Promise<T | undefined>,
    apply: (reviewed: T) => void,
  ): void {
    this.list(task, this.handOver(this.latest.get(task), this.guarded(review), apply));
  }

  /**
   * {@link inOrder} for a reply two paths can reach at once: while one review of its key runs, no
   * other starts, and each caller hands that one result over in its own order. A caller is never
   * left without its handover: a review that answered nothing decided nothing for a caller that
   * joined it, so that caller reviews the reply itself.
   */
  inOrderOnce<T>(shared: SharedReview<T>): void {
    const { key, task, review } = shared;
    this.list(
      task,
      this.handOver(this.latest.get(task), this.once(key, review), shared.apply, shared.after),
    );
  }

  /** Registers this caller's handover, which its task's next one waits for. */
  private list(task: string, handover: Promise<void>): void {
    const id = this.next++;
    this.latest.set(task, handover);
    this.running.set(id, this.unlist(task, id, handover));
  }

  /** The review of `key` running now, or this caller's own; one reply is reviewed once at a time. */
  private async once<T>(key: string, review: () => Promise<T | undefined>): Promise<T | undefined> {
    const running = this.reviewing.get(key) as Promise<T | undefined> | undefined;
    if (!running) return this.start(key, review);
    const joined = await running;
    return joined === undefined ? this.start(key, review) : joined;
  }

  /** Starts the review of `key`, which every caller naming it waits for until it answers. */
  private start<T>(key: string, review: () => Promise<T | undefined>): Promise<T | undefined> {
    const started = this.guarded(review);
    this.reviewing.set(key, started);
    settleInBackground(this.forget(key, started));
    return started;
  }

  /** The key ends with the review that named it, so a later one for it starts fresh. */
  private async forget(key: string, started: Promise<unknown>): Promise<void> {
    await started;
    if (this.reviewing.get(key) === started) this.reviewing.delete(key);
  }

  private async guarded<T>(review: () => Promise<T | undefined>): Promise<T | undefined> {
    // Yield first, so the job is listed before it can end and unlist itself.
    await Promise.resolve();
    try {
      return await review();
    } catch (error) {
      this.warn(error);
      return undefined;
    }
  }

  private async handOver<T>(
    earlier: Promise<void> | undefined,
    reviewing: Promise<T | undefined>,
    apply: (reviewed: T) => void,
    after?: () => void,
  ): Promise<void> {
    const reviewed = await reviewing;
    await earlier;
    try {
      if (reviewed !== undefined) apply(reviewed);
    } catch (error) {
      this.warn(error);
    } finally {
      try {
        after?.();
      } catch (error) {
        this.warn(error);
      }
    }
  }

  private async unlist(task: string, id: number, handover: Promise<void>): Promise<void> {
    await handover;
    this.running.delete(id);
    if (this.latest.get(task) === handover) this.latest.delete(task);
  }

  private warn(error: unknown): void {
    this.logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'Assignment reply review failed',
    );
  }

  /** Resolves once every job started so far has ended, whatever its outcome. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.running.values()]);
  }
}

/** What one task's report says, as the assigner reads it. */
interface TaskReportParts {
  readonly item: AssignmentReportItem;
  readonly assignment: SessionAssignment;
  readonly text: string;
  readonly spaceName?: string;
  readonly assets: readonly { path: string; role?: 'deliverable' | 'evidence' }[];
  /** Set when a blocking wrap_up card existed on the round even if write review withheld it. */
  readonly wrapUpBlocked?: true;
  /** The runtime review-checks block, already escaped; Bunny reads it, the user does not. */
  readonly reviewChecks?: string;
}

/** Renders one task's report, every value from the task escaped as data. */
export function renderTaskReport(parts: TaskReportParts) {
  const report = renderTaskReportBody(parts);
  return parts.reviewChecks
    ? { ...report, content: `${report.content}\n${parts.reviewChecks}` }
    : report;
}

function externalReport(external: SessionAssignment['external'], state: string) {
  if (!external) return {};
  const phase = [external.phase ?? state, external.errorCode].filter(Boolean).join(' · ');
  return {
    external: { label: escapeAssignmentData(external.label), phase: escapeAssignmentData(phase) },
  };
}

function formatReportWrapUp(wrapUp: AssignmentWrapUp | undefined, safe: (value: string) => string) {
  if (!wrapUp) return {};
  const actions = wrapUp.actions
    ?.map((a) => a.label ?? a.action)
    .filter((l): l is string => Boolean(l))
    .map(safe);
  return {
    wrapUp: {
      ...(wrapUp.recap ? { recap: safe(wrapUp.recap) } : {}),
      ...(wrapUp.ask ? { ask: safe(wrapUp.ask) } : {}),
      ...(wrapUp.decision ? { decision: safe(wrapUp.decision) } : {}),
      ...(actions && actions.length > 0 ? { actions } : {}),
    },
  };
}

function renderTaskReportBody({
  item,
  assignment,
  text,
  spaceName,
  assets,
  wrapUpBlocked,
}: TaskReportParts) {
  const safe = escapeAssignmentData;
  const userWords = assignment.userWords?.trim();
  return renderTaskReportText({
    title: safe(item.title),
    ...externalReport(assignment.external, item.state),
    ...(spaceName ? { spaceName: safe(spaceName) } : {}),
    projectName: safe(item.projectName),
    sessionId: safe(item.sessionId),
    initiator: item.initiator,
    markedCompleteByUser: assignment.completion?.reason === 'user_marked',
    ...(item.state === 'failed' ? { error: safe(taskErrorReason(item.detail ?? '')) } : {}),
    ...(item.state === 'stopped'
      ? { stopped: item.stoppedByUser ? ('user' as const) : ('other' as const) }
      : {}),
    ...formatReportWrapUp(item.wrapUp, safe),
    ...(wrapUpBlocked ? { wrapUpBlocked: true as const } : {}),
    ...(userWords ? { userWords: safe(userWords) } : {}),
    criteria: (assignment.doneWhen ?? []).map((criterion) => safe(criterionText(criterion))),
    finalReply: reportReply(
      text,
      item.sessionId,
      assets.length === 0 ? REPORT_TEXT_ONLY_REPLY_TOKENS : REPORT_REPLY_TOKENS,
    ).map(safe),
    ...reportFiles(assets, assignment.executorRuntimeId),
  });
}

/**
 * The round's files, grouped by the role the task declared once any of them carries one; the
 * rest are listed as unlabeled. A round that declared no role keeps the single list.
 */
function reportFiles(assets: TaskReportParts['assets'], runtimeId?: string) {
  const paths = (role?: 'deliverable' | 'evidence') =>
    assets
      .filter((asset) => asset.role === role)
      .map(({ path }) =>
        escapeAssignmentData(
          runtimeId?.startsWith('ssh-project:') && path.startsWith('/')
            ? `${runtimeId}:${path}`
            : path,
        ),
      );
  if (!assets.some((asset) => asset.role)) return { files: paths() };
  return { deliverables: paths('deliverable'), evidence: paths('evidence'), files: paths() };
}

function firstSentence(text: string): string {
  return text.trim().match(/^[^。！？.!?\n]+[。！？.!?]?/u)?.[0] ?? '';
}

/**
 * The final reply as a task report carries it: whole when short, else its opening paragraph
 * and a note that says where the full text is and how to read it. The same cut as
 * {@link finalReply}, with a lower limit and the head only: a report is read on every Turn
 * after it, while the full text is read once, by the review that needs it.
 * @internal Exported only for focused tests.
 */
export function reportReply(
  text: string,
  sessionId: string,
  maxTokens: number = REPORT_REPLY_TOKENS,
): string[] {
  const estimator = createDefaultTokenEstimator();
  const tokens = estimator.estimateTextTokens(text);
  if (tokens <= maxTokens) return [text];
  const opening = text.trim().split(/\n[ \t]*\n/u, 1)[0] ?? '';
  return [
    fitTokens(opening, REPORT_REPLY_TOKENS, 'head'),
    replyPreviewNote(tokens, sessionId, 'opening'),
  ];
}

/**
 * The final reply as a review task sees it: whole up to 4k tokens, else a
 * head and tail preview that says where the full text is and how to read it.
 */
export function finalReply(text: string, sessionId: string): string[] {
  const estimator = createDefaultTokenEstimator();
  const tokens = estimator.estimateTextTokens(text);
  if (tokens <= FULL_REPLY_TOKENS) return [text];
  const head = fitTokens(text, PREVIEW_EDGE_TOKENS, 'head');
  const tail = fitTokens(text.slice(head.length), PREVIEW_EDGE_TOKENS, 'tail');
  return [
    head,
    replyOmissionLine(tokens - estimator.estimateTextTokens(head + tail)),
    tail,
    replyPreviewNote(tokens, sessionId),
  ];
}

/** The longest head or tail of `text` within `limit` estimated tokens. */
function fitTokens(text: string, limit: number, end: 'head' | 'tail'): string {
  const estimator = createDefaultTokenEstimator();
  const piece = (length: number) =>
    end === 'head' ? text.slice(0, length) : text.slice(text.length - length);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimator.estimateTextTokens(piece(middle)) <= limit) low = middle;
    else high = middle - 1;
  }
  // Never split a surrogate pair at the cut.
  const cut = end === 'head' ? low : text.length - low;
  if (cut > 0 && cut < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(cut))) low -= 1;
  return piece(low);
}

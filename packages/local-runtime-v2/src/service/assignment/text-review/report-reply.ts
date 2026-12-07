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
  AssignmentWriteReviews,
} from '../contracts.js';
import { taskErrorReason } from '../state/task-error-reason.js';
import { criterionText } from '../review-checks/done-checks.js';
import { reviewedReply, WITHHELD_SUMMARY, writableSummary } from './task-text.js';

/** A round's final reply as its report carries it, reviewed before the report is made. */
export interface ReviewedReport {
  /** The reply, or the notice that stands for it when the review refused it. */
  readonly text: string;
  /**
   * The reply's first sentence as the task row may record it: the summary of a review Bunny
   * opens, or of the user's round that closes the task. Only a completed round records one,
   * so only a completed round's sentence is reviewed; any other round has ''.
   */
  readonly summary: string;
}

/**
 * Reviews everything a report will write from a round's reply, so writing the report needs no
 * review of its own. The report service runs this beside its one serial chain: a review is a
 * gateway call, and on the chain it would hold every other task's report behind it.
 *
 * The reply is reviewed as a report. Its first sentence is stored in two fields: the report
 * summary of the review Bunny opens, and the conclusion of the user's round that closes the task.
 * Each field has its own scene, and the task repository checks each write under its own gate, so
 * the sentence is judged here under both. A refusal under either one withholds the sentence, and
 * neither write on the chain needs a new review or can refuse it there.
 *
 * Both reviews only judge: a refused reply or sentence is replaced whole, so nothing would use
 * where inside it the refusal lies.
 */
export async function reviewedReport(
  gates: Pick<AssignmentWriteReviews, 'report' | 'summary'> | undefined,
  reply: string,
  sessionId: string,
  completed: boolean,
): Promise<ReviewedReport> {
  const text = await reviewedReply(gates?.report, reply, sessionId);
  if (!completed) return { text, summary: '' };
  const sentence = firstSentence(text);
  const kept = await Promise.all([
    writableSummary(gates?.report, sentence),
    writableSummary(gates?.summary, sentence),
  ]);
  return {
    text,
    summary: kept.every((summary) => summary === sentence) ? sentence : WITHHELD_SUMMARY,
  };
}

/**
 * Write reviews the report service runs beside its serial chain: a review is a gateway call of up
 * to seconds, and on the chain one slow or refused reply would hold every other task's report,
 * flush and verdict behind it. A job hands what it found back to the chain itself.
 *
 * Reviews run at once, but each task hands its results over in the order its rounds ended: a
 * slow review of an earlier round must not land after, and so replace, a later round's report.
 */
export class OffChainReviews {
  private readonly running = new Map<number, Promise<void>>();
  /** Each task's latest handover, which the task's next one waits for. */
  private readonly latest = new Map<string, Promise<void>>();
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
    const id = this.next++;
    const handover = this.handOver(this.latest.get(task), this.guarded(review), apply);
    this.latest.set(task, handover);
    this.running.set(id, this.unlist(task, id, handover));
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
  ): Promise<void> {
    const reviewed = await reviewing;
    await earlier;
    try {
      if (reviewed !== undefined) apply(reviewed);
    } catch (error) {
      this.warn(error);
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

function renderTaskReportBody({ item, assignment, text, spaceName, assets }: TaskReportParts) {
  const safe = escapeAssignmentData;
  const userWords = assignment.userWords?.trim();
  return renderTaskReportText({
    title: safe(item.title),
    ...(spaceName ? { spaceName: safe(spaceName) } : {}),
    projectName: safe(item.projectName),
    sessionId: safe(item.sessionId),
    initiator: item.initiator,
    markedCompleteByUser: assignment.completion?.reason === 'user_marked',
    ...(item.state === 'failed' ? { error: safe(taskErrorReason(item.detail ?? '')) } : {}),
    ...(item.state === 'stopped'
      ? { stopped: item.stoppedByUser ? ('user' as const) : ('other' as const) }
      : {}),
    ...(userWords ? { userWords: safe(userWords) } : {}),
    criteria: (assignment.doneWhen ?? []).map((criterion) => safe(criterionText(criterion))),
    finalReply: reportReply(
      text,
      item.sessionId,
      assets.length === 0 ? REPORT_TEXT_ONLY_REPLY_TOKENS : REPORT_REPLY_TOKENS,
    ).map(safe),
    ...reportFiles(assets),
  });
}

/**
 * The round's files, grouped by the role the task declared once any of them carries one; the
 * rest are listed as unlabeled. A round that declared no role keeps the single list.
 */
function reportFiles(assets: TaskReportParts['assets']) {
  const paths = (role?: 'deliverable' | 'evidence') =>
    assets.filter((asset) => asset.role === role).map((asset) => escapeAssignmentData(asset.path));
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

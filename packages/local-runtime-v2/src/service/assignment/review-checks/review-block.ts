/**
 * Where the review checks meet the report path: the `<review-checks>` block a completed round's
 * report carries. It only informs Bunny's review; nothing here refuses or holds a conclusion.
 *
 * Off unless the host passes `reviewChecks` answering true, so a host that never opted in
 * reports exactly as before.
 */
import { isHttpUrl } from '@mavis/shared/asset-markup';
import type { SessionAssignment, SessionRecord } from '../../session-system/index.js';
import type { AssignmentAsset, AssignmentOptions } from '../contracts.js';
import {
  deliverableReader,
  deliverableSize,
  type ReadDeliverable,
  type SizeDeliverable,
} from './done-checks.js';
import { buildReviewPlan, renderReviewChecks, type ReviewPlan } from './review-plan.js';

export type ReviewBlockOptions = Pick<AssignmentOptions, 'assets' | 'reviewChecks'> & {
  /** Test seams: how delivered files are read and sized. Default: from the task's workspace. */
  readonly reader?: (workspaceDir: string) => ReadDeliverable;
  readonly size?: (workspaceDir: string) => SizeDeliverable;
};

/** The plan for one round's deliveries, its checks run on every round's; undefined when off. */
async function reviewPlanFor(
  options: ReviewBlockOptions,
  task: Pick<SessionRecord, 'sessionId' | 'workspaceDir'>,
  assignment: Pick<SessionAssignment, 'doneWhen'>,
  turnId: string,
): Promise<ReviewPlan | undefined> {
  if (options.reviewChecks?.() !== true) return undefined;
  const [round, all] = await Promise.all([
    options.assets(task.sessionId, turnId),
    options.assets(task.sessionId),
  ]);
  const read = (options.reader ?? deliverableReader)(task.workspaceDir);
  // An injected reader without a size seam sizes files by their text.
  const size = options.size ?? (options.reader ? undefined : deliverableSize);
  const localPaths = (assets: readonly AssignmentAsset[]) =>
    assets.map((asset) => asset.path).filter((path) => !isHttpUrl(path));
  return buildReviewPlan({
    criteria: assignment.doneWhen ?? [],
    files: localPaths(round),
    delivered: localPaths(all),
    read,
    ...(size ? { size: size(task.workspaceDir) } : {}),
  });
}

/** The files a round's report lists, and the review checks' block when it carries one. */
export interface ReportDeliveries {
  readonly assets: readonly AssignmentAsset[];
  readonly reviewChecks?: string;
}

/** What a report shows of a round's deliveries: its files, then the review checks' block. */
export async function reportDeliveries(
  options: ReviewBlockOptions,
  task: Pick<SessionRecord, 'sessionId' | 'workspaceDir'>,
  assignment: Pick<SessionAssignment, 'doneWhen'>,
  round: { readonly turnId: string; readonly state: string; readonly initiator?: string },
): Promise<ReportDeliveries> {
  const assets = await options.assets(task.sessionId, round.turnId);
  return { assets, ...(await reviewChecksPart(options, task, assignment, round)) };
}

/**
 * The part of a report the review checks add: `{ reviewChecks }` for a round the task completed
 * on Bunny's behalf, `{}` otherwise — with the switch off, for a round the user started, for a
 * round with neither files nor checks, or when the plan cannot be built.
 */
async function reviewChecksPart(
  options: ReviewBlockOptions,
  task: Pick<SessionRecord, 'sessionId' | 'workspaceDir'>,
  assignment: Pick<SessionAssignment, 'doneWhen'>,
  round: { readonly turnId: string; readonly state: string; readonly initiator?: string },
): Promise<{ reviewChecks?: string }> {
  if (round.state !== 'completed' || round.initiator === 'user') return {};
  try {
    const plan = await reviewPlanFor(options, task, assignment, round.turnId);
    if (!plan || (!plan.files.length && !plan.checks.length)) return {};
    return { reviewChecks: renderReviewChecks(plan) };
  } catch {
    // A plan that cannot be built leaves the report as it was.
    return {};
  }
}

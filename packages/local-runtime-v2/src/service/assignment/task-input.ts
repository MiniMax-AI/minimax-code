import type { AssignmentCompletionReason } from '../session-system/index.js';
import { HarnessError } from '../external-harness/index.js';
import type {
  AssignmentCreateInput,
  AssignmentOptions,
  AssignmentToolCreateInput,
} from './contracts.js';
import { taskAttachmentPaths } from '../../infra/conversation/dispatch-attachments.js';
import type { prepareExternal } from './external/dispatch.js';
import { renderTaskFirstMessage } from '../coordinator-text/index.js';
import { criterionText } from './review-checks/done-checks.js';
import { reviewTargetSection, type ReviewTarget } from './review-target.js';

/** `<sid8>-<slug>`: a task's entry under its space's `artifacts/`. */
export function assignmentEntryName(sessionId: string, title: string): string {
  const slug =
    title
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'task';
  return `${sessionId.replace(/^mvs_/, '').slice(0, 8)}-${slug}`;
}

export function validateToolModel(input: AssignmentToolCreateInput): void {
  if (input.executor && (input.model !== undefined || input.effort !== undefined))
    throw new HarnessError(
      'external_model_conflict',
      'executor 与顶层 model、effort 互斥。使用外部助手时请移除这两个参数，模型由助手自身配置决定。',
    );
}

function validateExecutor(input: AssignmentCreateInput): void {
  if (Boolean(input.executor) !== Boolean(input.externalPrompt?.trim()))
    throw new Error('executor and external_prompt must be provided together');
  if (input.executor && (input.reuseWorktreeOf !== undefined || input.skills?.length))
    throw new HarnessError(
      'unsupported_capability',
      '外部助手不支持 SSH 专属参数 reuse_worktree_of、skills，请移除后再派发。',
    );
  if (input.executor && (input.reviewOf || input.computerUse || input.model || input.agent))
    throw new Error(
      'External assistants cannot use internal task agents, reviews, models or computer-use grants',
    );
}

export function validateCreateInput(input: AssignmentCreateInput): void {
  validateExecutor(input);
  if (input.project !== undefined && !input.project.trim())
    throw new Error('project must not be empty');
  if (input.takesOver !== undefined && !input.takesOver.trim())
    throw new Error('takes_over must not be empty');
  if (input.closesQuestionIds?.some((id) => typeof id !== 'string' || !id.trim()))
    throw new Error('closes_question_ids elements must not be empty');
  for (const field of ['title', 'content', 'userWords'] as const) {
    if (!input[field]?.trim()) throw new Error(`${field} is required`);
  }
}

export interface TaskPreparation {
  target: ReviewTarget | undefined;
  connect: Awaited<ReturnType<typeof prepareExternal>>;
}

export async function taskMessage(
  options: AssignmentOptions,
  input: AssignmentCreateInput,
  { target, connect }: TaskPreparation,
  verdictGate: boolean,
) {
  const external = connect?.();
  if (external) return { external, instruction: external.prompt, attachments: external.files };
  const instruction = taskInstruction(input, target, verdictGate);
  const attachments = await taskAttachmentPaths(input.attachments, input.callerTurnId, (turnId) =>
    options.facts.messages(input.callerSessionId, turnId),
  );
  return { external, instruction, attachments };
}

/**
 * The task's first message (requirement 3.1): Bunny's instruction, the done-when
 * criteria, then the user's own words it came from, quoted line by line (R4.1).
 *
 * A review dispatch also carries the `<review-target>` block: what the checked task recorded
 * about itself, which the reviewer has no tool to read for itself. Without `reviewTarget` the
 * message is byte-for-byte the one an ordinary dispatch writes.
 *
 * `verdictGate` is `bunny.verdictGate` as the runtime gate reads it; it decides whether a review
 * dispatch is also told to end with a verdict. Both arguments are required so no caller can
 * leave that decision to a default.
 */
export function taskInstruction(
  input: Pick<AssignmentCreateInput, 'content' | 'doneWhen' | 'userWords'>,
  reviewTarget: ReviewTarget | undefined,
  verdictGate: boolean,
): string {
  return (
    renderTaskFirstMessage({
      content: input.content,
      // The executor reads each criterion as written; a machine check's stored mark is the runtime's.
      criteria: (input.doneWhen ?? []).map(criterionText).filter(Boolean),
      userWords: input.userWords,
    }) + reviewTargetSection(reviewTarget, verdictGate)
  );
}

/** A project task's `.link.json`: a pointer to where it runs, never a copy of its files. */
export function assignmentLink(input: {
  readonly sessionId: string;
  readonly title: string;
  readonly path: string;
  readonly runLocation: string;
  readonly createdAtMs: number;
  readonly runtimeId?: string;
  readonly host?: string;
}): string {
  const link = {
    schemaVersion: 1,
    session_id: input.sessionId,
    title: input.title,
    path: input.path,
    run_location: input.runLocation,
    created_at_ms: input.createdAtMs,
    ...(input.runtimeId ? { runtime_id: input.runtimeId } : {}),
    ...(input.host ? { host: input.host } : {}),
  };
  return `${JSON.stringify(link, null, 2)}\n`;
}
/** Why an explicit close happened: Bunny closing its task is its review's verdict. */
export function closureReason(input: {
  readonly state: 'completed' | 'cancelled';
  readonly by: 'assigner' | 'user';
}): AssignmentCompletionReason {
  if (input.state === 'cancelled') return 'cancelled';
  return input.by === 'user' ? 'user_marked' : 'review_passed';
}

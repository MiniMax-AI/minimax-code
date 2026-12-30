import type { AgentExtension } from '@mavis/agent-runtime';
import { OUTPUT_LIMIT_EXHAUSTED_REASON, OUTPUT_LIMIT_RETRY_REASON } from '@mavis/context-manager';
import type { BunnyWorkline } from '../bunny/index.js';
import type { AssignmentSnapshotOptions } from './contracts.js';
import { resolveManagedAssignmentTask } from './boundary/index.js';
import type { ExternalAssignmentTask, ExternalAssignmentTasksReader } from './executor/contract.js';
import type { SessionRecord } from '../session-system/index.js';
import {
  isAssignedByBunny,
  isSpaceConventionHeading,
  readSpaceContext,
  spaceContextSections,
  spaceContextTaskExcerpt,
} from '../session-system/index.js';
import {
  escapeAssignmentData,
  renderExecutionReminder,
  renderTaskDeliverAssetsSystemPrompt,
  resolveTaskOutputLimitContinuationPrompt,
  resolveTaskTruncatedToolCallRetryPrompt,
  type ExecutionReminderText,
} from '../coordinator-text/index.js';
import { criterionText } from './review-checks/done-checks.js';

const MAX_TASK_OUTPUT_LIMIT_CONTINUATIONS = 3;
const TASK_OUTPUT_LIMIT_CONTINUATION_REASON = 'task_output_limit_continuation';

type SpaceText = Pick<
  ExecutionReminderText,
  'spaceName' | 'overallGoal' | 'conventions' | 'excerpt' | 'constraints' | 'spaceDir'
>;

/**
 * The space part of the reminder: name, goal, conventions, the 4,000-character structured
 * context.md excerpt (omitting suggestions for the user, and omitting conventions only when
 * `!isDefaultWorkspace` already injected them separately), plus the user's active `global + item`
 * constraints and corrections from Bunny's ledger (up to 1,800 tokens). A task whose space was
 * deleted has only the global constraints and corrections.
 */
function spaceText(
  source: Pick<AssignmentSnapshotOptions, 'worklines'>,
  spaceId: string | undefined,
  workline: BunnyWorkline | undefined,
  context: { readonly isDefaultWorkspace?: boolean; readonly constraints: readonly string[] },
): SpaceText {
  const { isDefaultWorkspace, constraints } = context;
  const safe = escapeAssignmentData;
  if (!spaceId) return { constraints: constraints.map(safe) };
  const spaceDir = source.worklines.directory(spaceId);
  const summary = readSpaceContext(spaceDir).summary;
  const conventions = isDefaultWorkspace
    ? ''
    : spaceContextSections(summary)
        .filter((section) => section.body.length > 0 && isSpaceConventionHeading(section.heading))
        .map((section) => section.body)
        .join('\n\n');
  const safeSpaceDir = safe(spaceDir);
  const excerpt = summary
    ? spaceContextTaskExcerpt(safe(summary), {
        spaceDir: safeSpaceDir,
        omitConventions: !isDefaultWorkspace && conventions.length > 0,
      })
    : '';
  return {
    spaceName: safe(workline?.name ?? spaceId),
    ...(workline?.goal ? { overallGoal: safe(workline.goal) } : {}),
    ...(conventions ? { conventions: safe(conventions) } : {}),
    ...(excerpt ? { excerpt } : {}),
    constraints: constraints.map(safe),
    spaceDir: safeSpaceDir,
  };
}

export function assignmentSpaceBrief(summary: string) {
  const conventions = spaceContextSections(summary)
    .filter((section) => section.body.length > 0 && isSpaceConventionHeading(section.heading))
    .map((section) => section.body)
    .join('\n\n');
  const excerpt = summary
    ? spaceContextTaskExcerpt(summary, { omitConventions: Boolean(conventions) })
    : '';
  return { conventions, excerpt };
}

/**
 * Where the task's files go: a project task's execution directory, and whether it is a
 * worktree of its own; a project outside git has no worktree, so the task changes it in place.
 */
function workingDirectory(
  session: Pick<SessionRecord, 'isDefaultWorkspace' | 'workspaceDir' | 'runLocation'> | undefined,
): Pick<ExecutionReminderText, 'workingDirectory'> {
  if (!session?.workspaceDir || session.isDefaultWorkspace) return {};
  return {
    workingDirectory: {
      dir: escapeAssignmentData(session.workspaceDir),
      worktree: session.runLocation?.mode.includes('worktree') === true,
    },
  };
}

function taskCriteria(
  assignment: { readonly doneWhen?: readonly string[] } | undefined,
): Pick<ExecutionReminderText, 'criteria'> {
  const criteria = (assignment?.doneWhen ?? [])
    .map((item) => escapeAssignmentData(criterionText(item)))
    .filter(Boolean);
  return criteria.length ? { criteria } : {};
}

function externalTaskReminderText(
  external: ExternalAssignmentTask,
  session: SessionRecord,
): ExecutionReminderText {
  const safe = escapeAssignmentData;
  const r = external.reminder;
  return {
    ...(r.worklineName ? { spaceName: safe(r.worklineName) } : {}),
    ...(r.overallGoal ? { overallGoal: safe(r.overallGoal) } : {}),
    ...(r.conventions ? { conventions: safe(r.conventions) } : {}),
    ...(r.contextExcerpt ? { excerpt: safe(r.contextExcerpt) } : {}),
    constraints: (r.globalConstraints ?? []).map(safe),
    ...taskCriteria({ doneWhen: r.doneWhen }),
    ...workingDirectory(session),
  };
}

type ExecutionReminderSource = Pick<
  AssignmentSnapshotOptions,
  'sessions' | 'tasks' | 'worklines'
> & {
  readonly externalTasks?: Pick<ExternalAssignmentTasksReader, 'get'>;
  /** Active `global + item` constraints and corrections of Bunny's ledger, at most 1,800 tokens. */
  readonly globalConstraints?: (spaceId?: string) => readonly string[];
  /** True when the task session queue already holds pending user messages. */
  readonly hasPendingUserInput?: (sessionId: string) => Promise<boolean> | boolean;
};

export function createAssignmentExecutionReminderExtension(
  source: ExecutionReminderSource,
): AgentExtension {
  const turnAttempts = new Map<string, number>();

  return {
    id: 'local-assignment-execution',
    init(pi) {
      pi.contributeSystemPrompt(async (context) => {
        if (!(await source.sessions.get(context.sessionId))) return null;
        const managed = await resolveManagedAssignmentTask(source, context.sessionId);
        if (managed?.kind === 'local' && isAssignedByBunny(managed.assignment))
          return renderTaskDeliverAssetsSystemPrompt();
        return managed?.kind === 'external' && managed.task.state === 'running'
          ? renderTaskDeliverAssetsSystemPrompt()
          : null;
      });
      pi.registerReminderProvider({
        name: 'assignment-execution',
        async compute(context) {
          const session = await source.sessions.get(context.sessionId);
          if (!session) return null;
          const managed = await resolveManagedAssignmentTask(source, context.sessionId);
          if (managed?.kind === 'local' && isAssignedByBunny(managed.assignment)) {
            const spaceId = source.worklines.sessionSpace(context.sessionId);
            const workline =
              spaceId === undefined
                ? undefined
                : (await source.worklines.list()).find((item) => item.id === spaceId);
            return {
              requestOnly: true,
              content: renderExecutionReminder({
                ...spaceText(source, spaceId, workline, {
                  isDefaultWorkspace: session?.isDefaultWorkspace,
                  constraints: source.globalConstraints?.(workline ? spaceId : undefined) ?? [],
                }),
                ...taskCriteria(managed.assignment),
                ...workingDirectory(session),
              }),
            };
          }
          if (managed?.kind === 'external' && managed.task.state === 'running') {
            return {
              requestOnly: true,
              content: renderExecutionReminder(externalTaskReminderText(managed.task, session)),
            };
          }
          return null;
        },
      });
      pi.on('after_llm_call', (event) => handleTaskLengthStop(source, turnAttempts, event));
      pi.on('turn_end', (event) => {
        turnAttempts.delete(`${event.sessionId}\0${event.turnId}`);
      });
    },
  };
}

function hasVisibleTextWithoutToolCall(
  content: readonly { readonly type: string; readonly text?: string }[],
): { readonly hasVisibleText: boolean; readonly hasToolCall: boolean } {
  const hasVisibleText = content.some(
    (block) => block.type === 'text' && (block.text ?? '').trim().length > 0,
  );
  const hasToolCall = content.some((block) => block.type === 'toolCall');
  return { hasVisibleText, hasToolCall };
}

async function handleTaskLengthStop(
  source: ExecutionReminderSource,
  turnAttempts: Map<string, number>,
  event: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly signal?: AbortSignal;
    readonly message: {
      readonly stopReason?: string;
      readonly content: readonly { readonly type: string; readonly text?: string }[];
    };
  },
) {
  if (event.message.stopReason !== 'length') return { type: 'continue' as const };
  const session = await source.sessions.get(event.sessionId);
  const assignment = session && (await source.tasks.get(event.sessionId));
  if (!isAssignedByBunny(assignment)) return { type: 'continue' as const };

  const key = `${event.sessionId}\0${event.turnId}`;
  const used = turnAttempts.get(key) ?? 0;
  const { hasVisibleText, hasToolCall } = hasVisibleTextWithoutToolCall(event.message.content);
  if (!hasVisibleText) {
    return handleEmptyLengthStop(turnAttempts, key, used);
  }
  if (hasToolCall) {
    return handleVisibleTruncatedToolCall(turnAttempts, event.signal, { key, used });
  }
  return decideVisibleTextLengthContinuation(source, turnAttempts, event, { key, used });
}

function handleVisibleTruncatedToolCall(
  turnAttempts: Map<string, number>,
  signal: AbortSignal | undefined,
  attempt: { readonly key: string; readonly used: number },
) {
  if (signal?.aborted) return { type: 'continue' as const };
  if (attempt.used >= MAX_TASK_OUTPUT_LIMIT_CONTINUATIONS) {
    turnAttempts.delete(attempt.key);
    return { type: 'fail' as const, reason: OUTPUT_LIMIT_EXHAUSTED_REASON };
  }
  turnAttempts.set(attempt.key, attempt.used + 1);
  return {
    type: 'retry' as const,
    reason: OUTPUT_LIMIT_RETRY_REASON,
    prompt: resolveTaskTruncatedToolCallRetryPrompt(),
  };
}

function handleEmptyLengthStop(turnAttempts: Map<string, number>, key: string, used: number) {
  if (used >= MAX_TASK_OUTPUT_LIMIT_CONTINUATIONS) {
    turnAttempts.delete(key);
    return { type: 'fail' as const, reason: OUTPUT_LIMIT_EXHAUSTED_REASON };
  }
  turnAttempts.set(key, used + 1);
  return { type: 'continue' as const };
}

async function decideVisibleTextLengthContinuation(
  source: ExecutionReminderSource,
  turnAttempts: Map<string, number>,
  event: { readonly sessionId: string; readonly signal?: AbortSignal },
  attempt: { readonly key: string; readonly used: number },
) {
  if (event.signal?.aborted || attempt.used >= MAX_TASK_OUTPUT_LIMIT_CONTINUATIONS) {
    return { type: 'continue' as const };
  }
  if ((await source.hasPendingUserInput?.(event.sessionId)) === true) {
    return { type: 'continue' as const };
  }
  turnAttempts.set(attempt.key, attempt.used + 1);
  return {
    type: 'followUp' as const,
    reason: TASK_OUTPUT_LIMIT_CONTINUATION_REASON,
    prompt: resolveTaskOutputLimitContinuationPrompt(),
  };
}

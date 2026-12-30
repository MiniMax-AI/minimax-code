import type { AssignmentTools } from './bunny-composition-contracts.js';
import {
  resolveApprovalProject,
  sessionCreateProject,
  type AssignmentService,
} from '../../service/assignment/index.js';
import type { BunnyWorklineService } from '../../service/bunny/index.js';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import {
  resolveSpaceContextNoticeHint,
  spaceContextLockedSectionsBloatedHint,
} from '../../service/coordinator-text/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import {
  SPACE_CONTEXT_SUMMARY_SOFT_LIMIT,
  measureSpaceContextLockedSections,
  spaceContextPastHighWater,
  type AssignmentDispatchTrigger,
} from '../../service/session-system/index.js';
import { toAssignmentStateView } from './wire.js';

interface AssignmentToolCallbacks {
  readonly dispatched?: (input: {
    readonly callerSessionId: string;
    readonly callerTurnId?: string;
  }) => void;
  readonly called?: (action: 'send' | 'stop', reason?: string) => void;
  readonly triggerOf?: (callerTurnId: string | undefined) => AssignmentDispatchTrigger;
  readonly summarized?: (input: { readonly callerSessionId: string }) => void;
}

/**
 * The assignment lifecycle tools bound for Bunny's mavis commands. `called` hears a send once its
 * message was admitted (a rejected one is rolled back) and a stop that took effect.
 * @internal Exported only for focused tests.
 */
export function assignmentTools(
  service: AssignmentService,
  callbacks: AssignmentToolCallbacks = {},
): Pick<
  AssignmentTools,
  | 'summarizeAssignments'
  | 'claimAssignmentVerdict'
  | 'cancelAssignment'
  | 'resolveAssignmentProject'
  | 'resolveSessionProject'
  | 'createAssignment'
  | 'prepareAssignment'
  | 'stopAssignment'
> {
  const {
    dispatched = () => undefined,
    called = () => undefined,
    triggerOf = () => 'unknown',
    summarized = () => undefined,
  } = callbacks;
  return {
    summarizeAssignments: async (input) => {
      const result = await service.summarize(input);
      summarized(input);
      return result;
    },
    claimAssignmentVerdict: (input) => service.claimVerdict(input),
    cancelAssignment: async ({ reason, ...input }) => ({
      assignment: toAssignmentStateView(
        await service.setCompletion({
          ...input,
          summary: reason,
          state: 'cancelled',
          by: 'assigner',
        }),
      ),
    }),
    stopAssignment: async (input) => {
      const stopped = await service.stop(input);
      called('stop');
      return { assignment: toAssignmentStateView(stopped) };
    },
    resolveAssignmentProject: (caller, toolName, args) =>
      resolveApprovalProject(service, caller, toolName, args),
    // Not a Bunny tool: session_create of any Agent names its project through it.
    resolveSessionProject: (project) => sessionCreateProject(service, project),
    createAssignment: async (input, signal) => {
      signal?.throwIfAborted();
      const accepted = await service.createFromTool({
        ...input,
        trigger: triggerOf(input.callerTurnId),
      });
      if (!accepted.reused) dispatched(input);
      return accepted;
    },
    prepareAssignment: async (input, signal) => {
      signal?.throwIfAborted();
      const prepared = await service.prepareSend({
        ...input,
        trigger: triggerOf(input.callerTurnId),
      });
      // The session adapter calls this once the message was admitted.
      const admitted = () => called('send', input.reason);
      return Object.assign(prepared, { admitted });
    },
  };
}

interface SpaceContextToolOptions {
  /** Bunny rewrote a space summary itself; its next delta block does not report it. */
  readonly written: (spaceId: string, written: { summary: string; revision: string }) => void;
  /** Fires non-blocking high-water background tidy when `<summary>` reaches >= 24,000 chars. */
  readonly onHighWaterContextWritten?: (spaceId: string) => void;
  readonly worklines: BunnyWorklineService;
  readonly assignments: AssignmentService;
  readonly requireCaller: (id: string) => Promise<void>;
  readonly logger?: PluginServiceLogger;
}

/** A changed summary lists the space's open tasks so Bunny notifies each one itself (S9). */
async function openSpaceTasks(assignments: AssignmentService, spaceId: string) {
  return (await assignments.list('bunny', 10000, { open: true, worklineId: spaceId }))
    .filter(
      (task) =>
        task.worklineId === spaceId && !task.assignment?.completion && task.state !== 'stopped',
    )
    .map((task) => ({
      sessionId: task.session.sessionId,
      title: task.session.title,
      state: task.state,
    }));
}

function resolvePostWriteContextHint(
  hasOpenTasks: boolean,
  summary: string,
  onHighWater?: () => void,
): string | undefined {
  const locked = measureSpaceContextLockedSections(summary);
  const lockedBloated =
    locked.totalLength >= SPACE_CONTEXT_SUMMARY_SOFT_LIMIT && locked.sections.length > 0;
  if (!lockedBloated && spaceContextPastHighWater(summary)) {
    onHighWater?.();
  }
  const hints: string[] = [];
  if (hasOpenTasks) hints.push(resolveSpaceContextNoticeHint());
  if (lockedBloated) {
    hints.push(
      spaceContextLockedSectionsBloatedHint(
        locked.totalLength,
        SPACE_CONTEXT_SUMMARY_SOFT_LIMIT,
        locked.sections,
      ),
    );
  }
  if (hints.length === 0) return undefined;
  return hints.join(isBunnyEnglishLocale() ? '; ' : '；');
}

/** context.md's `<summary>` is Bunny's to write; a stale revision is a conflict, never an overwrite. */
export function spaceContextTools(
  options: SpaceContextToolOptions,
): Pick<AssignmentTools, 'readSpaceContext' | 'writeSpaceContext'> {
  const { worklines, requireCaller } = options;
  const space = async (callerSessionId: string, spaceId: string) => {
    await requireCaller(callerSessionId);
    return (await worklines.get(spaceId)).space.id;
  };
  return {
    readSpaceContext: async ({ callerSessionId, spaceId }) => {
      const { goal, summary, revision, directory } = worklines.readContext(
        await space(callerSessionId, spaceId),
      );
      return { goal, summary, revision, directory };
    },
    writeSpaceContext: async ({ callerSessionId, spaceId, signal, ...input }) => {
      const id = await space(callerSessionId, spaceId);
      const { summary, sections, revision } = input;
      const written = await worklines.writeContext(id, {
        ...(sections ? { sections, revision } : { summary: summary ?? '', revision }),
        ...(signal ? { signal } : {}),
        callerSessionId,
      });
      options.written(id, { summary: written.summary, revision: written.revision });
      if (!written.changed) return { revision: written.revision, changed: false };
      let openTasks: Awaited<ReturnType<typeof openSpaceTasks>> = [];
      try {
        openTasks = await openSpaceTasks(options.assignments, id);
      } catch (error) {
        options.logger?.warn(
          { spaceId: id, error: error instanceof Error ? error.message : String(error) },
          'Failed to list open tasks after writing space context; returning written revision',
        );
      }
      const hint = resolvePostWriteContextHint(openTasks.length > 0, written.summary ?? summary ?? '', () =>
        options.onHighWaterContextWritten?.(id),
      );
      return hint
        ? {
            revision: written.revision,
            changed: true,
            openTasks,
            hint,
          }
        : { revision: written.revision, changed: true, openTasks };
    },
  };
}

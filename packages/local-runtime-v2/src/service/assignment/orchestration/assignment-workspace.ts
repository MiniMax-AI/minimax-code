import { parseSshProjectReference } from '../remote/remote-path.js';
import {
  remoteApprovalKeyForSession,
  requireRemoteCoordinator,
} from '../remote/remote-assignment-helpers.js';
import { checkHandoffDirectory } from '../external/handoff.js';
import type { TakenOver } from '../state/origin-routing.js';
import path from 'node:path';
import { resolveAssignmentTaskSession } from '../boundary/index.js';
import { validateCreateInput } from '../task-input.js';
import { coded } from '../state/assignment-refusals.js';
import type { ConversationModelSelection } from '@mavis/conversation-contract';
import { createBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { assignmentSpaceNotFound, assignmentSpaceRequired } from '../../coordinator-text/index.js';
import { type SessionAssignment, type SessionRecord } from '../../session-system/index.js';
import type { AssignmentAccepted, AssignmentCreateInput, AssignmentOptions } from '../contracts.js';
import {
  approvalKeyOf,
  containingProject,
  releaseExecutionLocation,
  enterTaskSubPath,
  resolveTaskExecutionLocation,
  collectRegisteredProjectDirs,
  defaultProjectOf,
  executionLocationLabel,
  listWorkspaceProjects,
  projectDirectoryOf,
  resolveRegisteredProjectTarget,
  type ProjectTarget,
} from './execution-location.js';

export class AssignmentWorkspace {
  constructor(
    private readonly options: Pick<
      AssignmentOptions,
      | 'agents'
      | 'tasks'
      | 'conversation'
      | 'internalDirectories'
      | 'logger'
      | 'nowMs'
      | 'projects'
      | 'records'
      | 'remote'
      | 'externalHarness'
      | 'sessions'
      | 'workingDirectory'
      | 'worklines'
    >,
  ) {}

  async requireSession(id: string): Promise<SessionRecord> {
    if (this.options.worklines.isDeletedSpaceTask?.(id)) {
      throw new Error(`Session is missing or archived: ${id}`);
    }
    const session = await resolveAssignmentTaskSession(this.options, id);
    if (!session || session.archived) throw new Error(`Session is missing or archived: ${id}`);
    return session;
  }

  /** The project an assignment tool dispatches into, by its own name and arguments. */
  async resolveAssignmentProject(
    callerSessionId: string,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<string | undefined> {
    if (toolName === 'assignment_create') {
      const project = Reflect.get(args, 'project');
      if (project !== undefined && typeof project !== 'string') throw new Error('Invalid project');
      if (parseSshProjectReference(project)) {
        return requireRemoteCoordinator(this.options.remote).resolveApprovalProject(project!);
      }
      const target = await this.executionProject(project);
      return target?.projectDir ?? 'default';
    }
    return toolName === 'assignment_send' ? this.sendProject(callerSessionId, args) : undefined;
  }

  private async sendProject(callerSessionId: string, args: object): Promise<string | undefined> {
    const id = Reflect.get(args, 'session_id');
    if (id === 'me' || id === callerSessionId) return undefined;
    if (typeof id !== 'string') throw new Error('session_id is required');
    const remoteKey = await remoteApprovalKeyForSession(this.options, id);
    if (remoteKey) return remoteKey;
    const target = await this.requireSession(id);
    if (target.isDefaultWorkspace) return 'default';
    if (target.projectWorkspaceDir)
      return approvalKeyOf(target.projectWorkspaceDir, await this.candidateProjectDirs());
    const dir = target.runLocation?.parentRepoDir ?? target.workspaceDir;
    // The same scope its create was approved under: the project containing the task.
    return (await containingProject(await this.candidateProjectDirs(), dir))?.projectDir ?? dir;
  }

  projects() {
    return listWorkspaceProjects(this.options.projects);
  }

  async candidateProjectDirs(): Promise<string[]> {
    return [...(await collectRegisteredProjectDirs(this.options)).keys()];
  }

  project(project: string): Promise<ProjectTarget> {
    return resolveRegisteredProjectTarget(this.options, project);
  }

  /** Creates the task conversation; the caller cleans up on failure. */
  async recordSession(
    input: AssignmentCreateInput,
    sessionId: string,
    location: Awaited<ReturnType<AssignmentWorkspace['executionLocation']>>,
    model: ConversationModelSelection | undefined,
  ): Promise<SessionRecord> {
    const { project, workspaceDir, runLocation } = location;
    return this.options.records.createSession({
      sessionId,
      agentName: await this.options.agents.taskAgent(input.agent),
      workspaceDir,
      // The space directory is allocated here, not by the caller: keep its identity.
      isDefaultWorkspace: !project,
      preserveDefaultWorkspaceIdentity: true,
      // The task may run in a directory inside the Project: record the Project itself so
      // that directory is never registered as a Project of its own.
      ...(project ? { projectWorkspaceDir: project.projectRoot ?? project.projectDir } : {}),
      ...(runLocation ? { runLocation, appMode: 'coding' as const } : {}),
      title: input.title,
      sessionKind: 'conversation',
      parentSessionId: null,
      // The task graph owns the assigner link; a Session-only reader (the TUI's
      // delegation view) has no other way back to the coordinator that owns this
      // task, so the dispatch records it on the Session record too.
      purpose: createBunnyAssignmentPurpose(input.callerSessionId),
      visibility: project ? 'visible' : 'hidden',
      ...(model ? { model } : {}),
    });
  }

  /**
   * Every task names its space (id or exact name), which must exist; a successor that names none
   * keeps its original's. The space the user has open never decides it (R3.6).
   */
  async routeSpace(named: string | undefined): Promise<string> {
    const spaces = await this.options.worklines.list();
    const wanted = named?.trim();
    if (!wanted)
      throw Object.assign(new Error(assignmentSpaceRequired(spaces)), {
        code: 'ASSIGNMENT_SPACE_REQUIRED',
      });
    const match =
      spaces.find((item) => item.id === wanted) ?? spaces.find((item) => item.name === wanted);
    if (!match)
      throw Object.assign(new Error(assignmentSpaceNotFound(wanted, spaces)), {
        code: 'ASSIGNMENT_INVALID_SPACE',
      });
    return match.id;
  }

  /**
   * Where a new task runs. A task that names a project works in the project and leaves
   * `artifacts/<sid8>-<slug>.link.json` pointing at it; a task that names none works in the
   * directory this Runtime was started in, and only a Runtime without a working directory of
   * its own falls back to `artifacts/<sid8>-<slug>/` of its space. The claim lists what this
   * call created, for a failed create to give back.
   */
  async executionLocation(
    input: AssignmentCreateInput,
    spaceId: string,
    sessionId: string,
    original?: TakenOver,
  ) {
    const project = await this.executionProject(input.project);
    if (original?.assignment.external && project && !input.worktree)
      await checkHandoffDirectory(this.options, original, project.directory);
    return resolveTaskExecutionLocation({
      input,
      spaceDir: this.options.worklines.directory(spaceId),
      sessionId,
      project,
      nowMs: this.options.nowMs,
    });
  }

  executionProject(reference: string | undefined): Promise<ProjectTarget | undefined> {
    const normalized = reference?.trim();
    if (normalized === 'default') return Promise.resolve(undefined);
    return normalized === undefined ? this.defaultProject() : this.project(normalized);
  }

  private defaultProject(): Promise<ProjectTarget | undefined> {
    return defaultProjectOf(
      this.options.workingDirectory?.(),
      this.options.internalDirectories?.(),
    );
  }

  /**
   * A worktree is made at the repository root; a task asked to run in a directory
   * inside the repository then starts at the same directory inside its worktree.
   * The project and the worktree stay recorded under the repository root. The
   * worktree checks out HEAD, so a directory that exists only in uncommitted work
   * is absent there: the task then starts at the worktree root and is told why.
   */
  async enterSubPath(
    session: SessionRecord,
    subPath: string | undefined,
  ): Promise<{ session: SessionRecord; hint?: string }> {
    return enterTaskSubPath(this.options.sessions, session, subPath);
  }

  async cleanupFailedCreate(
    sessionId: string | undefined,
    claim: Parameters<typeof releaseExecutionLocation>[0],
  ): Promise<void> {
    try {
      if (sessionId) await this.options.conversation.lifecycle.deleteSession(sessionId);
    } finally {
      await releaseExecutionLocation(claim, this.options.logger);
    }
  }

  async replay(input: AssignmentCreateInput): Promise<AssignmentAccepted | undefined> {
    validateCreateInput(input); // a malformed retry is refused, not replayed
    if (!input.requestId) return undefined;
    const [task] = await this.options.tasks.list({
      request: { assignerSessionId: input.callerSessionId, requestId: input.requestId },
    });
    if (task?.assignment.dispatchState === 'dispatch_failed') {
      throw coded(
        'SSH 任务此前派发失败，请使用新的请求 ID 重新派发。',
        'ASSIGNMENT_DISPATCH_FAILED',
      );
    }
    const session =
      task && (await resolveAssignmentTaskSession(this.options, task.sessionId, task.assignment));
    return session ? this.accepted(session, task.assignment, true) : undefined;
  }

  async accepted(
    session: SessionRecord,
    assignment: SessionAssignment,
    reused: boolean,
  ): Promise<AssignmentAccepted> {
    const id = this.options.worklines.sessionSpace(session.sessionId);
    const space = id && (await this.options.worklines.list()).find((item) => item.id === id);
    const label = executionLocationLabel(session);
    const projectDir = projectDirectoryOf(session);
    return {
      // A task whose space was deleted since it was dispatched belongs to none.
      ...(id ? { space: { id, name: space ? space.name : id } } : {}),
      executionLocation: { directory: session.workspaceDir, label },
      sessionId: session.sessionId,
      title: session.title ?? '',
      projectDir,
      projectName: session.isDefaultWorkspace
        ? 'default'
        : path.basename(projectDirectoryOf(session)),
      worklineId: this.options.worklines.sessionSpace(session.sessionId),
      ...(assignment.pendingStart ? { queued: true } : {}),
      agentName: session.agentName,
      status: 'accepted',
      reused,
      reportBack: assignment.reportBack === true,
      ...this.remoteExecutionLocation(session, assignment, projectDir),
    };
  }

  private remoteExecutionLocation(
    session: SessionRecord,
    assignment: SessionAssignment,
    projectDir: string,
  ): Pick<AssignmentAccepted, 'run_location'> {
    const runtimeId = assignment.executorRuntimeId;
    if (!runtimeId || runtimeId === 'local') return {};
    const runtime = this.options.remote?.facts.getRuntimeMeta(runtimeId);
    return {
      run_location: {
        runtime_id: runtimeId,
        host: runtime?.host ?? runtimeId,
        project_dir: projectDir,
        workspace_dir: session.workspaceDir,
      },
    };
  }
}

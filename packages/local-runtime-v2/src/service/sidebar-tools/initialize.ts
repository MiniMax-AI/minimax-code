import type { LocalSidebarToolsAdapter } from '@mavis/agent-tools';
import { and, eq } from 'drizzle-orm';

import { projects } from '../../infra/db/schema/projects.js';
import {
  initializeSidebarSections,
  isSshOwnedKey,
  projectKey,
  type SidebarSectionsPinPort,
  type SidebarSectionsService,
} from '../sidebar-sections/index.js';
import type {
  SidebarToolsAgentPorts,
  SidebarToolsAgentsPort,
  SidebarToolsApplicationPorts,
  SidebarToolsApplications,
  SidebarToolsHostPorts,
  SidebarToolsOwnerOptions,
  SidebarToolsServiceOptions,
} from './contracts.js';
import { SidebarToolsService } from './sidebar-tools-service.js';

/**
 * One sidebar owner shared by the Runtime; the Electron host asks it for a tool
 * adapter bound to its own busy state and event publisher. The owner also owns
 * the sections service, which the sidebar UI drives over HTTP and the
 * `sidebar.section` tools drive through the same adapter — one copy, one write
 * lane.
 *
 * @internal Exported only for focused tests.
 */
export function createSidebarToolsOwner(options: SidebarToolsOwnerOptions): {
  createToolAdapter(host: SidebarToolsHostPorts): LocalSidebarToolsAdapter;
  readonly sections: SidebarSectionsService;
} {
  const sections =
    options.sections ??
    initializeSidebarSections({
      db: options.db,
      pins: sectionPinPort(options),
      ...(options.metrics ? { metrics: options.metrics } : {}),
    });
  // The host ports (the event publisher) are bound per adapter, not here.
  const resolved: Omit<SidebarToolsServiceOptions, keyof SidebarToolsHostPorts> = {
    ...options,
    sections,
  };
  return {
    sections,
    createToolAdapter: (host) =>
      new SidebarToolsService({ ...resolved, ...host } as SidebarToolsServiceOptions),
  };
}

export type SidebarToolsOwner = ReturnType<typeof createSidebarToolsOwner>;

/**
 * 置顶 state for the sections service. Moving an item into a section has to
 * unpin it first, and the pin itself lives in the Application use cases the
 * sidebar already drives.
 *
 * An SSH project's pin lives in Desktop Main, not in this Runtime's projects. The
 * sidebar releases it before it asks for the move, so there is nothing to release here.
 */
function sectionPinPort(options: SidebarToolsOwnerOptions): SidebarSectionsPinPort {
  return {
    isPinned: async (target) => {
      if ('sessionId' in target) {
        const pinned = await options.applications.getPinnedItemsOrder();
        return pinned.items?.some((item) => item.session?.sessionId === target.sessionId) === true;
      }
      return (await pinnedProjectIds(options, target.projectKey)).length > 0;
    },
    releasePin: async (target) => {
      try {
        if ('sessionId' in target) {
          await options.applications.pinSession({ sessionId: target.sessionId, pinned: false });
        } else {
          for (const projectId of await pinnedProjectIds(options, target.projectKey)) {
            await options.applications.setProjectPinned({
              project: { projectId },
              pinned: false,
            });
          }
        }
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * `target.projectKey` is case-folded on Windows (`desktopProjectWorkspaceGroupKey`),
 * while `local_runtime_projects.workspace_dir` keeps disk casing; match pinned rows
 * through `projectKey` instead of passing the folded key to `projects.resolve`.
 */
async function pinnedProjectIds(
  options: Pick<SidebarToolsOwnerOptions, 'applications' | 'db'>,
  targetProjectKey: string,
): Promise<number[]> {
  if (isSshOwnedKey(targetProjectKey)) return [];
  const ids = new Set<number>();
  const pinned = await options.applications.getPinnedItemsOrder();
  for (const item of pinned.items ?? []) {
    const id = matchingOrderProjectId(item.desktopProject, targetProjectKey);
    if (id !== undefined) ids.add(id);
  }
  const rows = options.db
    .select({ projectId: projects.projectId, workspaceDir: projects.workspaceDir })
    .from(projects)
    .where(
      and(eq(projects.projectKind, 'workspace'), eq(projects.hidden, 0), eq(projects.pinned, 1)),
    )
    .all();
  for (const row of rows) {
    if (row.workspaceDir && projectKey(row.workspaceDir) === targetProjectKey) {
      ids.add(row.projectId);
    }
  }
  return [...ids];
}

function matchingOrderProjectId(
  desktop: { projectId?: number; workspaceDir?: string; state?: { hidden?: boolean } } | undefined,
  targetProjectKey: string,
): number | undefined {
  if (!desktop?.workspaceDir || desktop.state?.hidden === true) return undefined;
  return projectKey(desktop.workspaceDir) === targetProjectKey ? desktop.projectId : undefined;
}

/**
 * The owner the Runtime composes: the sidebar UI and the Agent's `sidebar.*`
 * tools drive the same capabilities through it, and a v1 host may bind it.
 */
export function createRuntimeSidebarToolsOwner(input: {
  readonly db: SidebarToolsOwnerOptions['db'];
  readonly applications: SidebarToolsApplicationPorts;
  readonly agentService: SidebarToolsAgentPorts;
  readonly projects: SidebarToolsOwnerOptions['projects'];
  readonly listBunnySshProjects?: SidebarToolsOwnerOptions['listBunnySshProjects'];
  readonly isSessionBusy: (sessionId: string) => boolean;
  readonly bunnyCreatedSessionIds?: SidebarToolsOwnerOptions['bunnyCreatedSessionIds'];
  readonly metrics?: SidebarToolsOwnerOptions['metrics'];
  readonly bind?: (owner: SidebarToolsOwner) => void;
}): SidebarToolsOwner {
  const owner = createSidebarToolsOwner({
    db: input.db,
    ...(input.metrics ? { metrics: input.metrics } : {}),
    applications: sidebarToolsApplications(input.applications),
    agents: sidebarToolsAgents(input.agentService),
    projects: input.projects,
    archiveSession: (sessionId) =>
      input.applications.session.lifecycle.archiveSessionById(sessionId),
    ...(input.listBunnySshProjects ? { listBunnySshProjects: input.listBunnySshProjects } : {}),
    isSessionBusy: input.isSessionBusy,
    ...(input.bunnyCreatedSessionIds
      ? { bunnyCreatedSessionIds: input.bunnyCreatedSessionIds }
      : {}),
  });
  input.bind?.(owner);
  return owner;
}

/**
 * The Agent surface-flag read the pin rule needs, from the Agent service the
 * Runtime already owns.
 *
 * The name resolves to its exact storage owner first, so `mavis`, the legacy
 * `main` and an `agent:<name>` ref all reach the same row, and the flag comes
 * from the same `getPersistedOwner` view the Agent list route serves. An
 * unknown name fails here with the Agent service's own `AGENT_NOT_FOUND`,
 * which the tool already reports as `NOT_FOUND`.
 */
function sidebarToolsAgents(agentService: SidebarToolsAgentPorts): SidebarToolsAgentsPort {
  return {
    showInAgentList: async (name) =>
      (await agentService.getPersistedOwner(await agentService.requireExactAgentKey(name)))
        ?.showInAgentList,
  };
}

/** Adapts the Application use cases, which take a transport context, to the tool port. */
function sidebarToolsApplications(
  applications: SidebarToolsApplicationPorts,
): SidebarToolsApplications {
  return {
    listProjects: (req) => applications.project.listProjects({}, req),
    getSidebarSessionTree: (req) => applications.session.query.getSidebarSessionTree({}, req),
    getPinnedItemsOrder: () => applications.pin.getPinnedItemsOrder({}, {}),
    pinAgent: (req) => applications.pin.pinAgent({}, req),
    pinSession: (req) => applications.pin.pinSession({}, req),
    setProjectPinned: (req) => applications.project.setProjectPinned({}, req),
  };
}

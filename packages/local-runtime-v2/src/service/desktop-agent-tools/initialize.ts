import { AgentFavorites } from '../agent/index.js';
import { reviewProjectName } from '../content-safety/index.js';
import type { ContentSafetyReviewPort } from '../content-safety/index.js';
import { createRuntimeSidebarToolsOwner, type SidebarToolsOwner } from '../sidebar-tools/index.js';
import { createRuntimeUiRequestBroker, type UiRequestBroker } from '../ui-request/index.js';
import { DesktopAppToolsService } from './app-tools-service.js';
import type {
  DesktopAgentToolApplicationPorts,
  DesktopAgentToolsApplications,
  DesktopAgentToolsOwner,
  DesktopAgentToolsOwnerOptions,
  DesktopToolOwnerRuntimeSources,
} from './contracts.js';
import { DesktopSessionToolsService } from './session-tools-service.js';
import { DesktopSidebarManageService } from './sidebar-manage-service.js';

/**
 * One owner shared by the Runtime: the Electron host asks it for the three
 * tool adapters bound to its own event publisher. The sidebar UI and the
 * Agent's tools drive the same capabilities through it.
 */
function createDesktopAgentToolsOwner(
  options: DesktopAgentToolsOwnerOptions,
): DesktopAgentToolsOwner {
  return {
    createAdapters: (host) => {
      const serviceOptions = { ...options, ...host };
      return {
        sidebarManage: new DesktopSidebarManageService(serviceOptions),
        sessionManage: new DesktopSessionToolsService(serviceOptions),
        appManage: new DesktopAppToolsService(serviceOptions),
      };
    },
  };
}

/** The owner the Runtime composes; a v1 host may bind it. */
function createRuntimeDesktopAgentToolsOwner(input: {
  readonly applications: DesktopAgentToolsApplications;
  readonly projects: DesktopAgentToolsOwnerOptions['projects'];
  readonly sessions?: DesktopAgentToolsOwnerOptions['sessions'];
  readonly reviewContent: ContentSafetyReviewPort;
  readonly subscribeGlobalEvents: DesktopAgentToolsOwnerOptions['subscribeGlobalEvents'];
  readonly logger?: DesktopAgentToolsOwnerOptions['logger'];
  readonly bind?: (owner: DesktopAgentToolsOwner) => void;
}): DesktopAgentToolsOwner {
  const owner = createDesktopAgentToolsOwner({
    applications: input.applications,
    projects: input.projects,
    ...(input.sessions ? { sessions: input.sessions } : {}),
    reviewProjectName: (name) => reviewProjectName(input.reviewContent, name),
    subscribeGlobalEvents: input.subscribeGlobalEvents,
    ...(input.logger ? { logger: input.logger } : {}),
  });
  input.bind?.(owner);
  return owner;
}

/**
 * The owners the sidebar tools, the later desktop tools and the UI request
 * broker share, assembled here so the Runtime's own composition file stays a
 * list of values to hand over. Agent favourites come back out because the
 * Runtime also exposes them on its own service surface.
 */
export function composeDesktopToolOwners(sources: DesktopToolOwnerRuntimeSources): {
  agentFavorites: AgentFavorites;
  sidebarTools: SidebarToolsOwner;
  desktopAgentTools: DesktopAgentToolsOwner;
  uiRequestBroker: UiRequestBroker;
} {
  const { options, writeGlobalEvent, productionSessionComposition } = sources.prepared;
  const agentFavorites = new AgentFavorites(options.db, options.agentService);
  return {
    agentFavorites,
    sidebarTools: createRuntimeSidebarToolsOwner({
      db: options.db,
      ...(options.metrics ? { metrics: options.metrics } : {}),
      applications: sources.owners.applications,
      agentService: options.agentService,
      projects: productionSessionComposition.sessionSystem.projects.service,
      ...(sources.listBunnySshProjects
        ? { listBunnySshProjects: sources.listBunnySshProjects }
        : {}),
      isSessionBusy: (sessionId) => productionSessionComposition.goal.isSessionBusy(sessionId),
      bunnyCreatedSessionIds: () =>
        productionSessionComposition.sessionSystem.repositories.assignmentTasks.bunnyCreatedSessionIds(),
      bind: (owner) => sources.compatibility.sidebarTools?.bind(owner),
    }),
    desktopAgentTools: createRuntimeDesktopAgentToolsOwner({
      applications: desktopAgentToolApplications(
        sources.owners.applications,
        sources.application.plugins,
        sources.application.skills,
      ),
      projects: productionSessionComposition.sessionSystem.projects.service,
      ...((productionSessionComposition.sessionSystem.sessions?.repository ??
      productionSessionComposition.sessionSystem.repositories.sessions)
        ? {
            sessions:
              productionSessionComposition.sessionSystem.sessions?.repository ??
              productionSessionComposition.sessionSystem.repositories.sessions,
          }
        : {}),
      reviewContent: sources.safety.review,
      subscribeGlobalEvents: (subscriber) => options.eventBus.subscribe({ next: subscriber }),
      ...(options.logger ? { logger: options.logger } : {}),
      bind: (owner) => sources.compatibility.desktopAgentTools?.bind(owner),
    }),
    uiRequestBroker: createRuntimeUiRequestBroker({
      publishGlobalEvent: writeGlobalEvent,
      bind: (broker) => sources.compatibility.uiRequests?.bind(broker),
    }),
  };
}

/** Adapts the Application use cases, which take a transport context, to the tool ports. */
function desktopAgentToolApplications(
  applications: DesktopAgentToolApplicationPorts,
  plugins: DesktopAgentToolsApplications['plugins'],
  skills: DesktopAgentToolsApplications['skills'],
): DesktopAgentToolsApplications {
  return {
    project: {
      createProject: (req) => applications.project.createProject({}, req),
      updateProject: (req) => applications.project.updateProject({}, req),
      setProjectHidden: (req) => applications.project.setProjectHidden({}, req),
      putProjectsOrder: (req) => applications.project.putProjectsOrder({}, req),
    },
    pin: {
      putPinnedItemsOrder: (req) => applications.pin.putPinnedItemsOrder({}, req),
    },
    conversation: {
      getSessionForkOptions: (req) =>
        applications.session.conversationMutation.getSessionForkOptions({}, req),
      forkSession: (req) => applications.session.conversationMutation.forkSession({}, req),
    },
    plugins,
    skills,
  };
}

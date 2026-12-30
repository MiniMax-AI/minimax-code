import type {
  CreateProjectReq,
  ForkSessionReq,
  ForkSessionResp,
  GetSessionForkOptionsReq,
  GetSessionForkOptionsResp,
  ListInstalledPluginsReq,
  ListInstalledPluginsResp,
  MutatePluginReq,
  MutatePluginResp,
  ProjectMutationResp,
  PutPinnedItemsOrderReq,
  PutPinnedItemsOrderResp,
  PutProjectsOrderReq,
  SetProjectHiddenReq,
  SkillInfo,
  UpdateProjectReq,
} from '@mavis/protocol/local';
import type {
  LocalSkillListInput,
  LocalSkillRequestInput,
} from '@mavis/shared/local-runtime-skills';
import type {
  LocalAppManageAdapter,
  LocalSessionManageAdapter,
  LocalSidebarManageAdapter,
} from '@mavis/agent-tools';
import type { GlobalEvent, GlobalEventPublisher } from '@mavis/shared/global-events';
import type { ContentSafetyReviewPort, ProjectNameVerdict } from '../content-safety/index.js';
import type { AppDb } from '../../infra/db/client.js';
import type { EventBusClient } from '../../infra/event-bus/index.js';
import type { LocalAgentService } from '../agent/index.js';
import type { ProjectService, SessionRecord } from '../session-system/index.js';
import type {
  SidebarToolsApplicationPorts,
  SidebarToolsOwner,
  SidebarToolsOwnerOptions,
} from '../sidebar-tools/index.js';
import type { SidebarSectionsMetrics } from '../sidebar-sections/index.js';
import type { UiRequestBroker } from '../ui-request/index.js';

/**
 * The Application calls the desktop Agent tools need, declared as ports so
 * `service/` stays below `application/`. Each one already serves a product
 * surface; the tools add no new behaviour.
 */
export interface DesktopAgentToolsApplications {
  readonly project: {
    createProject(req: CreateProjectReq): Promise<ProjectMutationResp>;
    updateProject(req: UpdateProjectReq): Promise<ProjectMutationResp>;
    setProjectHidden(req: SetProjectHiddenReq): Promise<ProjectMutationResp>;
    putProjectsOrder(req: PutProjectsOrderReq): Promise<unknown>;
  };
  readonly pin: {
    putPinnedItemsOrder(req: PutPinnedItemsOrderReq): Promise<PutPinnedItemsOrderResp>;
  };
  readonly conversation: {
    getSessionForkOptions(req: GetSessionForkOptionsReq): Promise<GetSessionForkOptionsResp>;
    forkSession(req: ForkSessionReq): Promise<ForkSessionResp>;
  };
  readonly plugins: {
    listInstalledPlugins(req: ListInstalledPluginsReq): Promise<ListInstalledPluginsResp>;
    enablePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    disablePlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
    uninstallPlugin(req: MutatePluginReq): Promise<MutatePluginResp>;
  };
  readonly skills: {
    listSkills(input: LocalSkillListInput): Promise<{
      skills: SkillInfo[];
      hasMore: boolean;
      nextCursor?: string;
    }>;
    getSkill?(
      input: LocalSkillRequestInput,
      options?: { includeBody?: boolean },
    ): Promise<{ skill: SkillInfo; content?: string } | undefined>;
    setSkillEnabled(
      input: LocalSkillRequestInput,
      enabled: boolean,
    ): Promise<{ ok: true; name: string; enabled: boolean; locationUri?: string } | undefined>;
  };
}

/** What the Runtime owns; the same for every host. */
export interface DesktopAgentToolsOwnerOptions {
  readonly applications: DesktopAgentToolsApplications;
  /**
   * Project lookup, so a rename or a removal can tell the bucket of chats that
   * are in no project from a project the user created. That bucket is the row
   * `project_list` marks `is_default`.
   */
  readonly projects: Pick<ProjectService, 'resolve'>;
  /** Session lookup, so skill tools resolve the caller conversation's workspace and agent scope. */
  readonly sessions?: {
    get(sessionId: string): Promise<Pick<SessionRecord, 'workspaceDir' | 'agentName'> | undefined>;
  };
  /**
   * Content review for a project name the Agent writes. Only an explicit allow
   * is written; the caller maps the other two verdicts to their error codes.
   */
  readonly reviewProjectName: (name: string) => Promise<ProjectNameVerdict>;
  /** Live global event stream, used by `session_wait`. */
  readonly subscribeGlobalEvents: (subscriber: (event: GlobalEvent) => void) => () => void;
  /** Runtime log; a committed write whose refresh hint failed is recorded here. */
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void };
}

/** What only the host can answer: how to publish a committed change. */
export interface DesktopAgentToolsHostPorts {
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly newRequestId?: () => string;
}

export type DesktopAgentToolsServiceOptions = DesktopAgentToolsOwnerOptions &
  DesktopAgentToolsHostPorts;

/** What the host holds: the adapters it asks for, bound to its own publisher. */
export interface DesktopAgentToolsOwner {
  createAdapters(host: DesktopAgentToolsHostPorts): {
    sidebarManage: LocalSidebarManageAdapter;
    sessionManage: LocalSessionManageAdapter;
    appManage: LocalAppManageAdapter;
  };
}

/**
 * The Application use cases behind the desktop tool calls, as the Runtime
 * composes them. Declared with an `unknown` context parameter so the concrete
 * `ApplicationContext` stays assignable; every call passes an empty context
 * because these use cases read no request-scoped state.
 */
export interface DesktopAgentToolApplicationPorts {
  readonly project: {
    createProject(context: unknown, req: CreateProjectReq): Promise<ProjectMutationResp>;
    updateProject(context: unknown, req: UpdateProjectReq): Promise<ProjectMutationResp>;
    setProjectHidden(context: unknown, req: SetProjectHiddenReq): Promise<ProjectMutationResp>;
    putProjectsOrder(context: unknown, req: PutProjectsOrderReq): Promise<unknown>;
  };
  readonly pin: {
    putPinnedItemsOrder(
      context: unknown,
      req: PutPinnedItemsOrderReq,
    ): Promise<PutPinnedItemsOrderResp>;
  };
  readonly session: {
    readonly conversationMutation: {
      getSessionForkOptions(
        context: unknown,
        req: GetSessionForkOptionsReq,
      ): Promise<GetSessionForkOptionsResp>;
      forkSession(context: unknown, req: ForkSessionReq): Promise<ForkSessionResp>;
    };
  };
}

/** The v1 host seams each owner is handed to, when that host has one. */
interface DesktopToolOwnerBindPorts {
  readonly sidebarTools?: { bind(owner: SidebarToolsOwner | undefined): void };
  readonly desktopAgentTools?: { bind(owner: DesktopAgentToolsOwner | undefined): void };
  readonly uiRequests?: { bind(broker: UiRequestBroker | undefined): void };
}

/** The Agent reads `AgentFavorites` and the sidebar pin rule need; the Runtime already owns the service. */
type DesktopToolOwnerAgentPorts = Pick<
  LocalAgentService,
  | 'getPersistedOwner'
  | 'requireExactAgentKey'
  | 'resolveAgentExecutionTarget'
  | 'resolveAgentWriteTarget'
>;

/**
 * The Runtime values `composeDesktopToolOwners` reads, narrowed to exactly the
 * fields it needs. Declared structurally so the Runtime's composition file
 * hands over what it already has instead of assembling these owners itself.
 */
export interface DesktopToolOwnerRuntimeSources {
  readonly listBunnySshProjects?: (
    callerSessionId?: string,
  ) => Promise<readonly import('@mavis/agent-tools').LocalSidebarSshProjectView[] | undefined>;
  readonly prepared: {
    readonly options: {
      readonly db: AppDb;
      readonly agentService: DesktopToolOwnerAgentPorts;
      readonly eventBus: Pick<EventBusClient<GlobalEvent>, 'subscribe'>;
      readonly logger?: DesktopAgentToolsOwnerOptions['logger'];
      /** Import counter sink for the sidebar sections one-time migration. */
      readonly metrics?: SidebarSectionsMetrics;
    };
    readonly writeGlobalEvent: GlobalEventPublisher;
    readonly productionSessionComposition: {
      readonly sessionSystem: {
        readonly projects: { readonly service: SidebarToolsOwnerOptions['projects'] };
        readonly sessions?: { readonly repository?: DesktopAgentToolsOwnerOptions['sessions'] };
        readonly repositories: {
          readonly sessions?: DesktopAgentToolsOwnerOptions['sessions'];
          readonly assignmentTasks: { bunnyCreatedSessionIds(): readonly string[] };
        };
      };
      readonly goal: { isSessionBusy(sessionId: string): boolean };
    };
  };
  /** One Application object serves both the sidebar tools and the later ones. */
  readonly owners: {
    readonly applications: SidebarToolsApplicationPorts & DesktopAgentToolApplicationPorts;
  };
  /** The Application object whose plugins and skills the desktop tools register. */
  readonly application: {
    readonly plugins: DesktopAgentToolsApplications['plugins'];
    readonly skills: DesktopAgentToolsApplications['skills'];
  };
  /** The Runtime's content safety owner; its review port checks the project name writes. */
  readonly safety: { readonly review: ContentSafetyReviewPort };
  readonly compatibility: DesktopToolOwnerBindPorts;
}

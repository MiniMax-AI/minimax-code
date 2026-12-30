import type {
  GetPinnedItemsOrderResp,
  GetSidebarSessionTreeReq,
  GetSidebarSessionTreeResp,
  ListProjectsReq,
  ListProjectsResp,
  PinAgentReq,
  PinAgentResp,
  PinSessionReq,
  PinSessionResp,
  ProjectMutationResp,
  SetProjectPinnedReq,
} from '@mavis/protocol/local';

import type { AppDb } from '../../infra/db/client.js';
import type { GlobalEventPublisher } from '@mavis/shared/global-events';
import type { ProjectService } from '../session-system/index.js';
import type { SidebarSectionsMetrics, SidebarSectionsService } from '../sidebar-sections/index.js';

/** The Application calls the tools need, declared as a port so `service/` stays below `application/`. */
export interface SidebarToolsApplications {
  listProjects(req: ListProjectsReq): Promise<ListProjectsResp>;
  getSidebarSessionTree(req: GetSidebarSessionTreeReq): Promise<GetSidebarSessionTreeResp>;
  getPinnedItemsOrder(): Promise<GetPinnedItemsOrderResp>;
  pinAgent(req: PinAgentReq): Promise<PinAgentResp>;
  pinSession(req: PinSessionReq): Promise<PinSessionResp>;
  setProjectPinned(req: SetProjectPinnedReq): Promise<ProjectMutationResp>;
}

/**
 * The Application use cases behind those calls, as the Runtime composes them.
 * Declared as methods so the concrete `ApplicationContext` parameter stays
 * assignable; every call passes an empty context because these use cases read
 * no request-scoped state.
 */
export interface SidebarToolsApplicationPorts {
  readonly project: {
    listProjects(context: unknown, req: ListProjectsReq): Promise<ListProjectsResp>;
    setProjectPinned(context: unknown, req: SetProjectPinnedReq): Promise<ProjectMutationResp>;
  };
  readonly session: {
    readonly query: {
      getSidebarSessionTree(
        context: unknown,
        req: GetSidebarSessionTreeReq,
      ): Promise<GetSidebarSessionTreeResp>;
    };
    readonly lifecycle: {
      archiveSessionById(sessionId: string): Promise<void>;
    };
  };
  readonly pin: {
    getPinnedItemsOrder(context: unknown, req: object): Promise<GetPinnedItemsOrderResp>;
    pinAgent(context: unknown, req: PinAgentReq): Promise<PinAgentResp>;
    pinSession(context: unknown, req: PinSessionReq): Promise<PinSessionResp>;
  };
}

/**
 * The Agent reads the pin rule needs, narrowed to the two calls it makes.
 *
 * Declared structurally so this service never imports the Agent service: the
 * Runtime already owns one and hands it over at composition.
 */
export interface SidebarToolsAgentPorts {
  /** Resolves a request ref — a stable name, the legacy `main`, or `agent:<name>` — to its exact storage owner. */
  requireExactAgentKey(requestRef: string): Promise<string>;
  /** The persisted owner's view: the same projection the Agent list route serves. */
  getPersistedOwner(
    exactOwnerName: string,
  ): Promise<{ readonly showInAgentList?: boolean } | undefined>;
}

/** The one Agent fact the sidebar tools read, as a port so `service/` stays below `application/`. */
export interface SidebarToolsAgentsPort {
  /**
   * The Agent's `showInAgentList` — the switch the Agent management page filters
   * its list on — read from the Agent's current canonical `agent.md`, exactly as
   * the list route reads it.
   *
   * `undefined` when no Agent answers to that name, so the caller leaves the
   * `NOT_FOUND` the pin call already reports.
   */
  readonly showInAgentList: (name: string) => Promise<boolean | undefined>;
}

/** What the Runtime owns; the same for every host. */
export interface SidebarToolsOwnerOptions {
  /** Returns SSH projects appended to `project_list` only when Bunny calls with SSH enabled. */
  readonly listBunnySshProjects?: (
    callerSessionId?: string,
  ) => Promise<readonly import('@mavis/agent-tools').LocalSidebarSshProjectView[] | undefined>;
  readonly applications: SidebarToolsApplications;
  /** Agent lookup for the pin rule: only an Agent the management page lists may be pinned. */
  readonly agents: SidebarToolsAgentsPort;
  /**
   * The data directory's SQLite handle. The owner creates the sections service
   * from it, so the sidebar UI and the tools share one serialized write lane.
   */
  readonly db: AppDb;
  /** Import counter sink; absent → noop. */
  readonly metrics?: SidebarSectionsMetrics;
  /** Sections owner, when a host composed it itself instead of passing `db`. */
  readonly sections?: SidebarSectionsService;
  /** Project lookup and its root chats, for the archive tool. */
  readonly projects: Pick<ProjectService, 'resolve' | 'listRootSessionIds'>;
  readonly archiveSession: (sessionId: string) => Promise<void>;
  /** True while a Turn runs in the chat; archiving such a chat is skipped. */
  readonly isSessionBusy: (sessionId: string) => boolean;
  /**
   * Sessions Bunny dispatched, the same list the sidebar query hides by default; `project_list`
   * reports how many of a project's chats they are.
   */
  readonly bunnyCreatedSessionIds?: () => readonly string[];
}

/** What only the host can answer: how to publish a committed change. */
export interface SidebarToolsHostPorts {
  readonly publishGlobalEvent: GlobalEventPublisher;
}

/** The service always has a sections owner; the sidebar tools owner fills it in. */
export type SidebarToolsServiceOptions = SidebarToolsOwnerOptions &
  SidebarToolsHostPorts & { readonly sections: SidebarSectionsService };

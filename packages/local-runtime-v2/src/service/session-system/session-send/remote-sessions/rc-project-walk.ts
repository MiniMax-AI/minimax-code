import type { LocalMavisSessionInfo, RcSessionReader } from '@mavis/agent-tools/desktop';
import { CloudSessionReadError } from '@mavis/agent-tools/desktop';

import { logger } from '../../../../infra/logging/logger.js';
import { fromCloudReadError, remoteSessionError, type RemoteDevice } from './device-source.js';
import { sessionActivityMs } from './wire-mapping.js';

/** The only agent whose sessions a Remote Control device lists (its sidebar). */
const RC_AGENT = 'mavis';
/** Server requests one list page may make before it hands back a cursor. */
const MAX_PROJECT_REQUESTS_PER_PAGE = 10;
export const PROJECT_CURSOR_PREFIX = 'rcp1.';
/**
 * A first project request that fails like this means the device predates the
 * project list (the Remote Control UI falls back on 404 / 501 as well); its
 * sidebar list is read instead.
 */
const PROJECT_LIST_UNSUPPORTED_CODES = new Set([
  'RC_UNKNOWN_DOWNSTREAM_ERROR',
  'UNSUPPORTED_COMMAND',
]);

/**
 * Where an RC list resumes. Every boundary is the device's: `projects` is its
 * next-projects cursor, and `project` a project whose sessions continue from
 * the device's session cursor, followed by `projects` when set.
 */
export interface ProjectWalk {
  readonly projects?: string;
  readonly project?: {
    readonly workspaceDir?: string;
    readonly projectKey?: string;
    readonly sessionCursor: string;
  };
}

/** One binding request with the device source's error mapping; `undefined` is a 404. */
type RcBindingCall = <T>(
  device: RemoteDevice,
  read: (consumer: string, bindingId: number) => Promise<T>,
  signal?: AbortSignal,
  mapError?: (error: unknown) => unknown,
) => Promise<T | undefined>;

export interface ProjectWalkDeps {
  readonly call: RcBindingCall;
  readonly reader: Pick<RcSessionReader, 'listProjects' | 'listProjectSessions'>;
  readonly toSessions: (device: RemoteDevice, nodes: readonly unknown[]) => LocalMavisSessionInfo[];
}

interface WalkStep {
  readonly sessions: LocalMavisSessionInfo[];
  readonly next: ProjectWalk | undefined;
}

/** One list page's fixed inputs. */
interface WalkContext {
  readonly deps: ProjectWalkDeps;
  readonly device: RemoteDevice;
  readonly signal?: AbortSignal;
}

type ProjectPage = Awaited<ReturnType<RcSessionReader['listProjects']>>;

/** The device answered the first project request like a build without the project list. */
export class ProjectListUnsupported extends Error {
  constructor(readonly reason: string) {
    super('Remote Control device has no project list');
    this.name = 'ProjectListUnsupported';
  }
}

/**
 * One list page from the device's paged project list. Projects are read one at
 * a time with `session_limit` set to the room left on the page, and a project
 * with more sessions continues through its own session cursor, so the device
 * decides every page boundary; nothing is cut here.
 */
export async function listProjectWalk(
  deps: ProjectWalkDeps,
  request: {
    readonly device: RemoteDevice;
    readonly limit: number;
    readonly start: ProjectWalk;
    readonly signal?: AbortSignal;
  },
): Promise<{ sessions: LocalMavisSessionInfo[]; hasMore: boolean; nextCursor?: string }> {
  const { device, limit, start, signal } = request;
  const context: WalkContext = { deps, device, signal };
  const sessions: LocalMavisSessionInfo[] = [];
  let next: ProjectWalk | undefined = start;
  let requests = 0;
  while (next && sessions.length < limit && requests < MAX_PROJECT_REQUESTS_PER_PAGE) {
    const room = limit - sessions.length;
    const step: WalkStep = next.project
      ? await continueProject(context, { ...next, project: next.project }, room)
      : await readNextProject(context, next, room, requests === 0 && !start.projects);
    requests += 1;
    sessions.push(...step.sessions);
    next = step.next;
  }
  return finishPage(device, sessions, next, requests);
}

async function continueProject(
  context: WalkContext,
  walk: ProjectWalk & { readonly project: NonNullable<ProjectWalk['project']> },
  room: number,
): Promise<WalkStep> {
  const { deps, device, signal } = context;
  const { project } = walk;
  const identity = project.workspaceDir
    ? { workspaceDir: project.workspaceDir }
    : { projectKey: project.projectKey };
  const page = await deps.call(
    device,
    (consumer, bindingId) =>
      deps.reader.listProjectSessions(
        consumer,
        bindingId,
        { ...identity, agentName: RC_AGENT, limit: room, cursor: project.sessionCursor },
        signal,
      ),
    signal,
  );
  if (!page) throw staleProjectCursor();
  if (page.hasMore && page.nextCursor === project.sessionCursor) throw stalledPaging();
  const sessions = deps.toSessions(device, page.sessions);
  if (page.hasMore && page.nextCursor) {
    return { sessions, next: { ...walk, project: { ...project, sessionCursor: page.nextCursor } } };
  }
  return { sessions, next: walk.projects ? { projects: walk.projects } : undefined };
}

async function readNextProject(
  context: WalkContext,
  walk: ProjectWalk,
  room: number,
  first: boolean,
): Promise<WalkStep> {
  const { deps, device, signal } = context;
  const page = await deps.call(
    device,
    (consumer, bindingId) =>
      deps.reader.listProjects(
        consumer,
        bindingId,
        {
          agentName: RC_AGENT,
          limit: 1,
          sessionLimit: room,
          ...(walk.projects ? { cursor: walk.projects } : {}),
        },
        signal,
      ),
    signal,
    (error) => (first && projectListUnsupported(error)) || fromCloudReadError(error),
  );
  if (!page) throw first ? new ProjectListUnsupported('not_found') : staleProjectCursor();
  if (page.hasMore && page.nextCursor === walk.projects) throw stalledPaging();
  return collectProjects(context, page);
}

/** Sessions of one projects page, and where the list goes on after it. */
function collectProjects(context: WalkContext, page: ProjectPage): WalkStep {
  const after = page.hasMore ? page.nextCursor : undefined;
  const sessions: LocalMavisSessionInfo[] = [];
  let next: ProjectWalk | undefined = after ? { projects: after } : undefined;
  for (const [index, group] of page.projects.entries()) {
    sessions.push(...context.deps.toSessions(context.device, group.sessions));
    if (!group.hasMoreSessions || !group.nextSessionCursor) continue;
    // Only the last project of a page can continue; an earlier one would lose its rest.
    if (index !== page.projects.length - 1) throw invalidProjectPage();
    next = projectContinuation(group, group.nextSessionCursor, after);
  }
  return { sessions, next };
}

function projectContinuation(
  group: { workspaceDir?: string; projectKey?: string },
  sessionCursor: string,
  after: string | undefined,
): ProjectWalk {
  if (!group.workspaceDir && !group.projectKey) throw invalidProjectPage();
  return {
    ...(after ? { projects: after } : {}),
    project: {
      ...(group.workspaceDir ? { workspaceDir: group.workspaceDir } : {}),
      ...(group.projectKey ? { projectKey: group.projectKey } : {}),
      sessionCursor,
    },
  };
}

/** Projects page in the device's order; inside a page sessions go by activity, once each. */
function finishPage(
  device: RemoteDevice,
  sessions: LocalMavisSessionInfo[],
  next: ProjectWalk | undefined,
  requests: number,
) {
  const seen = new Set<string>();
  const items = sessions
    .sort((left, right) => sessionActivityMs(right) - sessionActivityMs(left))
    .filter((session) => {
      // toMavisSession only yields sessions that have an id.
      const id = session.sessionId ?? '';
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  logger.info(
    {
      source: 'rc',
      deviceId: device.deviceId,
      requests,
      returned: items.length,
      hasMore: Boolean(next),
    },
    'Remote Control project list page read',
  );
  return {
    sessions: items,
    hasMore: Boolean(next),
    ...(next ? { nextCursor: encodeProjectWalk(next) } : {}),
  };
}

function projectListUnsupported(error: unknown): ProjectListUnsupported | undefined {
  if (!(error instanceof CloudSessionReadError)) return undefined;
  if (error.status === 404 || error.status === 501) {
    return new ProjectListUnsupported(`http_${error.status}`);
  }
  const code = error.upstreamCode;
  return code && PROJECT_LIST_UNSUPPORTED_CODES.has(code)
    ? new ProjectListUnsupported(code.toLowerCase())
    : undefined;
}

function encodeProjectWalk(walk: ProjectWalk): string {
  const value = {
    ...(walk.projects ? { p: walk.projects } : {}),
    ...(walk.project
      ? { w: walk.project.workspaceDir, k: walk.project.projectKey, s: walk.project.sessionCursor }
      : {}),
  };
  return PROJECT_CURSOR_PREFIX + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeProjectWalk(cursor: string): ProjectWalk {
  const fields = readCursorFields(cursor);
  const { p: projects, w: workspaceDir, k: projectKey, s: sessionCursor } = fields;
  const hasProject = Boolean(workspaceDir || projectKey);
  if (Boolean(sessionCursor) !== hasProject) throw invalidCursor();
  if (!sessionCursor) {
    if (!projects) throw invalidCursor();
    return { projects };
  }
  return {
    ...(projects ? { projects } : {}),
    project: {
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(projectKey ? { projectKey } : {}),
      sessionCursor,
    },
  };
}

function readCursorFields(cursor: string): Partial<Record<'p' | 'w' | 'k' | 's', string>> {
  let value: unknown;
  try {
    value = JSON.parse(
      Buffer.from(cursor.slice(PROJECT_CURSOR_PREFIX.length), 'base64url').toString('utf8'),
    );
  } catch {
    throw invalidCursor();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidCursor();
  const fields: Partial<Record<'p' | 'w' | 'k' | 's', string>> = {};
  for (const key of ['p', 'w', 'k', 's'] as const) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry === undefined) continue;
    if (typeof entry !== 'string' || !entry) throw invalidCursor();
    fields[key] = entry;
  }
  return fields;
}

function invalidCursor(): Error {
  return remoteSessionError(
    400,
    'INVALID_CURSOR',
    'cursor is not from this device list; list again without cursor',
  );
}

function staleProjectCursor(): Error {
  return remoteSessionError(
    400,
    'INVALID_CURSOR',
    "cursor no longer matches this device's projects; list again without cursor",
  );
}

function stalledPaging(): Error {
  return remoteSessionError(
    502,
    'INVALID_REMOTE_RESPONSE',
    'The Remote Control device returned the same page cursor twice',
  );
}

function invalidProjectPage(): Error {
  return remoteSessionError(
    502,
    'INVALID_REMOTE_RESPONSE',
    'The Remote Control device returned a project page that cannot be continued',
  );
}

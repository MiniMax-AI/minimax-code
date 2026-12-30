import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import type { ExternalTaskMarks } from './wire.js';
import {
  artifactRoleContextFor,
  isAssignedByBunny,
  type ArtifactRoleContext,
  type RoleAsset,
  type SessionSystemOwner,
} from '../../service/session-system/index.js';

/** The paths and links one session delivered, in the order it first delivered them. */
export type DeliveredPaths = (sessionId: string) => readonly RoleAsset[];

/**
 * What decides the roles of one session's files in Bunny's work: Bunny's own conversation
 * delivers to the user, a task Bunny assigned takes its closure's roles and whatever Bunny
 * attached for the user. Any other session's files carry no role.
 *
 * @internal Exported only for focused tests.
 */
export async function bunnyArtifactRoleContext(
  delivered: DeliveredPaths,
  sessionSystem: Pick<SessionSystemOwner, 'repositories'> & {
    readonly artifactCatalog?: {
      readonly library: { sessionSpace(sessionId: string): string | undefined };
    };
  },
  sessionId: string,
  externalTaskMarks?: ExternalTaskMarks,
): Promise<ArtifactRoleContext | undefined> {
  const session = await sessionSystem.repositories.sessions.get(sessionId);
  if (!session) return undefined;
  if (isBunnyAgentName(session.agentName)) return { coordinator: true, attachedByBunny: [] };
  const local = await sessionSystem.repositories.assignmentTasks.get(sessionId);
  const assignment = local ?? externalTaskMarks?.([sessionId])?.get(sessionId);
  if (!assignment) {
    return sessionSystem.artifactCatalog?.library.sessionSpace(sessionId)
      ? { coordinator: true, attachedByBunny: [] }
      : undefined;
  }
  if (!isAssignedByBunny(assignment)) return undefined;
  const assets = delivered(sessionId);
  // An external coordinator's attachments belong to another Runtime, even for the same ID.
  const context = await artifactRoleContextFor(assignment.completion, assets, () =>
    local ? delivered(local.assignerSessionId) : [],
  );
  const taskDeclarations = new Map(
    assets.flatMap(({ path, role }) => (role ? [[path, role] as const] : [])),
  );
  return taskDeclarations.size ? { ...context, taskDeclarations } : context;
}

/** Binds the file lists' role reader once the assignment store exists. */
export function bindBunnyArtifactRoles(
  delivered: DeliveredPaths,
  sessionSystem: Pick<SessionSystemOwner, 'repositories' | 'artifactCatalog'>,
  externalTaskMarks?: ExternalTaskMarks,
): void {
  sessionSystem.artifactCatalog.roles.bind({
    context: (sessionId) =>
      bunnyArtifactRoleContext(delivered, sessionSystem, sessionId, externalTaskMarks),
  });
}

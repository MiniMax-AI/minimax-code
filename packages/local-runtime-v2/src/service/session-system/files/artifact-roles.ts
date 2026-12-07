import {
  declaredArtifactRole,
  type DeliverAssetRole,
  resolveArtifactRole,
  sameArtifactPath,
  type ArtifactRoleFacts,
  type ResolvedArtifactRole,
} from '@mavis/shared/asset-markup';

/** What decides one session's artifact roles beyond each artifact's own declaration. */
export interface ArtifactRoleContext {
  /** The session is Bunny's own conversation: what it shows the user is its delivery. */
  readonly coordinator?: true;
  /** The roles the task's closure recorded, when it recorded them. */
  readonly completion?: ArtifactRoleFacts['completion'];
  /** Paths and links Bunny attached for the user in its own conversation. */
  readonly attachedByBunny: readonly string[];
  readonly taskDeclarations?: ReadonlyMap<string, DeliverAssetRole>;
}

/** One file or link a session delivered, with the role its latest delivery declared. */
export interface RoleAsset {
  readonly path: string;
  readonly role?: DeliverAssetRole;
}

/** The closure of an assigned task, as far as roles are concerned. */
export interface RoleClosure {
  readonly deliverables?: readonly string[];
  readonly deliverablesNamed?: boolean;
}

/**
 * The role context of a task its coordinator assigned; the one rule for file lists and counts.
 *
 * A closure whose deliverables the coordinator named, or a task that declared a role in any
 * round, follows the roles. A task that declared none and whose closure named nothing is older
 * than roles, or its model never wrote one: whatever the coordinator attached for the user,
 * short of what it called evidence, is its delivery (C1), even when the closure recorded an
 * empty list. Only that case reads the coordinator's conversation.
 */
export async function artifactRoleContextFor(
  closure: RoleClosure | undefined,
  taskAssets: readonly RoleAsset[],
  coordinatorAssets: () => readonly RoleAsset[] | Promise<readonly RoleAsset[]>,
): Promise<ArtifactRoleContext> {
  const named = closure?.deliverablesNamed === true;
  const declaredAny = taskAssets.some((asset) => asset.role !== undefined);
  if (closure?.deliverables && (named || declaredAny || closure.deliverables.length > 0))
    return {
      completion: {
        deliverables: closure.deliverables,
        ...(named ? { namedByBunny: true } : {}),
      },
      attachedByBunny: [],
    };
  if (declaredAny || taskAssets.length === 0) return { attachedByBunny: [] };
  const attached = await coordinatorAssets();
  return {
    attachedByBunny: attached
      .filter((asset) => asset.role !== 'evidence')
      .map((asset) => asset.path),
  };
}

export interface ArtifactRoleReader {
  /** Undefined for a session outside Bunny's work: its artifacts carry no role. */
  context(sessionId: string): Promise<ArtifactRoleContext | undefined>;
}

/**
 * One delivered artifact as the asset index stores it.
 *
 * @internal Exported only for focused tests.
 */
export interface RoleArtifact {
  readonly path: string;
  readonly dataJson?: string | null;
}

export type ArtifactRoleResolver = (
  sessionId: string,
  artifact: RoleArtifact,
) => Promise<ResolvedArtifactRole | undefined>;

/**
 * The role of one artifact of a session whose role context is known.
 *
 * @internal Exported only for focused tests.
 */
export function artifactRoleIn(
  context: ArtifactRoleContext,
  artifact: RoleArtifact,
): ResolvedArtifactRole {
  return artifactRoleOf(context, {
    path: artifact.path,
    role: declaredArtifactRole(artifact.dataJson) ?? context.taskDeclarations?.get(artifact.path),
  });
}

/** The role of one delivered artifact, given what it declared, in a known role context. */
export function artifactRoleOf(
  context: ArtifactRoleContext,
  asset: RoleAsset,
): ResolvedArtifactRole {
  return resolveArtifactRole({
    path: asset.path,
    ...(asset.role ? { declared: asset.role } : {}),
    ...(context.coordinator ? { inCoordinator: true } : {}),
    ...(context.completion ? { completion: context.completion } : {}),
    attachedByBunny: context.attachedByBunny.some((path) => sameArtifactPath(path, asset.path)),
  });
}

/**
 * Resolves artifact roles for file lists. Bound late: the reader needs the assignment store,
 * which is built after the session system. Unbound, nothing carries a role.
 */
export class ArtifactRoles {
  private reader?: ArtifactRoleReader;

  bind(reader: ArtifactRoleReader): void {
    this.reader = reader;
  }

  /** One resolver per listing, so a page reads each session's context once. */
  resolver(): ArtifactRoleResolver {
    const reader = this.reader;
    const contexts = new Map<string, Promise<ArtifactRoleContext | undefined>>();
    return async (sessionId, artifact) => {
      if (!reader) return undefined;
      let context = contexts.get(sessionId);
      if (!context) {
        // A role is decoration: a context that cannot be read leaves the file without one.
        context = safeContext(reader, sessionId);
        contexts.set(sessionId, context);
      }
      const known = await context;
      return known ? artifactRoleIn(known, artifact) : undefined;
    };
  }
}

async function safeContext(
  reader: ArtifactRoleReader,
  sessionId: string,
): Promise<ArtifactRoleContext | undefined> {
  try {
    return await reader.context(sessionId);
  } catch {
    return undefined;
  }
}

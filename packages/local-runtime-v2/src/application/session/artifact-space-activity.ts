import type { SessionArtifactsService } from '../../service/session-system/index.js';

export interface SpaceAssignmentActivityRecord {
  readonly sessionId: string;
  readonly assignment: {
    readonly assignedAt?: number;
    readonly completion?: { readonly at?: number; readonly completedAt?: number };
  };
}

export type SessionSpaceLookup = Partial<Pick<SessionArtifactsService['library'], 'sessionSpace'>>;

export function listArtifactSpaceViews<
  T extends { id: string; updatedAtMs?: number | bigint; createdAtMs?: number | bigint },
>(input: {
  readonly spaces: readonly T[];
  readonly tasks: readonly SpaceAssignmentActivityRecord[];
  readonly library: SessionSpaceLookup;
  readonly status?: string;
  readonly cursor?: string;
  readonly limit?: number;
}) {
  const { activeSpaceIds, lastActivityBySpace } = indexSpaceAssignmentActivity(
    input.tasks,
    input.library,
  );
  const enriched = enrichSpacesWithActivity(input.spaces, lastActivityBySpace);
  const filtered = filterSpacesByStatus(enriched, activeSpaceIds, input.status?.trim());
  return paginateSpaces(filtered, input.cursor, input.limit);
}

function indexSpaceAssignmentActivity(
  tasks: readonly SpaceAssignmentActivityRecord[],
  library: SessionSpaceLookup,
): { activeSpaceIds: Set<string>; lastActivityBySpace: Map<string, number> } {
  const activeSpaceIds = new Set<string>();
  const lastActivityBySpace = new Map<string, number>();
  for (const task of tasks) {
    const spaceId = library.sessionSpace?.(task.sessionId);
    if (!spaceId) continue;
    if (!task.assignment.completion) activeSpaceIds.add(spaceId);
    const activityMs = Math.max(
      Number(task.assignment.completion?.at ?? task.assignment.completion?.completedAt ?? 0),
      Number(task.assignment.assignedAt ?? 0),
    );
    if (activityMs > (lastActivityBySpace.get(spaceId) ?? 0)) {
      lastActivityBySpace.set(spaceId, activityMs);
    }
  }
  return { activeSpaceIds, lastActivityBySpace };
}

function enrichSpacesWithActivity<
  T extends { id: string; updatedAtMs?: number | bigint; createdAtMs?: number | bigint },
>(spaces: readonly T[], lastActivityBySpace: ReadonlyMap<string, number>) {
  return spaces.map((space) => {
    const baseActivityMs = Math.max(
      Number(space.updatedAtMs ?? 0),
      Number(space.createdAtMs ?? 0),
      lastActivityBySpace.get(space.id) ?? 0,
    );
    return {
      ...space,
      ...(baseActivityMs > 0 ? { lastActivityAtMs: baseActivityMs } : {}),
    };
  });
}

function filterSpacesByStatus<T extends { id: string }>(
  spaces: readonly T[],
  activeSpaceIds: ReadonlySet<string>,
  statusFilter: string | undefined,
): readonly T[] {
  if (statusFilter === 'active') return spaces.filter((s) => activeSpaceIds.has(s.id));
  if (statusFilter === 'idle') return spaces.filter((s) => !activeSpaceIds.has(s.id));
  return spaces;
}

function paginateSpaces<T>(spaces: readonly T[], cursor?: string, rawLimit?: number) {
  const offset = cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0;
  const limit = Math.min(200, Math.max(1, rawLimit ?? 50));
  const slice = spaces.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < spaces.length;
  return {
    spaces: slice,
    hasMore,
    ...(hasMore ? { nextCursor: String(nextOffset) } : {}),
    totalCount: spaces.length,
  };
}

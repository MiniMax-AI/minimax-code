import { and, asc, desc, eq, gt, inArray, lt, ne, or, sql } from 'drizzle-orm';
import type { AppDb } from '../../../../infra/db/client.js';
import { DEFAULT_PROJECT_ORDER_INDEX, projects } from '../../../../infra/db/schema/projects.js';
import {
  listedFirstValues,
  projectListPositionExpression,
} from '../../shared/project-list-position.js';
import { ProjectServiceError } from '../errors.js';

/** Room left between neighbouring positions when the list is renumbered. */
const RENUMBERED_POSITION_STEP = 1024;

/**
 * Places a project right below another one in the sidebar list (the user dragging it), or first
 * without one, as a newly created project. Only the moved project's position changes: it takes a
 * value halfway between its new neighbours. When they leave no room (equal or adjacent
 * positions), every project is first renumbered in its current order, `RENUMBERED_POSITION_STEP`
 * apart below the current top, so a project created later still lists first.
 */
export function moveProjectInList(
  db: AppDb,
  projectId: number,
  afterProjectId: number | null,
  nowMs: number,
): void {
  normalizeListedOrder(db);
  const ordinary = and(
    eq(projects.projectKind, 'workspace'),
    eq(projects.pinned, 0),
    eq(projects.hidden, 0),
  );
  const ids = afterProjectId === null ? [projectId] : [projectId, afterProjectId];
  const rows = db
    .select({ id: projects.projectId, position: projectListPositionExpression })
    .from(projects)
    .where(and(ordinary, inArray(projects.projectId, ids)))
    .all();
  const moved = rows.find((row) => row.id === projectId);
  if (!moved || rows.length !== ids.length)
    throw new ProjectServiceError(
      'invalid-project-move',
      'A sidebar move requires visible, unpinned workspace projects',
    );

  // Compare neighbours in manual order, including the ID tie-breaker for legacy equal positions.
  const previous = db
    .select({ id: projects.projectId })
    .from(projects)
    .where(
      and(
        ordinary,
        or(
          gt(projectListPositionExpression, moved.position),
          and(eq(projectListPositionExpression, moved.position), lt(projects.projectId, projectId)),
        ),
      ),
    )
    .orderBy(asc(projectListPositionExpression), desc(projects.projectId))
    .limit(1)
    .get();
  if ((previous?.id ?? null) === afterProjectId) return;
  let listedAtMs: number | undefined;
  if (afterProjectId === null) {
    listedAtMs = listedFirstValues(db, nowMs).listedAtMs;
  } else {
    listedAtMs = positionBelow(db, projectId, afterProjectId);
    if (listedAtMs === undefined) {
      renumberProjectList(db);
      listedAtMs = positionBelow(db, projectId, afterProjectId);
    }
  }
  if (listedAtMs === undefined) return;
  db.update(projects).set({ listedAtMs }).where(eq(projects.projectId, projectId)).run();
}

/**
 * The position that lists a project right below `afterProjectId`, or undefined when the anchor is
 * gone or its neighbour below leaves no room. The list orders by position, then by project id.
 */
function positionBelow(db: AppDb, projectId: number, afterProjectId: number): number | undefined {
  const anchor = db
    .select({ position: projectListPositionExpression })
    .from(projects)
    .where(eq(projects.projectId, afterProjectId))
    .get();
  if (!anchor) return undefined;
  const upper = Number(anchor.position);
  const next = db
    .select({ position: projectListPositionExpression })
    .from(projects)
    .where(
      and(
        ne(projects.projectId, projectId),
        or(
          lt(projectListPositionExpression, upper),
          and(eq(projectListPositionExpression, upper), gt(projects.projectId, afterProjectId)),
        ),
      ),
    )
    .orderBy(desc(projectListPositionExpression), asc(projects.projectId))
    .limit(1)
    .get();
  if (!next) return upper - RENUMBERED_POSITION_STEP;
  const lower = Number(next.position);
  return upper - lower >= 2 ? Math.floor((upper + lower) / 2) : undefined;
}

/**
 * The list sorts by `order_index` before position, and an unpinned project keeps a pin order only
 * from older data: v1 left it when a project was unpinned, while v2 resets it. Such a project stays
 * on top whatever its position, so a drag would not stick. Before a drag, give every unpinned
 * project a position in the order the list shows them now, `RENUMBERED_POSITION_STEP` apart below
 * the current top, and reset its `order_index`: the list looks the same and positions alone order
 * it from then on. Pinned projects keep both, so they still return to their place when unpinned.
 */
function normalizeListedOrder(db: AppDb): void {
  const legacy = db
    .select({ projectId: projects.projectId })
    .from(projects)
    .where(and(eq(projects.pinned, 0), ne(projects.orderIndex, DEFAULT_PROJECT_ORDER_INDEX)))
    .limit(1)
    .get();
  if (!legacy) return;
  renumberProjectList(db, true);
}

/** Rank the pre-update rows once, including the project ID tie-breaker of the manual list. */
function renumberProjectList(db: AppDb, normalizeLegacyPins = false): void {
  const pinOrder = normalizeLegacyPins ? sql`${projects.orderIndex} ASC,` : sql.empty();
  const scope = normalizeLegacyPins ? sql`WHERE ${projects.pinned} = 0` : sql.empty();
  const resetPinOrder = normalizeLegacyPins
    ? sql`, order_index = ${DEFAULT_PROJECT_ORDER_INDEX}`
    : sql.empty();
  const stalePinOrder = normalizeLegacyPins
    ? sql`OR ${projects.orderIndex} != ${DEFAULT_PROJECT_ORDER_INDEX}`
    : sql.empty();
  db.run(sql`
    WITH ranked AS MATERIALIZED (
      SELECT ${projects.projectId} AS id,
             MAX(${projectListPositionExpression}) OVER () -
             (ROW_NUMBER() OVER (
                ORDER BY ${pinOrder} ${projectListPositionExpression} DESC, ${projects.projectId} ASC
             ) - 1) * ${RENUMBERED_POSITION_STEP} AS position
      FROM ${projects}
      ${scope}
    )
    UPDATE ${projects} SET listed_at_ms = ranked.position ${resetPinOrder}
    FROM ranked
    WHERE ${projects.projectId} = ranked.id
      AND (${projects.listedAtMs} IS NOT ranked.position ${stalePinOrder})
  `);
}

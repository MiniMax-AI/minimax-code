import { desktopProjectWorkspaceGroupKey } from '@mavis/shared/desktop-project-workspace-key';
import { sshProjectIdFromRuntimeId } from '@mavis/shared/desktop-runtime';

import {
  SIDEBAR_BUILTIN_BLOCK_IDS,
  SIDEBAR_PINNED_BLOCK_ID,
  SIDEBAR_SECTION_NAME_MAX_LENGTH,
  type SidebarSection,
  type SidebarSectionsState,
} from './contracts.js';

/**
 * Cleaning and ordering rules for the sections state. Every read and every
 * write goes through `sanitizeState`, so a hand-edited localStorage value, a
 * half-written Runtime row and a fresh state all behave the same way. The rules
 * mirror the renderer store's `loadPersisted`
 * (`packages/ui/src/store/sidebarSections.ts`) field for field.
 */

const EMPTY_SECTIONS_STATE: SidebarSectionsState = {
  sections: [],
  assignments: {},
  projectAssignments: {},
  collapsed: {},
  sessionOrder: {},
  pinnedFrom: { sessions: {}, projects: {} },
  blockOrder: [],
};

export function normalizeSectionName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, SIDEBAR_SECTION_NAME_MAX_LENGTH);
}

/**
 * The comparison key the renderer uses for desktop projects. It is the very
 * function the sidebar UI calls, so a worktree subdirectory, a trailing slash
 * or a Windows path can never key the same project two different ways — a
 * mismatch would silently drop the project out of the section it lives in.
 */
export function projectKey(dir: string): string {
  return desktopProjectWorkspaceGroupKey(dir.trim());
}

/**
 * Whether a section key names something an SSH project owns: the project itself, keyed by its
 * Runtime id (`ssh-project:<uuid>`), or one of its chats (`<runtimeId>\u0000<sessionId>`, see the
 * renderer's `sidebarSectionSessionKey`). Those live in Desktop Main and on the SSH host, so this
 * Runtime has no row for them and can neither resolve nor unpin them.
 */
export function isSshOwnedKey(key: string): boolean {
  const [source = ''] = key.split('\u0000', 1);
  return sshProjectIdFromRuntimeId(source) !== null;
}

export function assignedIdsOf(
  assignments: Readonly<Record<string, string>>,
  sectionId: string,
): string[] {
  return Object.keys(assignments).filter((id) => assignments[id] === sectionId);
}

/**
 * Keep `orderedIds` as `sectionId`'s record, but only for chats that really
 * belong to it, and never lose an assigned chat the caller omitted.
 */
export function normalizeOrderRecord(
  orderedIds: readonly string[],
  assignedIds: readonly string[],
): string[] {
  const assigned = new Set(assignedIds);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const id of orderedIds) {
    if (!assigned.has(id) || seen.has(id)) continue;
    seen.add(id);
    kept.push(id);
  }
  for (const id of assignedIds) {
    if (!seen.has(id)) kept.push(id);
  }
  return kept;
}

/** Remove `sessionId` from every section's order record. */
export function withoutSessionInOrders(
  sessionOrder: Readonly<Record<string, readonly string[]>>,
  sessionId: string,
): Record<string, readonly string[]> {
  let changed = false;
  const next: Record<string, readonly string[]> = {};
  for (const [sectionId, ids] of Object.entries(sessionOrder)) {
    if (!ids.includes(sessionId)) {
      next[sectionId] = ids;
      continue;
    }
    changed = true;
    const filtered = ids.filter((id) => id !== sessionId);
    if (filtered.length > 0) next[sectionId] = filtered;
  }
  return changed ? next : { ...sessionOrder };
}

/** Put `sessionId` at the head of `sectionId`'s record, as a right-click move does. */
export function prependSession(
  sessionOrder: Readonly<Record<string, readonly string[]>>,
  sectionId: string,
  sessionId: string,
  assignments: Readonly<Record<string, string>>,
): Record<string, readonly string[]> {
  const rest = (sessionOrder[sectionId] ?? []).filter((id) => id !== sessionId);
  return {
    ...sessionOrder,
    [sectionId]: normalizeOrderRecord([sessionId, ...rest], assignedIdsOf(assignments, sectionId)),
  };
}

/**
 * Order one section's chats: recorded ids first, everything else after them in
 * the caller's fallback order (the sidebar uses `last_active_at` desc).
 */
export function orderIdsByRecord(
  fallbackIds: readonly string[],
  orderedIds: readonly string[] | undefined,
): string[] {
  if (!orderedIds || orderedIds.length === 0) return [...fallbackIds];
  const known = new Set(fallbackIds);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of orderedIds) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return [...ordered, ...fallbackIds.filter((id) => !seen.has(id))];
}

/**
 * Where a section without a record goes in `ordered`: right under the last
 * section, or above the built-in blocks when no section is recorded. A record
 * that only arranges 项目 / 最近任务 never moved the sections, so a section
 * created afterwards still takes its default place above them.
 */
function unrecordedSectionSlot(
  ordered: readonly string[],
  sectionSet: ReadonlySet<string>,
): number {
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const id = ordered[index];
    if (id !== undefined && sectionSet.has(id)) return index + 1;
  }
  const firstBuiltIn = ordered.findIndex((id) => SIDEBAR_BUILTIN_BLOCK_IDS.includes(id));
  return firstBuiltIn === -1 ? ordered.length : firstBuiltIn;
}

/**
 * Top-to-bottom order of this device's sidebar blocks: 置顶, the sections and
 * the built-in 项目 / 最近任务 blocks. 置顶 is fixed on top whatever the record
 * says. Recorded ids keep their order and unknown ids are dropped. A section
 * without a record sits right under the last section, and a built-in block
 * without a record goes to the end in its default order.
 */
export function orderSidebarBlocks(
  sectionIds: readonly string[],
  blockOrder: readonly string[] | undefined,
): string[] {
  const sectionSet = new Set(sectionIds);
  const known = new Set<string>([...SIDEBAR_BUILTIN_BLOCK_IDS, ...sectionIds]);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of blockOrder ?? []) {
    // 置顶 never moves: a record that puts it elsewhere is ignored.
    if (id === SIDEBAR_PINNED_BLOCK_ID || !known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  const unrecorded = sectionIds.filter((id) => !seen.has(id));
  if (unrecorded.length > 0) {
    ordered.splice(unrecordedSectionSlot(ordered, sectionSet), 0, ...unrecorded);
  }
  for (const id of SIDEBAR_BUILTIN_BLOCK_IDS) {
    if (!seen.has(id)) ordered.push(id);
  }
  return [SIDEBAR_PINNED_BLOCK_ID, ...ordered];
}

/**
 * Whether `blockOrder` arranges the built-in blocks differently from the order
 * they take with nothing recorded (项目, then 最近任务). Section ids are
 * ignored: a record that only positions sections says nothing once the last
 * section is gone, so a state with no section and no such arrangement is the
 * same as no record at all.
 */
export function hasCustomBlockOrder(blockOrder: readonly string[] | undefined): boolean {
  if (!blockOrder || blockOrder.length === 0) return false;
  const fallback = orderSidebarBlocks([], undefined);
  return orderSidebarBlocks([], blockOrder).some((id, index) => id !== fallback[index]);
}

/**
 * Reorder only the blocks `named`, inside the slots they already occupy.
 *
 * `orderSidebarBlocks` rebuilds from creation order, so a caller that names
 * part of the order drags every block it left out to the end. Here a block left
 * out never moves at all: the named blocks are permuted among exactly the
 * positions they already hold, which is what "blocks you leave out keep their
 * place" means for a partial order. An id the current order does not hold is
 * dropped, and a repeat is kept once, exactly as `orderSidebarBlocks` does.
 */
export function applyNamedBlockOrder(
  current: readonly string[],
  named: readonly string[],
): string[] {
  const known = new Set(current);
  const seen = new Set<string>();
  const wanted: string[] = [];
  for (const id of named) {
    if (seen.has(id) || !known.has(id)) continue;
    seen.add(id);
    wanted.push(id);
  }
  const next = [...current];
  let slot = 0;
  for (const [index, id] of current.entries()) {
    if (!seen.has(id)) continue;
    const replacement = wanted[slot];
    if (replacement === undefined) break;
    next[index] = replacement;
    slot += 1;
  }
  return next;
}

/** Drop every reference to `sectionId` from a section-keyed map. */
export function releaseSection(
  map: Readonly<Record<string, string>>,
  sectionId: string,
): Record<string, string> {
  return Object.fromEntries(Object.entries(map).filter(([, id]) => id !== sectionId));
}

/** Drop `sectionId`'s own entry from a section-keyed map. */
export function withoutSection<T>(
  map: Readonly<Record<string, T>>,
  sectionId: string,
): Record<string, T> {
  const { [sectionId]: _removed, ...rest } = map;
  void _removed;
  return rest;
}

/**
 * A whole state from untrusted JSON. Invalid entries are dropped rather than
 * failing the read, and section names stay unique because `create` reuses a
 * name and `update` refuses a duplicate — a state that broke that invariant
 * (only a hand-edited localStorage value can) keeps its first section.
 */
export function sanitizeState(value: unknown): SidebarSectionsState {
  if (!value || typeof value !== 'object') return EMPTY_SECTIONS_STATE;
  const raw = value as Record<string, unknown>;
  const { sections, ids } = sanitizeSections(raw.sections);
  const assignments = sanitizeAssignments(raw.assignments, ids);
  const projectAssignments = sanitizeAssignments(raw.projectAssignments, ids);
  const pinnedFrom = asRecord(raw.pinnedFrom);
  return {
    sections: sections.map((section) =>
      section.projectOrder
        ? {
            ...section,
            projectOrder: section.projectOrder.filter(
              (key) => projectAssignments[key] === section.id,
            ),
          }
        : section,
    ),
    assignments,
    projectAssignments,
    collapsed: sanitizeCollapsed(raw.collapsed, ids),
    sessionOrder: sanitizeSessionOrder(raw.sessionOrder, ids, assignments),
    pinnedFrom: {
      sessions: sanitizeAssignments(pinnedFrom.sessions, ids),
      projects: sanitizeAssignments(pinnedFrom.projects, ids),
    },
    blockOrder: sanitizeBlockOrder(raw.blockOrder, ids),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** One raw entry, or null when it is not a usable section. */
function parseSection(item: unknown): Omit<SidebarSection, 'createdAt'> | null {
  if (!item || typeof item !== 'object') return null;
  const { id, name, projectOrder } = item as Record<string, unknown>;
  if (typeof id !== 'string' || !id) return null;
  if (typeof name !== 'string') return null;
  const normalized = normalizeSectionName(name);
  if (!normalized) return null;
  const order = Array.isArray(projectOrder)
    ? [...new Set(projectOrder.filter((key): key is string => typeof key === 'string' && !!key))]
    : [];
  return { id, name: normalized, ...(order.length > 0 && { projectOrder: order }) };
}

function sanitizeSections(value: unknown): { sections: SidebarSection[]; ids: Set<string> } {
  if (!Array.isArray(value)) return { sections: [], ids: new Set() };
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  const sections: SidebarSection[] = [];
  for (const item of value) {
    const parsed = parseSection(item);
    if (!parsed || seenNames.has(parsed.name) || seenIds.has(parsed.id)) continue;
    seenNames.add(parsed.name);
    seenIds.add(parsed.id);
    const { createdAt } = item as Record<string, unknown>;
    sections.push({
      ...parsed,
      createdAt: typeof createdAt === 'number' ? createdAt : 0,
    });
  }
  return { sections, ids: new Set(sections.map((section) => section.id)) };
}

function sanitizeAssignments(value: unknown, ids: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, sectionId] of Object.entries(value as Record<string, unknown>)) {
    if (key && typeof sectionId === 'string' && ids.has(sectionId)) out[key] = sectionId;
  }
  return out;
}

function sanitizeCollapsed(value: unknown, ids: ReadonlySet<string>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [id, flag] of Object.entries(value as Record<string, unknown>)) {
    if (flag === true && ids.has(id)) out[id] = true;
  }
  return out;
}

function sanitizeSessionOrder(
  value: unknown,
  ids: ReadonlySet<string>,
  assignments: Readonly<Record<string, string>>,
): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!ids.has(id) || !Array.isArray(raw)) continue;
    const record = normalizeOrderRecord(
      raw.filter((entry): entry is string => typeof entry === 'string'),
      assignedIdsOf(assignments, id),
    );
    if (record.length > 0) out[id] = record;
  }
  return out;
}

function sanitizeBlockOrder(value: unknown, ids: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    if (id !== SIDEBAR_PINNED_BLOCK_ID && !SIDEBAR_BUILTIN_BLOCK_IDS.includes(id) && !ids.has(id))
      continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

import type { DesktopToolErrorCode } from '@mavis/agent-tools';

import type { AppDb } from '../../infra/db/client.js';

/**
 * Runtime KV key that holds the whole desktop sidebar sections state. The
 * renderer used to own this in localStorage; it now reads and writes this one
 * copy so the sidebar UI and the Agent `sidebar.section` tools never disagree.
 */
export const SIDEBAR_SECTIONS_PREFERENCE_KEY = 'sidebar-sections';

/**
 * Completion marker for the one-time import of the renderer's localStorage
 * copy. It lives in the same per-data-directory KV table, so every data
 * directory imports once and then keeps its own sections.
 */
export const SIDEBAR_SECTIONS_IMPORTED_PREFERENCE_KEY = 'sidebar-sections-imported';

export const SIDEBAR_SECTION_NAME_MAX_LENGTH = 30;

/** Block id of 置顶 inside `blockOrder`; section ids are `sec_*`, so it never collides. */
export const SIDEBAR_PINNED_BLOCK_ID = 'pinned';

/** Block id of the 项目 list inside `blockOrder`; section ids are `sec_*`, so it never collides. */
export const SIDEBAR_PROJECTS_BLOCK_ID = 'projects';

/** Block id of the separate 最近任务 block inside `blockOrder`. */
export const SIDEBAR_RECENT_BLOCK_ID = 'recent';

/** The sortable built-in blocks, in the order they take when nothing is recorded. */
export const SIDEBAR_BUILTIN_BLOCK_IDS: readonly string[] = [
  SIDEBAR_PROJECTS_BLOCK_ID,
  SIDEBAR_RECENT_BLOCK_ID,
];

export interface SidebarSection {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly projectOrder?: readonly string[];
}

/** The section an item sat in right before it was pinned; restored on unpin. */
interface SidebarSectionPinnedFrom {
  readonly sessions: Readonly<Record<string, string>>;
  readonly projects: Readonly<Record<string, string>>;
}

/**
 * Storage and wire shape, identical to the renderer store
 * (`packages/ui/src/store/sidebarSections.ts`). Session ids and normalized
 * workspace keys each map to at most one section.
 */
export interface SidebarSectionsState {
  readonly sections: readonly SidebarSection[];
  readonly assignments: Readonly<Record<string, string>>;
  readonly projectAssignments: Readonly<Record<string, string>>;
  readonly collapsed: Readonly<Record<string, boolean>>;
  /** Manual order of the chats inside one section; unrecorded ids keep activity order. */
  readonly sessionOrder: Readonly<Record<string, readonly string[]>>;
  readonly pinnedFrom: SidebarSectionPinnedFrom;
  /**
   * Top-to-bottom order of this device's sidebar blocks: 置顶 (always first),
   * the sections and the built-in 项目 / 最近任务 blocks.
   */
  readonly blockOrder: readonly string[];
}

/** What a write acts on: one chat, or one whole project by its normalized key. */
export type SidebarSectionTarget = { readonly sessionId: string } | { readonly projectKey: string };

export type SidebarSectionItemType = 'session' | 'project';

/** How the one-time localStorage import ended; the metric label is exactly this. */
export type SidebarSectionsImportStatus = 'imported' | 'merged' | 'already_done' | 'failed';

/** Failures carry one of the shared desktop tool codes so metrics stay bounded. */
export type SidebarSectionErrorCode = Extract<
  DesktopToolErrorCode,
  'NOT_FOUND' | 'INVALID_ARGUMENT' | 'CONFLICT' | 'INTERNAL'
>;

/**
 * 置顶 state, which the sections service needs for the mutual exclusion rule:
 * moving an item into a section unpins it first.
 */
export interface SidebarSectionsPinPort {
  isPinned(target: SidebarSectionTarget): Promise<boolean>;
  /** Unpins the item; false means the caller must leave the sections untouched. */
  releasePin(target: SidebarSectionTarget): Promise<boolean>;
}

/** Narrow metrics seam, the same shape the skill runtime uses. */
export interface SidebarSectionsMetrics {
  counter(name: string, value?: number, tags?: Record<string, string>): void;
}

export interface SidebarSectionsServiceOptions {
  readonly db: AppDb;
  readonly pins: SidebarSectionsPinPort;
  readonly nowMs?: () => number;
  /** Import counter sink; absent → noop. */
  readonly metrics?: SidebarSectionsMetrics;
}

/** One chat as `section_list` reports it. */
export interface SidebarSectionSessionView {
  readonly session_id: string;
  readonly title: string;
  readonly workspace_dir?: string;
}

/** One project as `section_list` reports it. */
export interface SidebarSectionProjectView {
  readonly workspace_dir: string;
  readonly name: string;
  /** Absent for an SSH project, whose chats this Runtime does not hold. */
  readonly session_count?: number;
  readonly pinned?: boolean;
}

export interface SidebarSectionView {
  readonly section_id: string;
  readonly name: string;
  readonly collapsed: boolean;
  /** Chats in the order the sidebar shows them (`sessionOrder` first). */
  readonly sessions: SidebarSectionSessionView[];
  readonly projects: SidebarSectionProjectView[];
}

export interface SidebarSectionsListView {
  readonly sections: SidebarSectionView[];
  readonly unsectioned_projects: SidebarSectionProjectView[];
  /** Assignments whose chat or project no longer shows in the sidebar. */
  readonly stale_entries: number;
}

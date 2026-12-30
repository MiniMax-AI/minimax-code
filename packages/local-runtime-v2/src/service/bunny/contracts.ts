import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';

import type { SessionBunnyTaskModel } from '../session-system/index.js';

export { BUNNY_AGENT_NAME };
/** Bunny's root conversation delivers into its task-space library. */
export const BUNNY_LIBRARY_ROOT_AGENTS: readonly string[] = [BUNNY_AGENT_NAME];
export const BUNNY_TEMPLATE_VERSION = 'v0.0.12';

/**
 * Permission mode for Bunny and the task sessions it assigns. `follow` uses the
 * global mode the user picks in an ordinary composer.
 */
const BUNNY_PERMISSION_MODES = ['follow', 'default', 'auto', 'bypassPermissions'] as const;
export type BunnyPermissionMode = (typeof BUNNY_PERMISSION_MODES)[number];
export function isBunnyPermissionMode(value: unknown): value is BunnyPermissionMode {
  return BUNNY_PERMISSION_MODES.some((mode) => mode === value);
}

export interface BunnyWorkline {
  readonly id: string;
  readonly name: string;
  readonly goal?: string;
  readonly projects?: string[];
  readonly context?: { id: string; name: string; path: string; kind: string }[];
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface WorklineInput {
  readonly name: string;
  readonly goal?: string;
  readonly projects?: string[];
  readonly context?: { id: string; name: string; path: string; kind: string }[];
}

export type BunnyTaskModel = SessionBunnyTaskModel;

export interface BunnyViewState {
  readonly panelOpen: boolean;
  readonly spaceId?: string;
  readonly reportedAtMs: number;
}
interface BunnyOpening {
  greeting: string;
  prompts: string[];
}

export interface BunnyState {
  readonly greeting?: { status: 'ready'; attempt: number; result: BunnyOpening };
  readonly initializedAtMs?: number;
  readonly agentName: string;
  readonly mainSessionId: string;
  readonly homeDir: string;
  /** Main memory file relative to `homeDir`; the UI matches it instead of hard-coding a name. */
  readonly mainMemoryPath: string;
  readonly templateVersion: string;
  readonly permissionMode: BunnyPermissionMode;
  readonly modelPresets?: BunnyModelPreset[];
  readonly modelPresetId?: string;
  readonly taskModel?: BunnyTaskModel;
  readonly assistantModel?: BunnyTaskModel;
}

/**
 * Bunny-level data another owner keeps in the Bunny store (spec 2.3): the working-state
 * ledger with its events and the delivery baseline. Bunny initialization backs it up with
 * the rest of Bunny's data and clears it in the Bunny-store cleanup transaction.
 */
export interface BunnyResetDataOwner {
  /** Key of the owner's rows in the backup's data.json. */
  readonly name: string;
  snapshot(): unknown;
  /** Runs inside the Bunny-store cleanup transaction. */
  clear(tx: import('../../infra/db/bunny-store.js').BunnyTx): void;
  /** Optional post-restore hook inside the Bunny-store restore transaction. */
  afterRestore?(tx: import('../../infra/db/bunny-store.js').BunnyTx): void;
}

interface BunnyModelPreset {
  id: string;
  labels: Record<string, string>;
  coordinator: BunnyTaskModel;
  task: BunnyTaskModel;
  available: boolean;
}

export interface BunnyOptions {
  readonly isEnabled?: () => boolean;
  readonly opening?: () => BunnyOpening | undefined;
  readonly modelPlans?: {
    view(
      sessionId: string,
    ): Promise<Pick<BunnyState, 'modelPresets' | 'modelPresetId' | 'taskModel' | 'assistantModel'>>;
    activeTask(): Promise<{ task: BunnyTaskModel | null } | undefined>;
    changeTask(
      model: BunnyTaskModel | undefined,
      savePreference: () => Promise<void>,
    ): Promise<void>;
    apply(sessionId: string, presetId: string): Promise<void>;
  };
  readonly dataDir: string;
  readonly agents: {
    requireBuiltin(name: string): Promise<void>;
  };
  readonly roots: {
    hasRoot(agentName: string): Promise<boolean>;
    getRootSessionByAgent(agentName: string): Promise<{ readonly sessionId: string }>;
    replaceRoot(agentName: string): Promise<{ readonly sessionId: string }>;
    /** Makes an existing Session of the Agent its root again; restore uses it for the backed-up main conversation. */
    adoptRoot(agentName: string, sessionId: string): Promise<{ readonly sessionId: string }>;
  };
  /**
   * Live global permission mode from runtime config (`default` = 主动询问). While Bunny has no
   * permission mode of its own, `default` makes Bunny read as `auto` (智能授权) and every other
   * mode as `follow`.
   */
  readonly globalPermissionMode?: () => string | undefined;
  /**
   * Whether the signed-in account is on hold, answered from memory. On hold Bunny never derives
   * `auto`, because switching the global mode to `auto` is refused then. Synchronous on purpose:
   * every permission check reads it.
   */
  readonly accountOnHold?: () => boolean;
  /** Bunny settings rows in the Bunny database (`bunny_settings`), never the shared preferences table. */
  readonly preferences: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    /** Removes the row, so the setting reads as never written; absent rows are fine. */
    delete(key: string): Promise<void>;
  };
  readonly withMemoryLock: <T>(run: () => Promise<T>) => Promise<T>;
  readonly resetData: {
    snapshot(): Promise<{
      sessions: readonly import('../session-system/index.js').SessionRecord[];
      /** Owned Sessions that carry a delegated task. */
      assignedSessionIds: ReadonlySet<string>;
      /**
       * Bunny's own conversations among `sessions`: its roots, its routine runs and their
       * descendants. Reset archives only these; a delegated task and its descendants keep
       * their state and lose only the Bunny facts, like Sessions an ordinary Agent created.
       */
      conversationSessionIds: ReadonlySet<string>;
      data: Record<string, unknown>;
      /** Data summary the backup list shows: tasks, spaces, routines, assets. */
      counts: Record<string, number>;
    }>;
    history(sessionId: string): Promise<unknown>;
    stopSession(sessionId: string): Promise<void>;
    stopRemoteTasks?(): Promise<void>;
    archiveSession(sessionId: string): Promise<void>;
    deleteRoutines(): Promise<void>;
    /**
     * Copies the whole Bunny database to `destinationPath` with SQLite online backup.
     * Reset calls it before `clear()`; the live database stays in `bunny/data/`.
     */
    backupStore(destinationPath: string): Promise<void>;
    clear(): void;
    /**
     * Puts back, from a backup reset wrote, what `clear()` and the archiving removed, by
     * Bunny ownership: Bunny-store rows Bunny owns (tasks Bunny assigned with their events,
     * spaces, memory cursors, `bunny.` settings, the owners' rows), the backed-up Sessions'
     * archive state, routines, asset rows and media descriptions. Rows of other assigners
     * and Agents are never overwritten. Returns the routines it could not recreate.
     */
    restore(backup: BunnyBackupContent): Promise<{ readonly skippedRoutines: readonly string[] }>;
  };
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  /**
   * Resolution-only check run before a task model is saved; throws with the
   * reason when the Runtime could not resolve it. Absent keeps saves unchecked.
   */
  readonly validateTaskModel?: (model: BunnyTaskModel) => Promise<void>;
  readonly now?: () => Date;
}

/** What restore reads from one backup directory. */
export interface BunnyBackupContent {
  /** `data.json`: the reset snapshot's data. */
  readonly data: Record<string, unknown>;
  /** The Sessions the backup exported, as they were before reset archived them. */
  readonly sessions: readonly import('../session-system/index.js').SessionRecord[];
  /** The Bunny-store copy `backupStore` wrote. */
  readonly storePath: string;
}

/** One backup in `<dataDir>/bunny-backups/`, as the developer page lists it. */
export interface BunnyBackup {
  /** Directory name; restore takes it back. */
  readonly id: string;
  readonly createdAtMs: number;
  readonly backupDir: string;
  /** Data summary: sessions, tasks, spaces, routines and assets the backup holds. */
  readonly counts: Readonly<Record<string, number>>;
}

/** No complete backup with this ID in `<dataDir>/bunny-backups/`. */
export class BunnyBackupNotFoundError extends Error {
  readonly code = 'BUNNY_BACKUP_NOT_FOUND';
}

/** A task model the save refused; the message carries the model and the reason. */
export class BunnyTaskModelInvalidError extends Error {
  readonly code = 'BUNNY_TASK_MODEL_INVALID';
}

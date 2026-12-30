import type { ResolvedLocalRunLocation } from './run-location.js';
import { type LocalAppMode } from '../runtime-owner/app-mode.js';
import type { LocalModelThinkingSelection } from './model-selection.js';

export type LocalSessionRuntime = 'pi-agent' | 'opencode';

export type LocalSessionType = 'root' | 'branch';

/**
 * Which runtime lineage produced the session's persisted data. Distinct from
 * `LocalSessionOrigin` (creation provenance: user vs root-repair).
 */
export type LocalSessionDataOrigin = 'local-runtime' | 'legacy-opencode' | 'unknown';

/**
 * Bump when the per-session persisted data shape gains a new invariant.
 * Version 2 = sessions whose display-message writes maintain the session
 * asset index incrementally. Version 3 = branch sessions capture the effective
 * application mode used by the runtime; root sessions intentionally retain
 * their existing shape. Branch records without the field remain compatible
 * and resolve to the Coding default at the policy boundary.
 */
export const CURRENT_SESSION_DATA_VERSION = 3;

export type LocalSessionStatus =
  | 'idle'
  | 'started'
  | 'finished'
  | 'error'
  | 'aborted'
  | 'interrupted';

export interface LocalSessionRecord {
  sessionId: string;
  agentName: string;
  workspaceDir: string;
  isDefaultWorkspace?: boolean;
  runtime: LocalSessionRuntime;
  sessionType: LocalSessionType;
  /** Stable domain classification used by product projections such as task workers. */
  sessionKind?: string;
  archived: boolean;
  title?: string | null;
  parentSessionId?: string | null;
  visibility?: 'visible' | 'hidden';
  purpose?: string;
  runLocation?: ResolvedLocalRunLocation;
  /** Effective product mode. Present on v3 branch sessions; omitted on roots. */
  appMode?: LocalAppMode;
  interactionMode?: 'plan' | 'goal';
  status: LocalSessionStatus;
  errorMessage?: string;
  errorCode?: number;
  errorSource?: string;
  errorDetail?: string;
  errorProviderId?: string;
  canRetry?: boolean;
  effectiveModel?: string | null;
  effectiveModelVariant?: string | null;
  effectiveModelThinking?: LocalModelThinkingSelection | null;
  scratchpadPath?: string;
  /**
   * Creation provenance. `'user'` marks sessions minted by an explicit user
   * action (UI create, IM `/new`) — the legacy migrator must NEVER
   * phantom-import legacy history into these. `'root-repair'` marks empty
   * shells materialised by boot root-repair paths (dangling
   * `agents.main_session_id`) — the legitimate phantom-fallback targets.
   * Absent on records created before this field existed (pre-existing shells
   * keep their fallback) and on legacy-migrated sessions.
   */
  origin?: LocalSessionOrigin;
  sessionDataVersion?: number;
  sessionOrigin?: LocalSessionDataOrigin;
  /** Caller Session recorded by session_create. Absent for every other creator. */
  createdBySessionId?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export type LocalSessionOrigin = 'user' | 'root-repair';

export interface LocalSessionListOptions {
  /** Read-only owner family filter. When present it supersedes `agentName`. */
  agentNames?: readonly string[];
  agentName?: string;
  archived?: boolean;
  includeHidden?: boolean;
  excludePurposePrefix?: string;
  includePurposePrefix?: string;
  sessionType?: LocalSessionType;
  search?: string;
  cursor?: string;
  offset?: number;
  limit?: number;
  /** Storage scan cap before filtering; distinct from page `limit`. */
  scanLimit?: number;
}

export interface LocalSessionStore {
  get(sessionId: string): Promise<LocalSessionRecord | undefined>;
  upsert(record: LocalSessionRecord): Promise<void>;
  delete(sessionId: string): Promise<void>;
  list(options?: LocalSessionListOptions): Promise<LocalSessionRecord[]>;
}

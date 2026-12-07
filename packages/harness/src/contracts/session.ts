import type { ConversationModelThinkingSelection } from '@mavis/conversation-contract';

/**
 * Session facts the Harness kernel reads while preparing and running one accepted Turn.
 *
 * The Host owns the durable Session record; the kernel only sees this read-only projection and
 * hands the same snapshot back to Host callbacks it defines (Turn preparation, compaction
 * preparation, system reminders, plugin hook context). Every field mirrors the desktop
 * `SessionRecord` field of the same name, so a Host record is assignable without mapping.
 * Add a field here only when kernel code or one of those kernel-defined Host callbacks reads it.
 */
export interface SessionContext {
  readonly agentShell?: SessionContextAgentShell;
  readonly sessionId: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  /**
   * Registered Project root when the creator recorded one, e.g. an assignment running in a
   * directory inside the Project. Read by Turn preparation to load project instructions from
   * that root down to `workspaceDir`.
   */
  readonly projectWorkspaceDir?: string;
  readonly isDefaultWorkspace?: boolean;
  readonly sessionType: 'root' | 'branch';
  readonly sessionKind: 'conversation' | 'task' | 'peek' | 'channel' | 'cron' | 'unknown';
  readonly archived: boolean;
  readonly parentSessionId?: string | null;
  readonly visibility?: 'visible' | 'hidden';
  readonly purpose?: string;
  readonly originCronId?: string;
  readonly miniAppOrigin?: SessionContextMiniAppOrigin;
  /** Read with `visibility` to mark a hidden SideChat reply-only. */
  readonly sideChatOrigin?: SessionContextSideChatOrigin;
  readonly runLocation?: SessionContextRunLocation;
  readonly appMode?: 'coding' | 'work';
  readonly toolCallMode?: 'native' | 'ptc';
  readonly interactionMode?: 'plan' | 'goal';
  readonly memoryPolicy?: SessionContextMemoryPolicy;
  /** Read by Turn preparation to bind the advisor for that Turn. */
  readonly advisor?: SessionContextAdvisorSelection | null;
  readonly status: 'idle' | 'started' | 'error' | 'aborted' | 'interrupted';
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
  readonly sessionOrigin?: 'local-runtime' | 'legacy-opencode' | 'unknown';
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Memory recall/write switches frozen on the Session; mirrors the desktop `SessionMemoryPolicy`. */
export interface SessionContextMemoryPolicy {
  readonly recallEnabled: boolean;
  readonly writeEnabled: boolean;
  readonly recallLocked: boolean;
  readonly recallLockedAtMs?: number;
}

/** Advisor model chosen for the Session; mirrors the desktop `SessionAdvisorSelection`. */
export interface SessionContextAdvisorSelection {
  readonly enabled: boolean;
  /** `providerId/modelId`. */
  readonly model?: string;
  readonly thinking?: ConversationModelThinkingSelection;
  /** The advisor's own window choice; absent uses the catalog default. */
  readonly contextWindow?: number;
}

/** Shell bound to the Session for its whole lifetime; mirrors the desktop `ResolvedAgentShell`. */
export interface SessionContextAgentShell {
  readonly schemaVersion: 1;
  readonly requestedPreference: 'auto' | 'powershell' | 'git-bash';
  readonly family: 'pwsh' | 'windows-powershell' | 'git-bash';
  readonly executablePath: string;
  readonly version: string;
  readonly resolvedAt: number;
}

export interface SessionContextMiniAppOrigin {
  readonly pluginId: string;
  readonly createdAtMs: number;
  readonly hostSessionId?: string;
}

/** Main Session a SideChat was opened from; mirrors the desktop `SideChatOrigin`. */
export interface SessionContextSideChatOrigin {
  readonly mainSessionId: string;
  readonly capturedAtMs: number;
  readonly historyRevision: string;
  readonly sourceMessageId?: string;
  readonly inheritedThroughMessageId?: string;
}

export interface SessionContextRunLocation {
  readonly mode: 'current' | 'new-worktree' | 'existing-worktree';
  readonly resolvedDir: string;
  readonly resolvedBranch?: string;
  readonly parentRepoDir?: string;
  readonly createdAt: number;
}

/** Host read access to the Session owning a Turn. */
export interface SessionContextReader {
  get(sessionId: string): Promise<SessionContext | undefined>;
}

/** Stable canonical id of one committed user message. */
export type UserMessageId = `msg-user-v1-${string}`;

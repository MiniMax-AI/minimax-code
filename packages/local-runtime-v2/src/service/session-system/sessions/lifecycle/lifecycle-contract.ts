import type { AgentShellPreference, ResolvedAgentShell } from '../../../agent-shell/index.js';
import type {
  SessionAgentDefinitionCreate,
  FrozenAgentExecutionDefinition,
  TaskSessionBindingCreate,
} from '../repo/agent-binding.js';
import type {
  SessionInteractionMode,
  SessionRecord,
  SessionTitleExpectation,
  SessionKind,
  SessionOrigin,
  SessionModelSnapshot,
} from '../repo/contract.js';
import type { ConversationModelThinkingSelection } from '@mavis/conversation-contract';
import type { SessionMemoryPolicyPatch } from '../memory-policy.js';

export type SessionCommittedFact =
  | { readonly kind: 'created'; readonly session: SessionRecord }
  | { readonly kind: 'visibility-updated'; readonly session: SessionRecord }
  | { readonly kind: 'title-updated'; readonly session: SessionRecord; readonly title: string }
  | {
      readonly kind: 'model-updated';
      readonly session: SessionRecord;
      /** Present only when a retired model was replaced, never for a user selection. */
      readonly replacedFrom?: {
        readonly providerId: string;
        readonly modelId: string;
        readonly reason?: 'unavailable';
      };
    }
  | { readonly kind: 'interaction-mode-updated'; readonly session: SessionRecord }
  | { readonly kind: 'archive-changed'; readonly sessionId: string; readonly archived: boolean }
  | {
      readonly kind: 'deleted';
      readonly sessionId: string;
      readonly previousMainSessionId?: string;
    };

export interface SessionFactSink {
  handle(fact: SessionCommittedFact): void;
}

export interface SessionMutationFields {
  readonly agentShell?: ResolvedAgentShell;
  /** Internal selection receipt; stored only in the frozen definition JSON. */
  readonly modelParameterSnapshot?: FrozenAgentExecutionDefinition['model']['parameterSnapshot'];
  readonly title?: string | null;
  readonly titleSource?: SessionRecord['titleSource'];
  readonly titleReviewState?: SessionRecord['titleReviewState'];
  readonly titleReviewTurnId?: string;
  readonly titleReviewAttempts?: number;
  readonly visibility?: 'visible' | 'hidden';
  readonly staleEmptyHidden?: true;
  readonly purpose?: string;
  readonly workspaceDir?: string;
  readonly isDefaultWorkspace?: boolean;
  readonly sessionType?: 'root' | 'branch';
  readonly parentSessionId?: string | null;
  readonly archived?: boolean;
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly interactionMode?: SessionInteractionMode;
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModelMaxOutputTokens?: number | null;
  readonly bunnyModelPlan?: SessionRecord['bunnyModelPlan'];
  /** A catalog repair changes the effective model while preserving the user's mode preference. */
  readonly preserveBunnyModelPlan?: boolean;
  /** `null` clears the advisor selection. */
  readonly advisor?: SessionRecord['advisor'];
  readonly memoryPolicy?: SessionMemoryPolicyPatch;
}

export interface SessionToolLifecycleCapability {
  mutateSession(sessionId: string, fields: SessionMutationFields): Promise<SessionRecord>;
  deleteSessionById(sessionId: string): Promise<void>;
}

export type SessionMetadataUpdateFields = Omit<
  SessionMutationFields,
  'memoryPolicy' | 'preserveBunnyModelPlan'
> & {
  readonly memoryPolicy?: SessionRecord['memoryPolicy'];
};

export interface SessionMetadataCreateInput {
  readonly agentShell?: ResolvedAgentShell;
  /**
   * Frozen Shell preference snapshot captured by the Shell service at Session
   * create time. Persisted for historical reproducibility, never exposed to the
   * Session mutation API so global updates cannot rewrite it.
   */
  readonly agentShellPreference?: AgentShellPreference;
  readonly sessionId: string;
  readonly agentName: string;
  readonly workspaceDir: string;
  readonly isDefaultWorkspace: boolean;
  readonly sessionType: 'root' | 'branch';
  readonly sessionKind: SessionKind;
  readonly title: string | null;
  readonly titleSource?: SessionRecord['titleSource'];
  readonly parentSessionId: string | null;
  readonly visibility?: 'visible' | 'hidden';
  readonly purpose?: string;
  readonly originCronId?: string;
  readonly miniAppOrigin?: SessionRecord['miniAppOrigin'];
  readonly projectWorkspaceDir?: SessionRecord['projectWorkspaceDir'];
  readonly runLocation?: SessionRecord['runLocation'];
  readonly appMode?: NonNullable<SessionRecord['appMode']>;
  readonly toolCallMode?: SessionRecord['toolCallMode'];
  readonly effectiveModel?: string;
  readonly effectiveModelVariant?: string;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly effectiveModelContextWindow?: number;
  readonly effectiveModelMaxOutputTokens?: number;
  readonly advisor?: NonNullable<SessionRecord['advisor']>;
  readonly memoryPolicy?: SessionRecord['memoryPolicy'];
  readonly agentDefinition?: SessionAgentDefinitionCreate;
  readonly taskAgentBinding?: TaskSessionBindingCreate;
  readonly origin: SessionOrigin;
  /** Caller Session recorded by session_create. Other creators leave it unset. */
  readonly createdBySessionId?: string;
}

export interface SessionMetadataWriter {
  create(input: SessionMetadataCreateInput): Promise<SessionRecord>;
  update(
    sessionId: string,
    fields: SessionMetadataUpdateFields,
    expectedModel?: SessionModelSnapshot,
    expectedTitle?: SessionTitleExpectation,
  ): Promise<SessionRecord | undefined>;
  delete(sessionId: string): Promise<void>;
}

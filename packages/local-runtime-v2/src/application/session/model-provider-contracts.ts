import type { GlobalEventPublisher } from '../events.js';
import type { ConversationModelThinkingSelection } from '@mavis/conversation-contract';
import type { FrozenAgentExecutionDefinition } from '../../service/session-system/index.js';
import type {
  AdvisorModelSelectionInput,
  LocalDefaultAdvisorConfig,
  LocalModelProviderService,
  LocalRuntimeConfig,
  ManagedModelParameterSnapshot,
} from '../../service/model-system/index.js';

export interface ModelProviderSessionView {
  readonly agentName?: string;
  readonly sessionKind?: string;
  /** Trusted persisted definition, omitted from public model projections. */
  readonly frozenModel?: FrozenAgentExecutionDefinition['model'];
  readonly effectiveModelContextWindow?: number | null;
  readonly effectiveModel?: string | null;
  readonly effectiveModelVariant?: string | null;
  readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
  readonly advisor?: AdvisorModelSelectionInput | null;
}

/** Read-only authority for an IM Session's live Agent model group. */
export interface ChannelSessionModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly reasoning?: boolean;
  readonly contextLimit?: number;
  readonly effort?: string;
}

/**
 * The model a replacement write supersedes. `reason: 'unavailable'` marks a
 * withdrawn agent model access provider; absent means a retired official model.
 */
export interface ReplacedModelReference {
  readonly providerId: string;
  readonly modelId: string;
  readonly reason?: 'unavailable';
}

export interface ModelProviderSessionPort {
  get(sessionId: string): Promise<ModelProviderSessionView | undefined>;
  update(
    sessionId: string,
    fields: {
      readonly modelParameterSnapshot?: ManagedModelParameterSnapshot;
      readonly effectiveModelContextWindow?: number | null;
      readonly effectiveModelMaxOutputTokens?: number | null;
      readonly effectiveModel: string;
      readonly effectiveModelVariant: string | null;
      readonly effectiveModelThinking?: ConversationModelThinkingSelection | null;
    },
    /** Set only when a retired model is replaced; surfaced to the UI as a notice. */
    notice?: { readonly replacedFrom: ReplacedModelReference },
  ): Promise<unknown>;
  /** Replaces the Session's advisor selection and publishes the committed Session update. */
  updateAdvisor(sessionId: string, advisor: AdvisorModelSelectionInput): Promise<unknown>;
}

export interface ModelProviderApplicationDeps {
  readonly publish?: GlobalEventPublisher;
  /** Diagnostics only: Session ids, model keys and error messages. */
  readonly logger?: { warn(fields: Readonly<Record<string, unknown>>, message: string): void };
  readonly config: () => LocalRuntimeConfig;
  readonly providers: LocalModelProviderService;
  readonly sessions: ModelProviderSessionPort;
  readonly setDefaultModel: (
    modelKey: string,
    variant?: string,
    selection?: {
      readonly contextLimit?: number;
      readonly thinking?: ConversationModelThinkingSelection;
    },
  ) => Promise<void>;
  readonly setDefaultAdvisor: (selection: LocalDefaultAdvisorConfig) => Promise<void>;
  readonly refreshOfficialModels?: () => Promise<void>;
  readonly resolveChannelSelection?: (input: {
    readonly sessionId: string;
    readonly agentName: string;
  }) => Promise<ChannelSessionModelSelection | undefined>;
  /**
   * Applies a selection to an explicit bound-Agent document, or reports that
   * the bound Agent remains AUTO so the caller can update the runtime default.
   */
  readonly selectChannelModel?: (input: {
    readonly sessionId: string;
    readonly agentName: string;
    readonly selection: ChannelModelSelectionWriteInput;
  }) => Promise<ChannelModelSelectionSource>;
  readonly implicitCustomProviderThinking?: boolean;
  readonly tuiProductPolicy?: boolean;
}

export type ChannelModelSelectionSource = 'agent' | 'runtime-default';

/** Internal normalized input shared by ordinary and bound-Agent selection writes. */
export interface ChannelModelSelectionWriteInput {
  readonly reasoning?: boolean;
  readonly replaceSelection?: boolean;
  readonly contextLimit?: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly thinking?: ConversationModelThinkingSelection | null;
}

export interface SelectRuntimeModelInput extends ChannelModelSelectionWriteInput {
  readonly sessionId?: string;
}

/** An advisor write; it mirrors model selection: no `sessionId` writes the new-conversation default. */
export interface SelectAdvisorInput {
  readonly enabled: boolean;
  /** Given together with `modelId`; absent keeps the stored model. */
  readonly providerId?: string;
  readonly modelId?: string;
  readonly sessionId?: string;
  /** `null` falls back to the model's default effort; absent keeps it for the same model. */
  readonly thinking?: { readonly effort: string } | null;
  /** Absent keeps the stored window for the same model. */
  readonly contextLimit?: number;
}

/** The advisor a Session or the new-conversation default lists. */
export interface AdvisorSelectionView {
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly thinking?: { readonly effort: string };
  readonly contextLimit?: number;
}

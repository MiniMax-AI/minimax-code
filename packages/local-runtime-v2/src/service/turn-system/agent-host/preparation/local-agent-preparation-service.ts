import { messagesHaveSkillAvailabilityNotice } from '@mavis/agent-tools';
import { resolveAdvisorReviewEverySteps } from '@mavis/config';
import type { IAgentConfig } from '@mavis/protocol';

import {
  readAdvisorSelection,
  type LocalModelResolverLike,
  type LocalModelResolveInput,
  type LocalResolvedModelConfig,
} from '../../../model-system/index.js';
import {
  ADVISOR_TOOL_NAME,
  isLocalTurnBuiltinToolAllowed,
  readAgentProfile,
  type AgentExecutionSnapshot,
  type SessionContext,
  type ContextCompactionPreparationInput,
  type ContextCompactionPreparationSource,
  type LocalTurnPreparation,
  type LocalTurnPreparationInput,
  type LocalTurnPreparationSource,
  type ModelAccess,
  type ModelCredential,
  type ResolvedModelConfig,
} from '@mavis/harness';
import {
  LocalAgentConfigBuilder,
  type AdditionalWorkspaceRootsReader,
  type CoordinatorMemoryProvider,
  type CoordinatorSessionScope,
  type LocalAgentModelOverride,
  type SystemPromptOverrideReader,
  type TaskSessionBindingCapability,
} from './local-agent-config-builder.js';
import {
  sessionModelPinRequest,
  type SessionModelPinRequest,
  type SessionModelRepairCapability,
} from './session-model-selection.js';

export interface LocalAgentPreparationServiceOptions {
  readonly configBuilder: LocalAgentConfigBuilder;
  readonly modelResolver: LocalModelResolverLike;
  readonly logger?: LocalAgentPreparationLogger;
}

interface LocalAgentPreparationLogger {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

/**
 * Conversation preparation owner shared by normal turns, manual compaction,
 * archive title generation and Context Debug.
 *
 * It is also the desktop `ModelAccess`: a Turn's model is resolved once, the
 * preparation returns it without its credential, and `credential()` hands the
 * credential of that same resolution to the harness. Entries are keyed by the
 * returned model object and die with it.
 */
export class LocalAgentPreparationService
  implements LocalTurnPreparationSource, ContextCompactionPreparationSource, ModelAccess
{
  private readonly credentials = new WeakMap<ResolvedModelConfig, ModelCredential>();

  constructor(private readonly options: LocalAgentPreparationServiceOptions) {}

  bindAgentShellResolver(resolve: (id: string) => Promise<ResolvedAgentShell | undefined>): void {
    this.options.configBuilder.bindAgentShellResolver(resolve);
  }

  /**
   * The runtime's one `beta.ptcStore` decision, the same value the Agent Host creates
   * its store from, so the PTC prompt never names `store` on a Host that has none.
   */
  ptcStoreRequested(): boolean {
    return this.options.configBuilder.ptcStoreRequested();
  }

  /** Late-bound memory tail rendered at the end of a coordinator's system prompt. */
  bindCoordinatorMemoryProvider(provider: CoordinatorMemoryProvider): void {
    this.options.configBuilder.bindCoordinatorMemoryProvider(provider);
  }

  /** Late-bound Session model repair; see `session-model-selection.ts`. */
  bindSessionModelRepair(repair: SessionModelRepairCapability): void {
    this.options.configBuilder.bindSessionModelRepair(repair);
  }

  /** Late-bound Task snapshot store. Ordinary Sessions remain live. */
  bindTaskSessionBindings(bindings: TaskSessionBindingCapability): void {
    this.options.configBuilder.bindTaskSessionBindings(bindings);
  }

  /** Late-bound System Prompt override; see `LocalAgentConfigBuilder.bindPromptOverride`. */
  bindPromptOverride(reader: SystemPromptOverrideReader): void {
    this.options.configBuilder.bindPromptOverride(reader);
  }

  /** Late-bound coordinator Session judge; see `LocalAgentConfigBuilder.bindCoordinatorScope`. */
  bindCoordinatorScope(scope: CoordinatorSessionScope): void {
    this.options.configBuilder.bindCoordinatorScope(scope);
  }

  /** Late-bound Project folder reader; absent keeps the single-folder behavior. */
  bindAdditionalWorkspaceRoots(read: AdditionalWorkspaceRootsReader): void {
    this.options.configBuilder.bindAdditionalWorkspaceRoots(read);
  }

  async prepare(input: LocalTurnPreparationInput): Promise<LocalTurnPreparation> {
    const model = toModelOverride(input.request.input.model);
    return this.prepareResolved({
      session: input.session,
      agent: input.agent,
      turnId: input.turnId,
      isSessionFirstTurn: input.history.messages.length === 0,
      ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
      ...(model ? { model } : {}),
      ...(input.request.clientIntent ? { clientIntent: input.request.clientIntent } : {}),
      ...(input.promptRead ? { promptRead: input.promptRead } : {}),
      // A continuation resumes the last Turn without a new user message, so it has
      // nowhere to carry a skill-availability update: it only reads the window.
      commitSkillCatalog: input.request.executionMode !== 'continuation',
      skillCatalogHistoryHasNotice: () =>
        messagesHaveSkillAvailabilityNotice(input.history.messages),
      // Only a real Turn may pin the Session's model; compaction and side builds never do.
      sessionModelPin: sessionModelPinRequest(input.history.messages),
    });
  }

  prepareCompaction(input: ContextCompactionPreparationInput): Promise<LocalTurnPreparation> {
    return this.prepareResolved({
      session: input.session,
      agent: input.agent,
      turnId: input.turnId,
      isSessionFirstTurn: input.history.messages.length === 0,
      ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
    });
  }

  buildAgentConfig(input: {
    /** Auxiliary request only: disable thinking when supported, otherwise use its lowest effort. */
    readonly minimumThinking?: boolean;
    /** Title request only: on the official managed route, use the configured default Flash model + low effort. */
    readonly useOfficialTitleModel?: boolean;
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly model?: LocalAgentModelOverride;
    readonly isSessionFirstTurn?: boolean;
    readonly desktopCapabilities?: LocalTurnPreparationInput['desktopCapabilities'];
    readonly clientIntent?: string;
    readonly promptRead?: LocalTurnPreparationInput['promptRead'];
  }): Promise<IAgentConfig> {
    return this.options.configBuilder.build({
      ...input,
      isSessionFirstTurn: input.isSessionFirstTurn ?? false,
    });
  }

  /** The next Turn's system prompt, built without running a Turn; see the builder. */
  previewSystemPrompt(input: Parameters<LocalAgentConfigBuilder['previewSystemPrompt']>[0]) {
    return this.options.configBuilder.previewSystemPrompt(input);
  }

  resolveModel(input: LocalModelResolveInput) {
    return this.options.modelResolver.resolveModel(input);
  }

  async credential(model: ResolvedModelConfig): Promise<ModelCredential> {
    const credential = this.credentials.get(model);
    if (!credential) {
      throw new Error('LocalAgentPreparationService: the model was not prepared by this service');
    }
    return credential;
  }

  private async prepareResolved(input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly turnId: string;
    readonly model?: LocalAgentModelOverride;
    readonly isSessionFirstTurn: boolean;
    readonly desktopCapabilities?: LocalTurnPreparationInput['desktopCapabilities'];
    readonly clientIntent?: string;
    readonly promptRead?: LocalTurnPreparationInput['promptRead'];
    readonly commitSkillCatalog?: boolean;
    readonly skillCatalogHistoryHasNotice?: () => boolean;
    readonly sessionModelPin?: SessionModelPinRequest;
  }): Promise<LocalTurnPreparation> {
    const built = await this.options.configBuilder.buildPrepared(input);
    const builtAgentConfig = built.agentConfig;
    const agentConfig = Object.freeze({ ...builtAgentConfig });
    const advisor = this.bindAdvisor(input, agentConfig);
    const { llm, credential } = splitModelCredential(
      await this.resolveModel({
        sessionId: input.session.sessionId,
        turnId: input.turnId,
        agentConfig: builtAgentConfig,
      }),
    );
    this.credentials.set(llm, credential);
    return {
      agentConfig,
      ...(built.agentShell ? { agentShell: built.agentShell } : {}),
      llm,
      outputRevisionInstruction: built.outputRevisionInstruction,
      ...(built.retryContinuationPrompt
        ? { retryContinuationPrompt: built.retryContinuationPrompt }
        : {}),
      ...(built.promptRead ? { promptRead: built.promptRead } : {}),
      ...(built.additionalWorkspaceRoots
        ? { additionalWorkspaceRoots: built.additionalWorkspaceRoots }
        : {}),
      ...(advisor ? { advisor } : {}),
      ...(built.skillAvailabilityNotice
        ? { skillAvailabilityNotice: built.skillAvailabilityNotice }
        : {}),
    };
  }

  /**
   * One binding per Turn, recomputed from the Session's selection and never persisted: the tool
   * catalog offers the advisor tool exactly when it is present.
   */
  private bindAdvisor(
    input: { readonly session: SessionContext; readonly turnId: string },
    agentConfig: Parameters<typeof readAgentProfile>[0],
  ): ReturnType<typeof readAdvisorSelection>['advisor'] {
    const stored = input.session.advisor;
    if (!stored?.enabled) return undefined;
    if (!isLocalTurnBuiltinToolAllowed(ADVISOR_TOOL_NAME, readAgentProfile(agentConfig))) {
      return undefined;
    }
    const config = this.options.configBuilder.readRuntimeConfig();
    const read = readAdvisorSelection(config, stored);
    this.reportAdvisorRead(input, read);
    if (!read.advisor) return undefined;
    // Proactive mode: the runtime reviews every N steps and the main model gets no tool.
    const reviewEverySteps = resolveAdvisorReviewEverySteps(config);
    return reviewEverySteps === undefined ? read.advisor : { ...read.advisor, reviewEverySteps };
  }

  /** The stored selection was not used as written: say so, since the UI cannot see it. */
  private reportAdvisorRead(
    input: { readonly session: SessionContext; readonly turnId: string },
    read: ReturnType<typeof readAdvisorSelection>,
  ): void {
    if (read.dropped.length === 0 && !read.failure) return;
    const fields = {
      session_id: input.session.sessionId,
      turn_id: input.turnId,
      advisor_model: read.selection.model,
      ...(read.dropped.length > 0 ? { dropped: read.dropped } : {}),
      ...(read.failure ? { code: read.failure.code, reason: read.failure.message } : {}),
    };
    this.options.logger?.warn(
      fields,
      read.failure
        ? '[advisor] the stored advisor model cannot be used; this Turn runs without the advisor'
        : '[advisor] the stored advisor settings no longer apply; this Turn uses the model defaults',
    );
  }
}

/** Keeps every credential field that the resolver set, including one set to `undefined`. */
function splitModelCredential(resolved: LocalResolvedModelConfig): {
  readonly llm: ResolvedModelConfig;
  readonly credential: ModelCredential;
} {
  const { apiKey, headers, fetch, fileApiGatewayAuth, ...llm } = resolved;
  const credential: ModelCredential = {
    ...('apiKey' in resolved ? { apiKey } : {}),
    ...('headers' in resolved ? { headers } : {}),
    ...('fetch' in resolved ? { fetch } : {}),
    ...('fileApiGatewayAuth' in resolved ? { fileApiGatewayAuth } : {}),
  };
  return { llm, credential };
}

function toModelOverride(
  model:
    | {
        readonly providerId?: string;
        readonly modelId?: string;
        readonly variant?: string;
        readonly reasoning?: boolean;
        readonly contextLimit?: number;
        readonly maxOutputTokens?: number;
        readonly frozen?: true;
        readonly modelSource?: 'agent' | 'runtime-default';
        readonly parameterSnapshot?: LocalAgentModelOverride['parameterSnapshot'];
        readonly thinking?: {
          readonly effort?: string;
        };
      }
    | undefined,
): LocalAgentModelOverride | undefined {
  if (!model) return undefined;
  const providerId = model.providerId?.trim();
  const modelId = model.modelId?.trim();
  const variant = model.variant === '' ? '' : model.variant?.trim() || undefined;
  const override: {
    provider_id?: string;
    model_id?: string;
    variant?: string;
    reasoning?: boolean;
    contextLimit?: number;
    maxOutputTokens?: number;
    frozen?: true;
    modelSource?: 'agent' | 'runtime-default';
    parameterSnapshot?: LocalAgentModelOverride['parameterSnapshot'];
    thinking?: { effort?: string };
  } = preparedModelParameters(model);
  if (providerId) override.provider_id = providerId;
  if (modelId) override.model_id = modelId;
  if (variant !== undefined) override.variant = variant;
  return Object.keys(override).length > 0 ? override : undefined;
}

function preparedModelParameters(
  model: NonNullable<Parameters<typeof toModelOverride>[0]>,
): Pick<
  LocalAgentModelOverride,
  | 'parameterSnapshot'
  | 'reasoning'
  | 'contextLimit'
  | 'maxOutputTokens'
  | 'frozen'
  | 'modelSource'
  | 'thinking'
> {
  const effort = model.thinking?.effort;
  return {
    ...(model.parameterSnapshot ? { parameterSnapshot: model.parameterSnapshot } : {}),
    ...(model.reasoning != null ? { reasoning: model.reasoning } : {}),
    ...(model.contextLimit != null ? { contextLimit: model.contextLimit } : {}),
    ...(model.maxOutputTokens != null ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.frozen === true ? { frozen: true as const } : {}),
    ...(model.modelSource ? { modelSource: model.modelSource } : {}),
    ...(model.thinking != null ? { thinking: effort != null ? { effort } : {} } : {}),
  };
}

type ResolvedAgentShell = NonNullable<SessionContext['agentShell']>;

import {
  composeSystemPrompt,
  composeSystemPromptSections,
  isTrustedHostCapabilityPlugin,
  planPromptSkillCatalog,
  DEFAULT_RETRY_CONTINUATION_PROMPT,
  readOutputRevisionInstruction,
  RETRY_CONTINUATION_PROMPT_KEY,
  type AgentExecutionSnapshot,
  type LocalAgentExecutionProfile,
  type LocalPromptSkillReader,
  type LocalPromptSkillScope,
  type AgentHostTurnCapabilityView,
  type SectionedSystemPrompt,
  type SessionContext,
  type SkillCatalogUsageSource,
  type SkillCatalogWindowMetrics,
  type SystemPromptEnvironmentFacts,
  type SystemPromptFacts,
  type SystemPromptMemoryFacts,
  type SystemPromptOverrides,
  type SystemPromptRuntimeRules,
} from '@mavis/harness';
import { isLegacyMemoryRecallEnabled, isMemoryV2Enabled } from '@mavis/config';
import type { IAgentConfig } from '@mavis/protocol';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import {
  isPromptSnapshotInvalidError,
  PromptSnapshotInvalidError,
  type PromptReadScope,
  type PromptSnapshotSource,
} from '@mavis/agent-runtime';
import { resolveAgentCapabilities, type ResolvedAgentCapabilities } from '@mavis/config';
import type { TaskSessionBinding } from '../../../session-system/index.js';
import {
  isLegacyMinimaxProvider,
  modelConfigForRef,
  resolveOfficialTitleModelRef,
  withMinimumModelThinking,
  savedSessionModel,
  type LocalConversationRuntimeConfig,
} from '../../../model-system/index.js';
import {
  createLocalStaticPromptReader,
  projectInstructionsRoot,
  type LocalStaticPromptReader,
} from './static-prompt-reader.js';
import {
  namespacedSkillScope,
  type LocalAgentProfileSource,
  type NamespacedSkillGateInput,
  type NamespacedSkillGates,
  type PromptHostFeatures,
} from './contracts.js';
import {
  modelRefForSelection,
  pinAutomaticTurnModel,
  resolveTurnModelSelection,
  sessionWithFrozenModel,
  usesLegacyFrozenSelection,
  usesSavedModelLimits,
  withFrozenParameters,
  withFrozenSessionModelLimits,
  type LocalAgentModelOverride,
  type SessionModelRepairCapability,
  type SessionModelPinRequest,
  type SessionModelRepairLogger,
} from './session-model-selection.js';
import {
  AdditionalWorkspaceRootsBinding,
  collectPromptEnvironment,
  type LocalPromptEnvironment,
} from './environment-prompt-facts.js';
import {
  readMemoryPromptFacts,
  toMemoryPromptSources,
  type LocalPromptMemoryReader,
} from './memory-prompt-reader.js';
import {
  FALLBACK_IDENTITY,
  FILE_OPERATION_RULES,
  INSTRUCTIONS_CONTEXT_PREAMBLE,
  LANGUAGE_RULES,
  SYSTEM_REMINDER_DESCRIPTION,
  TOOL_CALL_PREAMBLE_REMINDER,
  WINDOWS_HOST_RULES,
} from './desktop-prompt-rules.js';
import {
  createAgentConfig,
  type AgentRuntimeFacts,
  type LoadedPromptLayers,
} from './agent-config/agent-config.js';
import {
  isCoordinatorProfile,
  trustedProfileCoordination,
  usesCoordinatorMemoryPipeline,
} from './agent-config/profile-coordination.js';
import {
  mergePromptOverrides,
  type SystemPromptOverrideFacts,
  type SystemPromptOverrideReader,
} from './agent-config/prompt-override.js';
import { normalizedSkillName } from './agent-config/skill-refs.js';

export { modelRefFromConfig } from './session-model-selection.js';
export type { LocalAgentModelOverride } from './session-model-selection.js';
export type { LocalPromptMemoryReader } from './memory-prompt-reader.js';

export type { LocalPromptSkillReader, LocalPromptSkill } from '@mavis/harness';

/** Launch-scoped main-Agent prompt overrides held only in process memory. */
export type { SystemPromptOverrides } from '@mavis/harness';

export type { AdditionalWorkspaceRootsReader } from './environment-prompt-facts.js';
export type {
  SystemPromptOverrideFacts,
  SystemPromptOverrideReader,
} from './agent-config/prompt-override.js';

interface LocalAgentConfigBuilderLogger {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
  info?(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export interface LocalAgentConfigBuilderOptions {
  readonly config: () => LocalConversationRuntimeConfig;
  readonly environment?: () => LocalPromptEnvironment;
  readonly isGitRepository?: (workspaceDir: string) => Promise<boolean>;
  readonly memory?: LocalPromptMemoryReader;
  /**
   * Tail slot of an Agent whose coordination declares a memory pipeline; returns the pipeline's
   * complete memory block or an empty string.
   */
  readonly memoryProvider?: CoordinatorMemoryProvider;
  readonly skills: LocalPromptSkillReader;
  readonly staticPrompts?: LocalStaticPromptReader;
  readonly profile?: LocalAgentProfileSource;
  /**
   * `beta.ptcStore` as the runtime decided it once at assembly, shared with the Agent
   * Host's own store. Read through this getter rather than from `config()`, which
   * re-parses when config.yaml changes: the Host is assembled once, so a per-Turn read
   * could promise the model a store that does not exist. Absent means no store line.
   */
  readonly ptcStoreRequested?: () => boolean;
  /** Captures the single prompt snapshot used by profile and extension assembly. */
  readonly promptSnapshots?: PromptSnapshotSource;
  /** Applied to every surface except hidden task children; never persisted. */
  readonly systemPromptOverrides?: SystemPromptOverrides;
  readonly logger?: LocalAgentConfigBuilderLogger;
  /** Narrow Session persistence for stale-model repair; bound after SessionSystem ready. */
  readonly sessionModelRepair?: SessionModelRepairCapability;
  /** Narrow Task snapshot port; supplied after SessionSystem ownership is ready. */
  readonly taskSessionBindings?: TaskSessionBindingCapability;
  readonly modelRepairLogger?: SessionModelRepairLogger;
  readonly nowMs?: () => number;
  /** Enables metadata-free custom-provider thinking only for the new TUI product. */
  readonly implicitCustomProviderThinking?: boolean;
  readonly tuiProductPolicy?: boolean;
  /** Host-owned availability synchronized with the MiniApp RuntimeTool. */
  readonly miniappAvailable?: boolean;
  readonly pptPreviewAvailable?: boolean;
  /** Host owns Electron Desktop plugin discovery (synchronized with search_plugins). */
  readonly pluginRecommendationAvailable?: boolean;
  /**
   * Host-owned answer to "which namespaced tool groups does this Turn register",
   * read from the same adapters `buildLocalToolRegistry` uses. The Skill catalog
   * and the `skill` tool must offer a namespace Skill under the same condition,
   * so the composition root injects one reader for both.
   */
  readonly namespacedSkillGates?: (
    input: NamespacedSkillGateInput,
  ) => NamespacedSkillGates | undefined;
  /** Local `skill` tool usage; ranks catalog descriptions when a window starts. */
  readonly skillUsage?: SkillCatalogUsageSource;
  /** Skill catalog window metrics, reported by the Turn that commits a window. */
  readonly metricsClient?: SkillCatalogWindowMetrics;
}

/**
 * Whether a Session is a coordinator Agent's own or a task a coordinator assigned; judged from the
 * Session's Agent and the task index without a read, so it stays the same for the whole Session.
 */
export type CoordinatorSessionScope = (session: {
  readonly sessionId: string;
  readonly agentName: string;
}) => boolean;

/** A coordinator's memory block for the system prompt of one Session's Turn. */
export type CoordinatorMemoryProvider = (context: {
  readonly sessionId: string;
}) => Promise<string>;

/** Builds one AgentConfig solely from validated Agent/Session facts and narrow capabilities. */
export class LocalAgentConfigBuilder {
  private resolveAgentShell?: (id: string) => Promise<ResolvedAgentShell | undefined>;

  bindAgentShellResolver(resolve: (id: string) => Promise<ResolvedAgentShell | undefined>): void {
    this.resolveAgentShell = resolve;
  }
  private coordinatorMemoryProvider?: CoordinatorMemoryProvider;

  /** Late-bound coordinator memory tail; the memory pipeline is composed after preparation. */
  bindCoordinatorMemoryProvider(provider: CoordinatorMemoryProvider): void {
    this.coordinatorMemoryProvider = provider;
  }
  private readonly staticPrompts: LocalStaticPromptReader;
  private readonly nowMs: () => number;
  private sessionModelRepair: SessionModelRepairCapability | undefined;
  private taskSessionBindings: TaskSessionBindingCapability | undefined;
  private readonly workspaceRoots = new AdditionalWorkspaceRootsBinding();

  constructor(private readonly options: LocalAgentConfigBuilderOptions) {
    this.staticPrompts =
      options.staticPrompts ?? createLocalStaticPromptReader({ logger: options.logger });
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sessionModelRepair = options.sessionModelRepair;
    this.taskSessionBindings = options.taskSessionBindings;
  }

  /**
   * Composition binds Session model repair once the SessionSystem exists — the
   * builder is constructed earlier and must not reach for a repository itself.
   */
  bindSessionModelRepair(repair: SessionModelRepairCapability): void {
    this.sessionModelRepair = repair;
  }

  bindTaskSessionBindings(bindings: TaskSessionBindingCapability): void {
    this.taskSessionBindings = bindings;
  }

  private promptOverride: SystemPromptOverrideReader | undefined;

  /**
   * Late-bound development System Prompt override, read again for every build.
   * Unbound (TUI, CLI, SSH app-server), no build reads a file; launch flags win
   * over its text.
   */
  bindPromptOverride(reader: SystemPromptOverrideReader): void {
    this.promptOverride = reader;
  }

  private coordinatorScope: CoordinatorSessionScope | undefined;

  /** Late-bound coordinator Session judge; unbound, every Session reads as ordinary. */
  bindCoordinatorScope(scope: CoordinatorSessionScope): void {
    this.coordinatorScope = scope;
  }

  readonly bindAdditionalWorkspaceRoots = this.workspaceRoots.bind;

  /** Current runtime config read by the same getter every built AgentConfig uses. */
  readRuntimeConfig(): LocalConversationRuntimeConfig {
    return this.options.config();
  }

  /** The runtime's one `beta.ptcStore` decision; see LocalAgentConfigBuilderOptions. */
  ptcStoreRequested(): boolean {
    return this.options.ptcStoreRequested?.() === true;
  }

  async build(input: AgentConfigBuildInput): Promise<IAgentConfig> {
    return (await this.buildPrepared(input)).agentConfig;
  }

  async buildPrepared(input: AgentConfigBuildInput): Promise<{
    readonly agentShell?: ResolvedAgentShell;
    readonly agentConfig: IAgentConfig;
    readonly outputRevisionInstruction: string;
    readonly retryContinuationPrompt?: string;
    readonly promptRead?: PromptReadScope;
    readonly additionalWorkspaceRoots?: readonly string[];
    readonly skillAvailabilityNotice?: string;
  }> {
    const agentShell = await this.resolveAgentShell?.(input.session.sessionId);
    const scoped = await this.workspaceRoots.scope(input);
    const source = this.options.promptSnapshots;
    const promptRead =
      input.promptRead ?? (source ? { source, snapshot: await source.capture() } : undefined);
    return this.withBuiltinSnapshotFallback(promptRead, (scope) =>
      this.buildPreparedForPromptScope(scoped, scope, agentShell),
    );
  }

  /** An invalid prompt snapshot falls back to the builtin one, for a Turn and a preview alike. */
  private async withBuiltinSnapshotFallback<T>(
    promptRead: PromptReadScope | undefined,
    build: (promptRead: PromptReadScope | undefined) => Promise<T>,
  ): Promise<T> {
    const source = this.options.promptSnapshots;
    try {
      return await build(promptRead);
    } catch (error) {
      if (!source || !promptRead || !isPromptSnapshotInvalidError(error)) throw error;
      return build({ source, snapshot: await source.captureBuiltin() });
    }
  }

  private async buildPreparedForPromptScope(
    input: AgentConfigBuildInput & { readonly additionalWorkspaceRoots?: readonly string[] },
    promptRead: PromptReadScope | undefined,
    agentShell: ResolvedAgentShell | undefined,
  ) {
    const outputRevisionInstruction = await readOutputRevisionInstruction(promptRead);
    const retryContinuationPrompt = await readRetryContinuationPrompt(promptRead, input);
    await validateWorkflowPromptScope(promptRead);
    const built = await this.buildForPromptScope(input, promptRead, agentShell);
    return {
      agentConfig: built.agentConfig,
      ...(built.skillAvailabilityNotice
        ? { skillAvailabilityNotice: built.skillAvailabilityNotice }
        : {}),
      ...(agentShell ? { agentShell } : {}),
      outputRevisionInstruction,
      ...(retryContinuationPrompt ? { retryContinuationPrompt } : {}),
      ...(promptRead ? { promptRead } : {}),
      ...(input.additionalWorkspaceRoots
        ? { additionalWorkspaceRoots: input.additionalWorkspaceRoots }
        : {}),
    };
  }

  private async buildForPromptScope(
    input: AgentConfigBuildInput & { readonly additionalWorkspaceRoots?: readonly string[] },
    promptRead?: PromptReadScope,
    shell?: ResolvedAgentShell,
  ): Promise<{
    readonly agentConfig: IAgentConfig;
    readonly skillAvailabilityNotice?: string;
    /** The facts the prompt was composed from; previews compose their sections. */
    readonly composeFacts: SystemPromptFacts;
    /** What a preview needs to plan the Skills catalog again for its draft. */
    readonly skillCatalogScope: {
      readonly catalogEntries: LoadedPromptLayers['catalogEntries'];
      readonly contextWindowTokens: number | undefined;
    };
  }> {
    const config = this.options.config();
    const promptOverride = await this.readPromptOverride(input);
    const runtimeFacts = {
      ...resolveAgentRuntimeFacts(input.agent, config, input.session),
      hostCapabilityNeedsTools:
        this.coordinatorScope?.({
          sessionId: input.session.sessionId,
          agentName: input.agent.agentName,
        }) === true,
    };
    const profileAndBinding = await this.renderProfileForTurn({
      ...input,
      ...(promptRead ? { promptRead } : {}),
      ...ptcRequestedField(runtimeFacts),
      ...ptcStoreRequestedField(this.options.ptcStoreRequested?.() === true),
    });
    const profile = profileAndBinding.profile;
    const turnInput = await pinAutomaticTurnModel({
      input,
      config,
      agentSelection: profile?.configSelection,
      repair: this.sessionModelRepairFor(input),
      logger: this.options.modelRepairLogger,
    });
    const frozenModel = await this.readSavedModel(turnInput, profileAndBinding.binding);
    const frozenSession = sessionWithFrozenModel(turnInput.session, frozenModel);
    // Resolved once per Turn, gated against the current call route, and then
    // reused: no later stage may re-select a model or reach the upstream with
    // one this route rejects.
    // Only a managed legacy alias may repair a frozen binding. Other frozen
    // selections retain their fail-closed behavior when the catalog changes.
    const selectedModel = await this.resolveTurnModel(
      config,
      turnInput,
      frozenModel,
      frozenSession,
    );
    const officialTitleModel = input.useOfficialTitleModel
      ? resolveOfficialTitleModelRef(config, selectedModel)
      : undefined;
    const fallbackModel = input.minimumThinking
      ? withMinimumModelThinking(
          selectedModel,
          modelConfigForRef(config, selectedModel.provider, selectedModel.model_id),
        )
      : selectedModel;
    const model = officialTitleModel ?? fallbackModel;
    const layers = await loadPromptLayers({
      input: turnInput,
      config,
      runtimeFacts,
      options: this.options,
      staticPrompts: this.staticPrompts,
      nowMs: this.nowMs,
      memoryProvider: this.memoryProviderFor(input),
      profile,
    });
    const displayName = turnInput.agent.displayName?.trim() || turnInput.agent.agentName;
    const environment = await collectPromptEnvironment({
      config,
      workspaceDir: turnInput.session.workspaceDir,
      ...(input.additionalWorkspaceRoots
        ? { additionalWorkspaceRoots: input.additionalWorkspaceRoots }
        : {}),
      modelId: model.model_id,
      probes: this.options,
      ...(shell ? { agentShell: shell } : {}),
      agentShellDiscovery: this.resolveAgentShell !== undefined,
    });
    const promptFacts = systemPromptFacts({
      agent: turnInput.agent,
      sessionType: turnInput.session.sessionType,
      layers,
      profile,
      environment,
      overrides: mergePromptOverrides(this.options.systemPromptOverrides, promptOverride),
    });
    const skillCatalog = await this.planSkillCatalog({
      input,
      config,
      catalogEntries: layers.catalogEntries,
      contextWindowTokens: model.context_window,
      promptFacts,
      skillsOff: promptOverride?.layers.skills === false,
    });
    const composeFacts = { ...promptFacts, skillsCatalog: skillCatalog.catalog };
    const systemPrompt = composeSystemPrompt(composeFacts);
    return {
      agentConfig: createAgentConfig({
        input: turnInput,
        model,
        layers,
        displayName,
        systemPrompt: systemPrompt.text,
        contextUsagePromptRanges: systemPrompt.ranges,
        runtimeFacts,
        profile,
        promptOverride,
      }),
      composeFacts,
      skillCatalogScope: {
        catalogEntries: layers.catalogEntries,
        contextWindowTokens: model.context_window,
      },
      ...(skillCatalog.notice ? { skillAvailabilityNotice: skillCatalog.notice } : {}),
    };
  }

  /** A preview never writes the Session: no stale-model repair. */
  private sessionModelRepairFor(
    input: AgentConfigBuildInput,
  ): SessionModelRepairCapability | undefined {
    return input.preview ? undefined : this.sessionModelRepair;
  }

  /** A coordinator's memory read records what it has seen; a preview reads nothing. */
  private memoryProviderFor(input: AgentConfigBuildInput) {
    if (input.preview) return undefined;
    return this.coordinatorMemoryProvider ?? this.options.memoryProvider;
  }

  /**
   * Skills off leaves the catalog window alone: it is neither planned nor
   * advanced, so turning Skills back on continues the same window. A preview
   * shows the catalog the next Turn would plan, without committing it.
   */
  private async planSkillCatalog(scope: {
    readonly input: AgentConfigBuildInput;
    readonly config: LocalConversationRuntimeConfig;
    readonly catalogEntries: LoadedPromptLayers['catalogEntries'];
    readonly contextWindowTokens: number | undefined;
    readonly promptFacts: SystemPromptFacts;
    readonly skillsOff: boolean;
  }): Promise<{ readonly catalog: string; readonly notice?: string }> {
    if (scope.skillsOff) return { catalog: '' };
    const { input } = scope;
    return planPromptSkillCatalog({
      sessionId: input.session.sessionId,
      turnId: input.turnId,
      entries: scope.catalogEntries,
      contextWindowTokens: scope.contextWindowTokens,
      promptFacts: scope.promptFacts,
      commit: input.commitSkillCatalog === true,
      ...(input.preview ? { predictNextTurn: true } : {}),
      freeze: scope.config.skills?.freezeCatalog !== false,
      nowMs: this.nowMs(),
      firstTurn: input.isSessionFirstTurn,
      historyHasNotice: input.skillCatalogHistoryHasNotice,
      usage: this.options.skillUsage,
      metrics: this.options.metricsClient,
      logger: this.options.logger,
    });
  }

  /**
   * The override this build applies: a preview passes its own decision, a Turn
   * reads the file. A failed read never fails the Turn; it applies nothing.
   */
  private async readPromptOverride(
    input: AgentConfigBuildInput,
  ): Promise<SystemPromptOverrideFacts | undefined> {
    if (input.preview) return input.preview.override ?? undefined;
    try {
      return await this.promptOverride?.decisionFor(input.session);
    } catch (error) {
      this.options.logger?.warn(
        { session_id: input.session.sessionId, error: String(error) },
        'system prompt override read failed',
      );
      return undefined;
    }
  }

  /**
   * The system prompt the Session's next Turn would get, built without running a
   * Turn: no Session model repair or pin, no skill catalog commit. `override`
   * replaces the file (`null` applies none). The default prompt is built once
   * and `override` composed onto it, so both come from the same reads; only the
   * Skills catalog is planned again, since the draft's prompt before it decides
   * whether the next Turn keeps the catalog window.
   */
  async previewSystemPrompt(input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly override: SystemPromptOverrideFacts | null;
    readonly isSessionFirstTurn?: boolean;
    readonly desktopCapabilities?: AgentHostTurnCapabilityView;
    /** Set when the Session is an unsaved preview stand-in: nothing looks its id up. */
    readonly unsavedSession?: boolean;
  }): Promise<{
    readonly systemPrompt: string;
    readonly sections: SectionedSystemPrompt['sections'];
    readonly defaultPrompt: SectionedSystemPrompt;
  }> {
    const buildInput = {
      session: input.session,
      agent: input.agent,
      isSessionFirstTurn: input.isSessionFirstTurn === true,
      ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
      preview: { override: null },
    };
    const scoped = input.unsavedSession ? buildInput : await this.workspaceRoots.scope(buildInput);
    const source = this.options.promptSnapshots;
    const promptRead = source ? { source, snapshot: await source.capture() } : undefined;
    const shell = input.unsavedSession
      ? undefined
      : await this.resolveAgentShell?.(input.session.sessionId);
    const built = await this.withBuiltinSnapshotFallback(promptRead, (scope) =>
      this.buildForPromptScope(scoped, scope, shell),
    );
    const defaultPrompt = composeSystemPromptSections(built.composeFacts);
    if (!input.override) {
      return { systemPrompt: defaultPrompt.text, sections: defaultPrompt.sections, defaultPrompt };
    }
    const draftFacts = {
      ...built.composeFacts,
      overrides: mergePromptOverrides(this.options.systemPromptOverrides, input.override),
    };
    const skills = await this.planSkillCatalog({
      input: scoped,
      config: this.options.config(),
      ...built.skillCatalogScope,
      promptFacts: draftFacts,
      skillsOff: input.override.layers.skills === false,
    });
    const prompt = composeSystemPromptSections({ ...draftFacts, skillsCatalog: skills.catalog });
    return { systemPrompt: prompt.text, sections: prompt.sections, defaultPrompt };
  }

  private async resolveTurnModel(
    config: LocalConversationRuntimeConfig,
    turnInput: AgentConfigBuildInput,
    frozenModel: ReturnType<typeof savedSessionModel>,
    frozenSession: SessionContext,
  ): Promise<IAgentConfig['model']> {
    const canRepair =
      turnInput.session.sessionKind !== 'task' ||
      !frozenModel ||
      isLegacyMinimaxProvider(config, frozenModel.providerId);
    const repair = canRepair ? this.sessionModelRepairFor(turnInput) : undefined;
    let selection = await resolveTurnModelSelection({
      config,
      tuiProductPolicy: this.options.tuiProductPolicy,
      session: frozenSession,
      ...(turnInput.model ? { requested: turnInput.model } : {}),
      ...(repair ? { repair } : {}),
      ...(this.options.modelRepairLogger ? { logger: this.options.modelRepairLogger } : {}),
      pin: turnInput.sessionModelPin,
    });
    const acceptedModel =
      frozenModel?.providerId === selection.providerId && frozenModel.modelId === selection.modelId
        ? frozenModel
        : undefined;
    selection = withFrozenParameters(selection, turnInput.model, acceptedModel);
    return withFrozenSessionModelLimits(
      modelRefForSelection(
        config,
        selection,
        this.options.implicitCustomProviderThinking === true,
        usesLegacyFrozenSelection(turnInput.model, acceptedModel),
      ),
      frozenSession,
      selection,
      frozenModel !== undefined && usesSavedModelLimits(turnInput, config, selection.providerId),
    );
  }

  private async readSavedModel(
    input: AgentConfigBuildInput,
    binding: TaskSessionBinding | undefined,
  ): Promise<ReturnType<typeof savedSessionModel>> {
    if (binding?.definition.definitionVersion === 2) return binding.definition.model;
    if (input.session.sessionKind === 'task' || input.model || !input.session.effectiveModel)
      return undefined;
    const historical = await this.taskSessionBindings?.readSessionAgentRouting?.(
      input.session.sessionId,
    );
    const definition = historical?.definition?.definition;
    return savedSessionModel(
      input.session,
      definition?.definitionVersion === 2 ? definition.model : undefined,
    );
  }

  private async renderProfileForTurn(input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly isSessionFirstTurn: boolean;
    readonly promptRead?: PromptReadScope;
    readonly ptcRequested?: boolean;
    readonly ptcStoreRequested?: boolean;
  }): Promise<{
    readonly profile?: LocalAgentExecutionProfile;
    readonly binding?: TaskSessionBinding;
  }> {
    const source = this.options.profile;
    if (!source) return {};
    const binding = await this.readOrBackfillTaskBinding(input.session);
    const profile = await source.render({
      ...input,
      ...(binding ? { agentBinding: binding } : {}),
    });
    return {
      profile,
      ...(binding ? { binding } : {}),
    };
  }

  private async readOrBackfillTaskBinding(
    session: SessionContext,
  ): Promise<TaskSessionBinding | undefined> {
    if (session.sessionKind !== 'task') return undefined;
    return this.taskSessionBindings?.ensureSessionAgentDefinition(session.sessionId);
  }
}

/** The Turn owner reads/captures one immutable Session snapshot, never a repository. */
export interface TaskSessionBindingCapability {
  ensureSessionAgentDefinition(sessionId: string): Promise<TaskSessionBinding | undefined>;
  /** Historical model compatibility only; never captures or supplies the ordinary Agent profile. */
  readSessionAgentRouting?(sessionId: string): Promise<
    | {
        readonly definition?: TaskSessionBinding;
      }
    | undefined
  >;
}

type AgentConfigBuildInput = {
  /** Auxiliary request only: disable thinking when supported, otherwise use its lowest effort. */
  readonly minimumThinking?: boolean;
  /** Title request only: on the official managed route, use the configured default Flash model + low effort. */
  readonly useOfficialTitleModel?: boolean;
  readonly session: SessionContext;
  readonly agent: AgentExecutionSnapshot;
  readonly turnId?: string;
  readonly model?: LocalAgentModelOverride;
  readonly isSessionFirstTurn: boolean;
  readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  readonly clientIntent?: string;
  /** Internal Greeting scope captured before its content was rendered. */
  readonly promptRead?: PromptReadScope;
  /**
   * A real Turn: may start or advance the Session's skill catalog window. Side builds
   * (manual compaction, title, advisor, Context Debug) only read it.
   */
  readonly commitSkillCatalog?: boolean;
  /** A real Turn may pin the Session's model; side builds omit it. */
  readonly sessionModelPin?: SessionModelPinRequest;
  /** Whether the Session's stored history carries a skill-availability update; see `planSkillCatalogWindow`. */
  readonly skillCatalogHistoryHasNotice?: () => boolean;
  /**
   * Preview only: the override decision to apply instead of reading the file
   * (`null` applies none), and no Session model repair.
   */
  readonly preview?: { readonly override: SystemPromptOverrideFacts | null };
};

const PLAN_MODE_WORKFLOW_PROMPT_KEYS = ['workflow/plan-mode/agent-entry.md'] as const;

async function validateWorkflowPromptScope(scope: PromptReadScope | undefined): Promise<void> {
  if (!scope) return;
  for (const key of PLAN_MODE_WORKFLOW_PROMPT_KEYS) {
    const result = await scope.source.read(scope.snapshot, key);
    if (result.kind === 'invalid') {
      throw new PromptSnapshotInvalidError(`Workflow prompt cannot be read: ${key}`);
    }
  }
}

async function readRetryContinuationPrompt(
  scope: PromptReadScope | undefined,
  input: AgentConfigBuildInput,
): Promise<string | undefined> {
  if (input.clientIntent !== 'retry-continuation') return undefined;
  if (!scope) return DEFAULT_RETRY_CONTINUATION_PROMPT;
  const result = await scope.source.read(scope.snapshot, RETRY_CONTINUATION_PROMPT_KEY);
  if (result.kind === 'found') return result.content;
  if (result.kind === 'missing') return DEFAULT_RETRY_CONTINUATION_PROMPT;
  throw new PromptSnapshotInvalidError(
    `Desktop task prompt cannot be read: ${RETRY_CONTINUATION_PROMPT_KEY}`,
  );
}

/**
 * The same Session mode that becomes agentConfig.ptc_enabled, which the tool
 * catalog reads, so the prompt's PTC section and the PTC catalog are decided
 * from one fact on every build of this Session (Turns, compaction, title,
 * Context Debug) and the prompt prefix does not depend on what started the Turn.
 */
function ptcRequestedField(runtimeFacts: Pick<AgentRuntimeFacts, 'ptcEnabled'>): {
  readonly ptcRequested?: true;
} {
  return runtimeFacts.ptcEnabled ? { ptcRequested: true } : {};
}

/**
 * The store line of the PTC section, from the runtime's one `beta.ptcStore` decision —
 * the same getter the Agent Host reads its store from, so the prompt never names
 * `store` on a Host that has none.
 */
function ptcStoreRequestedField(requested: boolean): { readonly ptcStoreRequested?: true } {
  return requested ? { ptcStoreRequested: true } : {};
}

async function loadPromptLayers(parameters: {
  readonly input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
    readonly isSessionFirstTurn: boolean;
    readonly desktopCapabilities?: AgentHostTurnCapabilityView;
  };
  readonly config: LocalConversationRuntimeConfig;
  readonly runtimeFacts: AgentRuntimeFacts;
  readonly options: LocalAgentConfigBuilderOptions;
  readonly staticPrompts: LocalStaticPromptReader;
  readonly nowMs: () => number;
  /** Rendered by the V2 Agent owner; replaces the static identity layers. */
  readonly profile?: LocalAgentExecutionProfile;
  readonly memoryProvider?: CoordinatorMemoryProvider;
}): Promise<LoadedPromptLayers> {
  const { input, config, runtimeFacts, options, staticPrompts, nowMs, profile, memoryProvider } =
    parameters;
  const skillFacts = withOperatorToolsBlocked(runtimeFacts, profile);
  const executionScope = createExecutionScope(input.session, skillFacts, profile, {
    miniappAvailable: options.miniappAvailable === true,
    pptPreviewAvailable: options.pptPreviewAvailable === true,
    pluginRecommendationAvailable: options.pluginRecommendationAvailable === true,
    ...(options.namespacedSkillGates ? { namespacedSkillGates: options.namespacedSkillGates } : {}),
  });
  const capabilityOptions = createPromptCapabilityOptions(input.agent, runtimeFacts, profile);
  const memoryFacts = loadMemoryFacts({
    session: input.session,
    config,
    options,
    runtimeFacts,
    nowMs,
    profile,
  });
  // The Agent owner already rendered core/surface prompts for this turn, so the
  // static asset layers only run for hosts without an injected profile source.
  const staticIdentity = profile
    ? Promise.resolve({ basePrompt: '', sessionPrompt: '' })
    : readStaticIdentity(input, runtimeFacts, staticPrompts, capabilityOptions);
  const loaded = await Promise.all([
    staticIdentity,
    isCoordinatorProfile(profile)
      ? Promise.resolve('')
      : staticPrompts.readProjectInstructions(
          input.session.workspaceDir,
          projectInstructionsRoot(input.session),
        ),
    staticPrompts.readGlobalInstructions?.(config.dataDir) ?? Promise.resolve(''),
    memoryFacts,
    options.skills.listRuntimeSkills(executionScope),
    options.skills.listCatalogEntries(executionScope),
    usesCoordinatorMemoryPipeline(profile)
      ? (memoryProvider?.({ sessionId: input.session.sessionId }) ?? Promise.resolve(''))
      : Promise.resolve(''),
  ]);
  const [
    { basePrompt, sessionPrompt },
    projectInstructions,
    globalInstructions,
    memory,
    skills,
    registryCatalogEntries,
    coordinatorMemory,
  ] = loaded;
  // The Agent's `skills` preloads Skills and does not limit them: the catalog
  // lists every ready Skill (README "Desktop Local Agent 定义").
  const standaloneNames = new Set(skills.skills.map((skill) => normalizedSkillName(skill.name)));
  const hideCodeReviewSkill = suppressesCodeReviewSkill(input.session);
  const inactiveHostCapabilityPlugins = inactiveComputerUsePlugins(
    input.desktopCapabilities,
    skillFacts,
  );
  const desktopSkills = (input.desktopCapabilities?.skills ?? []).filter((skill) => {
    const name = normalizedSkillName(skill.name);
    return (
      !(hideCodeReviewSkill && name === CODE_REVIEW_SKILL_NAME) &&
      !standaloneNames.has(name) &&
      !inactiveHostCapabilityPlugins.has(skill.pluginName)
    );
  });
  return {
    basePrompt,
    sessionPrompt,
    projectInstructions,
    globalInstructions,
    memory,
    coordinatorMemory,
    skills,
    catalogEntries: [
      ...registryCatalogEntries,
      ...desktopSkills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        builtin: false,
      })),
    ],
    desktopPluginSkills: desktopSkills.map((skill) => ({
      pluginName: skill.pluginName,
      name: skill.name,
    })),
  };
}

function createExecutionScope(
  session: SessionContext,
  runtimeFacts: AgentRuntimeFacts,
  profile: LocalAgentExecutionProfile | undefined,
  hostFeatures: PromptHostFeatures,
): LocalPromptSkillScope {
  return {
    agentName: profile?.resourceReadRef ?? runtimeFacts.resourceAgentName,
    ...profileResourceScope(profile),
    workspaceDir: session.workspaceDir,
    ...builtinSkillScope(session, runtimeFacts),
    ...profileSelectionScope(profile),
    ...runtimeFeatureScope(session, runtimeFacts, profile, hostFeatures),
    ...namespacedSkillScope(session, runtimeFacts, profile, hostFeatures),
  };
}

function profileResourceScope(profile: LocalAgentExecutionProfile | undefined) {
  return {
    ...(profile?.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(profile?.skipAgentResolution ? { skipAgentResolution: true } : {}),
    ...(profile?.expectedAgentInstanceId
      ? { expectedAgentInstanceId: profile.expectedAgentInstanceId }
      : {}),
  };
}

function builtinSkillScope(session: SessionContext, runtimeFacts: AgentRuntimeFacts) {
  const builtinSkillNames = builtinSkillNamesFor(session, runtimeFacts);
  return builtinSkillNames ? { builtinSkillNames } : {};
}

function builtinSkillNamesFor(
  session: SessionContext,
  runtimeFacts: AgentRuntimeFacts,
): readonly string[] | undefined {
  if (!suppressesCodeReviewSkill(session)) return runtimeFacts.builtinSkillNames;
  return runtimeFacts.builtinSkillNames?.filter(
    (name) => normalizedSkillName(name) !== CODE_REVIEW_SKILL_NAME,
  );
}

function profileSelectionScope(profile: LocalAgentExecutionProfile | undefined) {
  return {
    ...(profile
      ? {
          agentPolicy: {
            canonicalRole: profile.canonicalViewName,
            builtinAgent: profile.provenance.source !== 'custom',
            // The same trusted declaration the tool catalog reads, so the
            // Skill catalog and the `skill` tool agree on who coordinates.
            ...(isCoordinatorAgent(trustedProfileCoordination(profile))
              ? { coordinator: true }
              : {}),
            capabilities: toResolvedAgentCapabilities(profile.capabilityCeiling),
          },
        }
      : {}),
  };
}

function runtimeFeatureScope(
  session: SessionContext,
  runtimeFacts: AgentRuntimeFacts,
  profile: LocalAgentExecutionProfile | undefined,
  hostFeatures: PromptHostFeatures,
) {
  const interactive = profile?.surface === 'interactive';
  return {
    ...(runtimeFacts.exposeComputerUseActive
      ? { computerUseActive: runtimeFacts.computerUseActive }
      : {}),
    ...(hostFeatures.pptPreviewAvailable && interactive ? { pptPreviewAvailable: true } : {}),
    ...(hostFeatures.miniappAvailable && interactive ? { miniappAvailable: true } : {}),
    ...(hostFeatures.pluginRecommendationAvailable && interactive && exposesPluginDiscovery(session)
      ? { pluginRecommendationAvailable: true }
      : {}),
    ...(profile?.surface ? { surface: profile.surface } : {}),
  };
}

/** Plugin discovery runs in user conversations only, never in a Mini App's own Agent session. */
function exposesPluginDiscovery(session: SessionContext): boolean {
  return session.sessionKind === 'conversation' && !session.miniAppOrigin;
}

function createPromptCapabilityOptions(
  agent: AgentExecutionSnapshot,
  runtimeFacts: AgentRuntimeFacts,
  profile: LocalAgentExecutionProfile | undefined,
): { readonly builtinCapabilities?: ResolvedAgentCapabilities } {
  if (profile) {
    return { builtinCapabilities: toResolvedAgentCapabilities(profile.capabilityCeiling) };
  }
  return agent.builtinCapabilities ? { builtinCapabilities: runtimeFacts.builtinCapabilities } : {};
}

/**
 * A structured Review turn already runs the review workflow, so re-listing the
 * general-purpose `code-review` Skill only invites it to recurse into itself.
 * v1 derived this from `session.purpose` in `buildTurnAgentConfig`; the Agent
 * owner cutover moved turn config here, so the same rule lives here now.
 */
const CODE_REVIEW_SKILL_NAME = 'code-review';

/**
 * Trusted Plugins whose capability is Computer Use, while Computer Use is not active in this Turn
 * of a coordinator's Session or task (`hostCapabilityNeedsTools`). Their Skills only describe the
 * computer_* tools, so there they follow the Turn's Computer Use state like the built-in Computer
 * Use Skill does, instead of being loadable without the tools. Other Sessions list them as before.
 */
function inactiveComputerUsePlugins(
  capabilities: AgentHostTurnCapabilityView | undefined,
  facts: Pick<AgentRuntimeFacts, 'computerUseActive' | 'hostCapabilityNeedsTools'>,
): ReadonlySet<string> {
  if (!facts.hostCapabilityNeedsTools || facts.computerUseActive || !capabilities) return new Set();
  return new Set(
    capabilities.plugins
      .filter((plugin) => isTrustedHostCapabilityPlugin(plugin, 'computer-use'))
      .map((plugin) => plugin.name),
  );
}

/**
 * A trusted profile with `blockOperatorTools` (Bunny) never owns computer_* tools: the tool
 * catalog removes them whatever the Turn's Computer Use state is. Its Skill catalog reads the same
 * declaration, so it treats Computer Use as inactive and as a host capability that needs the tools.
 * Every other profile keeps its facts unchanged. Keep this in step with the operator-tool filter in
 * `shapeCoordinatorTools` (harness `local-turn-tool-authority.ts`), which this mirrors.
 */
function withOperatorToolsBlocked(
  facts: AgentRuntimeFacts,
  profile: LocalAgentExecutionProfile | undefined,
): AgentRuntimeFacts {
  if (trustedProfileCoordination(profile)?.blockOperatorTools !== true) return facts;
  return { ...facts, computerUseActive: false, hostCapabilityNeedsTools: true };
}

function suppressesCodeReviewSkill(session: SessionContext): boolean {
  return session.purpose?.startsWith('code-review:') === true;
}

function toResolvedAgentCapabilities(
  ceiling: LocalAgentExecutionProfile['capabilityCeiling'],
): ResolvedAgentCapabilities {
  return {
    persona: { enabled: ceiling.personaEnabled },
    tools: ceiling.tools ? [...ceiling.tools] : undefined,
    builtinTools: ceiling.builtinTools ? [...ceiling.builtinTools] : undefined,
    skills: ceiling.skills ? [...ceiling.skills] : undefined,
    features: { ...ceiling.features },
  };
}

async function readStaticIdentity(
  input: {
    readonly session: SessionContext;
    readonly agent: AgentExecutionSnapshot;
  },
  runtimeFacts: AgentRuntimeFacts,
  staticPrompts: LocalStaticPromptReader,
  capabilityOptions: { readonly builtinCapabilities?: ResolvedAgentCapabilities },
): Promise<{ readonly basePrompt: string; readonly sessionPrompt: string }> {
  const [basePrompt, sessionPrompt] = await Promise.all([
    staticPrompts.readBasePrompt(input.agent.agentRole, {
      includeAllLayer: input.agent.systemPromptIncludesBase !== true,
      ...capabilityOptions,
    }),
    staticPrompts.readSessionPrompt({
      sessionType: input.session.sessionType ?? 'root',
      agentName: runtimeFacts.resourceAgentName,
      ...(input.agent.agentConfigDir ? { agentConfigDir: input.agent.agentConfigDir } : {}),
      ...capabilityOptions,
    }),
  ]);
  return { basePrompt, sessionPrompt };
}

function loadMemoryFacts(input: {
  readonly session: SessionContext;
  readonly config: LocalConversationRuntimeConfig;
  readonly options: LocalAgentConfigBuilderOptions;
  readonly runtimeFacts: AgentRuntimeFacts;
  readonly nowMs: () => number;
  readonly profile: LocalAgentExecutionProfile | undefined;
}): Promise<SystemPromptMemoryFacts | undefined> {
  const { session, config, options, runtimeFacts, nowMs, profile } = input;
  const recallEnabled = session.memoryPolicy?.recallEnabled !== false;
  const writeEnabled = session.memoryPolicy?.writeEnabled !== false;
  if (usesCoordinatorMemoryPipeline(profile) || !options.memory) {
    return Promise.resolve(undefined);
  }
  // A migrated owner also reads its retired alias directories; the canonical
  // source stays first so USER.md and the tail budget keep one provenance.
  const sources = toMemoryPromptSources(
    profile ? profile.memoryReadAgentNames : [runtimeFacts.resourceAgentName],
  );
  return readMemoryPromptFacts(options.memory, sources, nowMs, {
    includeAgentMemory:
      isLegacyMemoryRecallEnabled(config.memory, runtimeFacts.resourceAgentName) &&
      recallEnabled &&
      sources.length > 0,
    includeWriteGuidance:
      !isMemoryV2Enabled(config.memory) &&
      config.memory?.enabled !== false &&
      writeEnabled &&
      profile?.surface !== 'task-child',
  });
}

/** Desktop facts for the harness system prompt; the harness owns order and format. */
function systemPromptFacts(scope: {
  readonly agent: AgentExecutionSnapshot;
  readonly sessionType: SessionContext['sessionType'];
  readonly layers: LoadedPromptLayers;
  readonly profile: LocalAgentExecutionProfile | undefined;
  readonly environment: SystemPromptEnvironmentFacts;
  readonly overrides: SystemPromptOverrides | undefined;
}): SystemPromptFacts {
  const { agent, layers, profile } = scope;
  const identity = {
    persona: profile?.persona ?? agent.persona,
    basePrompt: layers.basePrompt,
    surfacePrompt: profile?.surfacePrompt,
    sessionPrompt: layers.sessionPrompt,
    globalInstructions: layers.globalInstructions,
    projectInstructions: layers.projectInstructions,
  };
  return {
    ...identity,
    corePrompt: identityCorePrompt(profile?.corePrompt ?? agent.systemPrompt, identity),
    instructionsPreamble: INSTRUCTIONS_CONTEXT_PREAMBLE,
    overrides: scope.overrides,
    interactiveSurface:
      profile?.surface === undefined
        ? (scope.sessionType ?? 'root') === 'root'
        : profile.surface !== 'task-child',
    runtimeRules: desktopRuntimeRules(process.platform),
    environment: scope.environment,
    memory: layers.memory,
    // The skill catalog window fills it in; see `planPromptSkillCatalog`.
    skillsCatalog: '',
    coordinatorIdentity: isCoordinatorProfile(profile),
    coordinatorMemory: layers.coordinatorMemory,
  };
}

/** Without any identity layer the Agent still gets a minimal role statement. */
function identityCorePrompt(
  corePrompt: string,
  layers: Readonly<Record<string, string | undefined>>,
): string {
  const hasIdentity = [corePrompt, ...Object.values(layers)].some((layer) => layer?.trim());
  return hasIdentity ? corePrompt : FALLBACK_IDENTITY;
}

/** A Windows Host also gets the install and line-ending rules. */
function desktopRuntimeRules(hostPlatform: NodeJS.Platform): SystemPromptRuntimeRules {
  return {
    harness: [
      `- ${SYSTEM_REMINDER_DESCRIPTION}`,
      FILE_OPERATION_RULES,
      ...(hostPlatform === 'win32' ? [WINDOWS_HOST_RULES] : []),
    ].join('\n'),
    responseStyle: LANGUAGE_RULES,
    preamble: TOOL_CALL_PREAMBLE_REMINDER,
  };
}

function resolveAgentRuntimeFacts(
  agent: AgentExecutionSnapshot,
  config: LocalConversationRuntimeConfig,
  session: Pick<SessionContext, 'toolCallMode'>,
): AgentRuntimeFacts {
  return {
    resourceAgentName: agent.resourceAgentName?.trim() || agent.agentName,
    builtinCapabilities:
      agent.builtinCapabilities ?? resolveAgentCapabilities(config.agents?.default),
    ...(agent.builtinSkillNames ? { builtinSkillNames: agent.builtinSkillNames } : {}),
    computerUseActive: agent.computerUseActive === true,
    exposeComputerUseActive: agent.computerUseActive !== undefined,
    // Fixed at Session creation and refreshed only after a summary compaction (beta.ptc resolved
    // for the build then), so toggling beta.ptc never changes an ongoing conversation's prompt
    // prefix.
    ptcEnabled: session.toolCallMode === 'ptc',
  };
}

type ResolvedAgentShell = NonNullable<SessionContext['agentShell']>;

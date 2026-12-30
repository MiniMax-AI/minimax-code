export * from './agent-host/index.js';
export * from './compute/index.js';
export * from './context-usage/index.js';
export * from './contracts/session.js';
export * from './engine/index.js';
export * from './agent-host/runner/input-safety.js';
export * from './agent-host/runner/gateway/safety-withdrawal.js';
export {
  type HostCapabilityAdapter,
  type HostCapabilityResolver,
} from './agent-host/assembly/host-capability/contracts.js';
export {
  getHostCapabilityTarget,
  HostCapabilityRegistry,
} from './agent-host/assembly/host-capability/registry.js';
export {
  prepareSteeringTeardownCanonicalInput,
  type BackgroundReminderFacts,
} from './agent-host/assembly/local-turn-input-preparation.js';
export {
  prepareLocalInlineMedia,
  type LocalAttachmentImageEncoding,
} from './agent-host/preparation/inline-media.js';
export {
  type LocalConfigHookSource,
  type LocalPluginHookConfig,
} from './agent-host/assembly/local-turn-plugin-hooks.js';
// Hosts build `LocalPluginHookConfig.runner` from the harness entry and may inject the executor.
export {
  PluginHookRunner,
  type PluginHookCommandExecution,
  type PluginHookCommandExecutor,
  type PluginHookCommandOutcome,
} from '@mavis/plugin-hooks';
export {
  createLocalTurnToolCatalogInput,
  isPtcEnabledInAgentConfig,
  readAdvisorBinding,
  readAdvisorToolBinding,
  readAgentProfile,
  readTrustedAgentCoordination,
  resolveAdmittedThreadGoalToolNames,
  type LocalTurnToolCatalogBuildInput,
  type LocalTurnToolCatalogSource,
} from './agent-host/assembly/local-turn-tool-catalog-source.js';
export {
  type FileApiUploadKey,
  type FileApiUploadStore,
  type FileApiUploadStoreSource,
  type MessagesFileApiPatcherLogger,
} from './agent-host/assembly/payload/messages-file-api-patcher.js';
export {
  createPluginAgentRoster,
  pluginAgentKey,
  pluginMcpRuleSubject,
  type ActivationIdentity,
  type AgentHostTurnHostBinding,
  type AgentHostTurnPluginAgent,
  type AgentHostTurnPluginAgentRoster,
  type PluginMcpRuleSubject,
} from './agent-host/assembly/turn-capability-lifecycle.js';
// The Turn's Plugin MCP rule subjects; local-runtime-v2 builds its gate input through the
// harness root entrypoint only (its own agent-host barrel no longer forwards them).
export {
  isTrustedHostCapabilityPlugin,
  pluginMcpRuleSubjectsInput,
} from './agent-host/assembly/local-turn-plugin-capabilities.js';
export { captureAgentHostSteeringInput } from './agent-host/canonical-user-input.js';
export { readCompactionCommitMetadata } from './agent-host/compaction/compaction-commit-metadata.js';
// The dedicated compaction-model seam: local-runtime-v2 resolves the model and builds the
// binding, and reaches these contracts through the harness root entrypoint only.
export type {
  CompactionModelBinding,
  CompactionModelPrepareInput,
  CompactionModelRole,
  CompactionModelSource,
} from './agent-host/compaction/contracts.js';
export {
  renderAgentSkillPreload,
  type AgentSkillPreloadInput,
  type AgentSkillPreloadTrigger,
} from './agent-host/tools/agent-skill-preload.js';
export { createSkillReceiptStore } from './agent-host/assembly/local-turn-tool-managed-skills.js';
export {
  messagesCarrySessionId,
  SESSION_IDENTITY_REMINDER_CUSTOM_TYPE,
} from './agent-host/compaction/session-identity.js';
export {
  BACKGROUND_CADENCE_REMINDER_CUSTOM_TYPE,
  isBackgroundTaskReadSettlement,
  parseBackgroundTaskDeliveryOrigin,
  parseBackgroundTaskOriginMetadata,
  readBackgroundTaskOriginMetadata,
} from './agent-host/contracts.js';
export {
  type BackgroundCadenceReminder,
  type MemorySummaryContextLoader,
  type ProductRequestHooks,
  type ProductRequestTurn,
} from './agent-host/execution/contracts.js';
export { escapeQuotedTags } from './agent-host/execution/model-hooks/system-reminder-tags.js';
export { isAbandonedStreamClosingMessage } from '@mavis/agent-core/protocol';
export { isFinalResponse } from './agent-host/execution/model-hooks/product-request-hooks.js';
export {
  McpToolResultHistoryExternalizer,
  type McpToolResultHistoryExternalizerOptions,
} from './agent-host/execution/mcp-tool-result-history-externalizer.js';
export {
  isModelOutputReviewed,
  type ModelOutputReviewPolicy,
} from './agent-host/execution/turn-execution-policy.js';
export {
  escapeJsonForSystemReminder,
  formatBackgroundCadenceReminderContent,
  formatTodoCadenceReminderContent,
  validateCanonicalHistoryMessages,
  type BackgroundCadenceReminderDetails,
} from './agent-host/history/canonical-history-validation.js';
export { inspectContinuationHistory } from './agent-host/history/continuation-history.js';
export {
  adoptDetachedSemanticValue,
  captureSemanticSnapshot,
} from './agent-host/history/semantic-identity.js';
export {
  type CanonicalContinuationState,
  type CanonicalHistoryCompactionChange,
  type CanonicalHistorySnapshot,
} from './agent-host/history/contracts.js';
export {
  resolveAgentPromptSurface,
  resolveAgentMentionSurface,
} from './agent-host/preparation/agent-prompt-surface.js';
export { agentShellInstructions } from './agent-host/preparation/config/agent-shell-context.js';
export {
  DEFAULT_OUTPUT_REVISION_INSTRUCTION,
  DEFAULT_RETRY_CONTINUATION_PROMPT,
} from './agent-host/preparation/config/prompt-templates.js';
export {
  type ContextUsagePromptRange,
  type CredentialedModelConfig,
  type LocalAgentCapabilityCeiling,
  type LocalAgentConfigurationSelection,
  type LocalAgentExecutionProfile,
  type LocalPromptSkill,
  type LocalPromptSkillCatalogEntry,
  type LocalPromptSkillReader,
  type LocalPromptSkillScope,
  type ModelCredential,
  type ResolvedModelConfig,
  type TurnOutputContract,
  type TurnRuntimeFactSource,
} from './agent-host/preparation/contracts.js';
export {
  composeSystemPrompt,
  composeSystemPromptSections,
  type SectionedSystemPrompt,
} from './agent-host/preparation/system-prompt/compose-system-prompt.js';
export {
  PROMPT_OVERRIDE_REMINDERS_OFF_KEY,
  promptOverrideTurnFields,
  readPromptOverrideTurnFacts,
  type PromptOverrideTurnFacts,
  type PromptOverrideTurnFields,
} from './agent-host/preparation/prompt-override-turn-fields.js';
export {
  exportSkillCatalogSession,
  messagesHaveSkillAvailabilityNotice,
  planPromptSkillCatalog,
  restoreSkillCatalogSession,
  type SkillCatalogSessionRecord,
  type SkillCatalogUsageSource,
  type SkillCatalogWindowMetrics,
} from './agent-host/preparation/system-prompt/skill-catalog-window.js';
export {
  type ComposedPrompt,
  type SystemPromptAgentMemory,
  type SystemPromptDailyNote,
  type SystemPromptEnvironmentFacts,
  type SystemPromptFacts,
  type SystemPromptMemoryBlockWording,
  type SystemPromptMemoryFacts,
  type SystemPromptMemoryTopic,
  type SystemPromptLayerSwitches,
  type SystemPromptOverrides,
  type SystemPromptRuntimeRules,
  type SystemPromptSection,
} from './agent-host/preparation/system-prompt/contracts.js';
export { readSessionAgentExecutionSnapshot } from './agent-host/preparation/session-agent-execution-snapshot.js';
export { observeAgentTurnSetupStage } from './agent-host/preparation/turn-preflight.js';
export {
  isHandedBackOnClose,
  isPreemptingUserSteering,
  isTeardownDurableSteeringProducer,
  isUserSteeringProducer,
  type AgentHostCloseOptions,
} from './agent-host/runner/contracts.js';
export {
  evaluatePromptSuggestionPolicy,
  PROMPT_SUGGESTION_VERSION,
  promptSuggestionInstruction,
  type PromptSuggestionPolicy,
  type PromptSuggestionPolicyDecision,
  type PromptSuggestionPolicyRefusal,
} from './agent-host/runner/prompt-suggestion/prompt-suggestion-policy.js';
export {
  createPromptSuggestionService,
  type PromptSuggestionAttemptContext,
  type PromptSuggestionReadResult,
  type PromptSuggestionReadStatus,
  type PromptSuggestionResult,
  type PromptSuggestionServiceOptions,
  type PromptSuggestionTurnPort,
} from './agent-host/runner/prompt-suggestion/prompt-suggestion-service.js';
export { defaultPtcWorkerUrl } from './agent-host/runner/ptc/quickjs-executor.js';
export {
  createMiniAppQualityReviewer,
  type MiniAppQualityReviewPort,
} from './agent-host/runner/miniapp/miniapp-quality-reviewer.js';
export { hasExplicitDialogueCountConflict } from './agent-host/runner/miniapp/miniapp-dialogue-count.js';
export {
  assistantReplyProgress,
  hasVisibleAssistantText,
  type AssistantReplyProgress,
} from './agent-host/runner/output/send-to-user-display-projection.js';
export {
  sendToUserCalls,
  type SendToUserCallFact,
} from './agent-host/runner/output/send-to-user-call-ledger.js';
export {
  type HarnessSafetyConfig,
  type SafetyCheck,
  type SafetyCheckInput,
  type SafetyPolicy,
  type SafetyStage,
  type SafetyUnavailableCause,
  type SafetyVerdict,
} from './agent-host/safety/contracts.js';
export { DEFAULT_SAFETY_POLICY } from './agent-host/safety/policy.js';
export { createBackgroundCadenceReminder } from './agent-host/runner/reminder/background-cadence-reminder.js';
export { fitsReminderInFinalRequest } from './agent-host/runner/reminder/reminder-admission.js';
export { createSessionIdentityReminderHook } from './agent-host/runner/reminder/session-identity-reminder.js';
export { createTodoCadenceReminderHook } from './agent-host/runner/reminder/todo-cadence-reminder.js';
export {
  hasComputerUseHistory,
  isComputerUseInvocation,
  readComputerUseInvocationArgs,
} from './agent-host/runner/eval-reporter.js';

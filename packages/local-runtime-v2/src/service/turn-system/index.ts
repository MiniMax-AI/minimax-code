export type {
  AbortTurnInput,
  AbortTurnResult,
  ActivateTurnResult,
  AgentHostInputAttachment,
  AgentHostTurnProvenance,
  AgentHostTurnOutcome,
  AgentHostUserInput,
  ConversationEditAdmissionInput,
  ConversationEditAdmissionResult,
  ContinueTurnInput,
  ContinueTurnResult,
  CoordinatorTurnExtension,
  FrozenSideChatHistory,
  PreparedSideChatHistory,
  SideChatHistoryPreparationInput,
  HistoryForkBoundaryInput,
  HistoryForkBoundaryInspection,
  HistoryForkInput,
  HistoryForkResult,
  HistoryRewindInput,
  HistoryRewindResult,
  InitializeTurnSystemOptions,
  InspectTurnContinuationResult,
  RequestCompactionResult,
  QueueDispatchDisposition,
  QueueSubmissionRejectionDelivery,
  QueueSteerConsumeOutcome,
  QueueSteerControl,
  QueueSteerDispatchResult,
  SideMessageDeliveryResult,
  SideMessageFallbackEvent,
  SideMessageRaceReason,
  SteerDeliveryFaultKind,
  SteerDeliveryFaultPort,
  SteerSessionInput,
  SteerSessionResult,
  SubmitTurnResult,
  UndeliveredSideMessage,
  UndeliveredSideMessageRecord,
  UndeliveredSideMessageRecorder,
  SideMessageDeliveryCallOptions,
  SubmitTurnSubmission,
  TurnService,
  TurnContinuationState,
  TurnAdmissionPolicy,
  TurnActivationSubmission,
  TurnSubmissionPreparation,
  TurnSubmissionPreparationResult,
  TurnDiffRewindOutcome,
  TurnRewindProjectionCapability,
  TurnSystemOwner,
  TurnSystemSessionCapabilities,
} from './contracts.js';
export type { TurnOutputContract } from '@mavis/harness';
export { isPreemptingUserSteering, isUserSteeringProducer } from '@mavis/harness';
export { steeringReceiptId } from './steering-identity.js';
export { digestTurnInput } from './execution/turn-input-identity.js';
export { THREAD_GOAL_PAUSED_ABORT_REASON } from './execution/queue-pause-on-abort.js';
export { BUNNY_CONTEXT_RESET_REASON } from './execution/context-reset/requests.js';
export {
  createSystemResumeDetector,
  type SystemResumeDetector,
  type SystemResumeDetectorOptions,
} from './network-recovery/system-resume-detector.js';
export { BunnyContextResetError } from '@mavis/harness';
export { contextResetSessions } from './runtime/emergency/context-reset.js';
export { agentHostModelFromQueue, queueModelFromAgentHost } from './agent-host/index.js';
export {
  parseBackgroundTaskDeliveryOrigin,
  parseBackgroundTaskOriginMetadata,
} from '@mavis/harness';
export { queueClaimDeliveryInput } from './queue.dispatcher.js';
export { composeTurnAdmissionPolicies } from './admission-contracts.js';
export {
  createDesktopSubagentConcurrency,
  DESKTOP_SUBAGENT_CONCURRENCY_LIMIT,
  DESKTOP_SUBAGENT_CONCURRENCY_REJECTION,
  type DesktopSubagentConcurrency,
} from './execution/subagent-concurrency-admission.js';
export { initializeTurnSystem } from './initialize.js';
export { createSteerFaultFilePort } from './execution/steering/side-message/steer-fault-file.adapter.js';
export {
  createTurnFaultFilePort,
  TURN_FAULT_HOLD_CAP_MS,
  type TurnFaultPort,
} from './execution/turn-controller/turn-fault-file.adapter.js';
export {
  createStateDeltaMessage,
  FrozenTurnPrefixes,
  isStateDeltaMessage,
  MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
  RECALL_POINTERS_CUSTOM_TYPE,
  RECALL_POINTERS_HEADER,
  RECALL_POINTERS_HEADING,
  resolvePromptCacheTtlMs,
  STATE_DELTA_CUSTOM_TYPE,
  STATE_DELTA_MESSAGE_ID_PREFIX,
  type PrefixRefreshReason,
  type TurnStateLayerInput,
  type TurnStateLayerPort,
  type TurnStatePrefixFacts,
} from '@mavis/harness';
export { createSideMessageFallbackLog } from './execution/steering/side-message/fallback-log.js';
export * from '../memory-system/index.js';
export * from './persistence/global-instructions.js';
export {
  createLocalStaticPromptReader,
  resolveRuntimeLocale,
} from './agent-host/preparation/index.js';
export { scopeAgentExtension, type ExtensionTurn } from '@mavis/harness';
export { readPromptOverrideTurnFacts } from '@mavis/harness';
export { readLocalInstructionSources } from './agent-host/preparation/static-prompt-reader.js';
export {
  requireAgentRuntime,
  requireHarnessHistory,
  requireTurnSystem,
} from './lifecycle/runtime-initialization-guards.js';
export {
  composeTurnSubmissionPreparations,
  createGoalTurnSubmissionPreparation,
  createSubmissionMemoryMetricsPreparation,
} from './execution/submission-preparation.js';
export {
  hasPriorityUserQueueItem,
  isUserQueueInput,
  resolveMessageAuthorship,
  resolveGenuineUserQueryText,
} from './execution/message-query-authorship.js';
export { DEFAULT_RETRY_CONTINUATION_PROMPT } from '@mavis/harness';
export { createProductionSessionTitleModel } from './execution/model-text-completion.js';
export {
  HistoryMutationError,
  type HistoryMutationErrorCode,
} from './lifecycle/history-mutation-capability.js';
export { createPtcStoreDecision } from './lifecycle/ptc-session-store-composition.js';
export { combineAgentEventObservers } from '@mavis/harness';
export {
  createLocalAgentHost,
  createProductionAgentPreparation,
  createGlobalMemoryModelCompletion,
  createMemoryContextCompactor,
  createProductionRootArchiveTitleModel,
  createSessionLLMRetryEventObserver,
  createContentReviewSlowEventObserver,
} from './production-composition.js';
export type {
  CreateLocalAgentHostOptions,
  MemoryModelKind,
  ProductionAgentPreparation,
  ProductionAgentProductCapabilities,
  ProductionSessionTitleProductCapabilities,
} from './production-composition.js';
export {
  createLocalNetworkRecovery,
  NETWORK_OFFLINE_WAIT_LIMIT_MS,
  type LocalNetworkRecovery,
  type OfflineCheck,
  type OfflineWaitObserver,
} from './network-recovery/local-network-recovery.js';
export type { ToolResultCompactionConfig } from '@mavis/harness/compaction';
export type { LocalAgentHostComposition } from './agent-host/local-agent-host-binding.js';
export type {
  CoordinatorConfigRepairPort,
  EmergencyFailureCategory,
  EmergencyHandlingLevel,
  EmergencyStore,
  SegmentContextConfig,
  SegmentLedgerHeaderSection,
  SegmentLedgerPort,
  SegmentRecordFactsSource,
  SegmentSearchIndexPort,
  SegmentSpaceHighlightsPort,
  SegmentStatusViewPort,
  SegmentMediaDescriptionStore,
  SegmentTraceSink,
} from './compaction/segment/ports.js';
export { LEDGER_REVIEW_REFUSED } from './compaction/segment/ports.js';
export type { ResolvedMediaDescription } from './compaction/segment/algorithm/segment-rebuild.js';
export type { SegmentCompactionFeaturePorts } from './compaction/segment/composition.js';
export {
  emergencyPayload,
  emergencyRebuildInEffect,
  traceEmergency,
} from './compaction/segment/trace.js';
export { createEmergencyArtifacts } from './runtime/emergency/emergency-state.repository.js';
export type { SegmentSpaceHighlightView } from './compaction/segment/algorithm/contracts.js';
export { defaultSegmentRecordFacts } from './compaction/segment/algorithm/transcript.js';
export {
  ModelRouteAvailabilityError,
  createSessionModelRepair,
  queuedTurnPinsSessionModel,
  type SessionModelRecordMutator,
  type SessionModelRepairCapability,
  type SessionModelRepairLogger,
} from './agent-host/preparation/session-model-selection.js';
export {
  AgentHostTurnCapabilityLifecycle,
  createPluginAgentRoster,
  pluginMcpRuleSubject,
  type ActivationIdentity,
  type PluginMcpRuleSubject,
  type AgentHostTurnCapabilityProvider,
  type AgentHostTurnCapabilityView,
  type AgentHostTurnPluginAgent,
  type AgentHostTurnPublicationPort,
  type AgentHostTurnRuntimeToolBinding,
  type AgentHostTurnToolMode,
} from '@mavis/harness';
export {
  ADVISOR_TOOL_NAME,
  createLocalAgentCapabilitySelector,
  filterLocalTurnCapabilityInventory,
  isAgentSelectorMcpToolName,
  isLocalTurnBuiltinToolAllowed,
  resolveToolsAllowlistScope,
  type FilteredLocalTurnCapabilityInventory,
  type LocalAgentCapabilitySelector,
  type LocalTurnAgentProfileFacts,
  type LocalTurnRawToolSources,
  withUserQuestionTools,
} from '@mavis/harness';
export { readTrustedAgentCoordination } from '@mavis/harness';
export type {
  AgentEventBestEffortObserver,
  AgentEventContext,
  AgentHostSteeringMessage,
  LocalTurnAskUserPolicySource,
  LocalTurnToolPolicyGuard,
  TurnRequestControl,
  TurnRequestControlResolver,
  TurnUsageRecorderResolver,
} from '@mavis/harness';
export type {
  AgentExecutionSource,
  AgentExecutionSnapshot,
  LocalAgentCapabilityCeiling,
  LocalAgentConfigurationSelection,
  LocalAgentExecutionProfile,
} from '@mavis/harness';
export type { LocalAgentProfileSource } from './agent-host/index.js';
export { resolveAgentPromptSurface } from '@mavis/harness';
export {
  supportsInlineActions,
  supportsInteractiveInlineActions,
  type InlineActionSessionFacts,
} from './product-tools/host-turn-tools.js';
export {
  readAdvisorBinding,
  readAdvisorToolBinding,
  readSessionAgentExecutionSnapshot,
} from '@mavis/harness';
export type { ProductRequestHooks, ProductRequestTurn } from '@mavis/harness';
export { escapeQuotedTags, isFinalResponse } from '@mavis/harness';
export type { SystemPromptOverrides } from './agent-host/preparation/index.js';
export type { HarnessPluginHookConfig, HarnessPluginHookLifecycle } from '@mavis/harness';
export {
  WAKE_LINE_CUSTOM_TYPE,
  isSilentTurn,
  isUserSourcedWakeReason,
  renderWakeLine,
  resolveInputWakeReason,
  resolveTurnWakeReasons,
  wakeReasonsAllowSilence,
  type TurnWakeReason,
} from '@mavis/harness';
export { sendToUserCalls, type SendToUserCallFact } from '@mavis/harness';
export {
  assistantReplyProgress,
  hasVisibleAssistantText,
  type AssistantReplyProgress,
  type AgentHostTurnTimingPort,
} from '@mavis/harness';
export { buildLocalRequestPayloadTransform, buildLocalTurnPayloadTransform } from '@mavis/harness';
export { createFileApiRuntime } from './persistence/file-api-upload.repository.js';
export type { PtcScriptCatalogInjection, PtcScriptCatalogLoader } from '@mavis/harness';
export { report } from '@mavis/harness';
/**
 * The loader's own specifier rule, so the host can ask "would the loader
 * always refuse this?" without repeating it. The save tool's pre-write check
 * is its only caller.
 */
export { normalizePtcScriptSpecifier } from '@mavis/harness';

export { toQueueInput } from './turn-submission.service.js';

export { normalizeModelSelection, type UserModelSelection } from '@mavis/harness';
export type { MemoryModelCallObserver } from '../memory-system/index.js';

export { LocalTurnDiffCapability } from './file-changes/diff-capability.js';
export { LocalTurnDiffRewindCapability } from './file-changes/diff-rewind.js';
export type { LocalRuntimeTurnOutcome } from './runtime/host.js';
export { LocalTurnFileChangeCaptureService } from './file-changes/file-changes.js';
export { buildLocalTurnToolSourcesForHost } from './product-tools/host-turn-tools.js';
export {
  memoryToolsRegistered,
  namespacedToolGates,
  type NamespacedToolAvailability,
} from './product-tools/local-native-tools.js';
export type { BuildOwnerTurnToolSourcesInput } from './product-tools/host-turn-tools.js';
export type { OwnerTurnToolSources } from './product-tools/host-turn-tools.js';
export { applyLocalRunLocation } from './runtime/run-location.js';
export { LocalRunLocationError } from './runtime/run-location.js';
export { readLocalRunLocationInput } from './runtime/run-location.js';
export type { LocalRuntimeRetractionVariant } from './runtime/host.js';
export type { LocalActiveTurnTimingReader } from '../../infra/observability/turn-timing-contracts.js';
export type { LocalActiveTurnTiming } from '../../infra/observability/turn-timing-contracts.js';
export type { AgentHostTurnHostBinding } from '@mavis/harness';
export type { RemoteTokenCounter } from '@mavis/harness';
export { messagesContainImageData } from '@mavis/harness';
export { estimateMessagesTokens } from '@mavis/harness';
export { estimateSystemPromptAndToolTokens } from '@mavis/harness';
export { PI_TURN_RUNNER_LOGGER } from './runtime/reporting/pi-turn-observability.js';
export { HttpRemoteTokenCounter } from '@mavis/harness';
export { createContextUsageCapabilities } from '@mavis/harness';
export type { DesktopTurnCapabilityView } from './product-tools/desktop-turn-capabilities.js';
export { LocalRuntimeHost } from './runtime/host.js';
export type { LocalRuntimeTurnInput } from './runtime/host.js';
export type { LocalRuntimeTurnOutput } from './runtime/host.js';
export type { LocalToolContext } from './runtime/host.js';
export type { ContextUsageToolCalibration } from '@mavis/harness';
export { deriveLocalRuntimeTurnOutcome } from './runtime/host.js';

export { loadCliSunsetCandidates, type CliSunsetNoticeEvaluator } from '../memory-system/index.js';
export {
  createPromptSuggestionService,
  type PromptSuggestionReadResult,
  type PromptSuggestionReadStatus,
  type PromptSuggestionResult,
  type PromptSuggestionTurnPort,
} from '@mavis/harness';
export {
  evaluatePromptSuggestionPolicy,
  PROMPT_SUGGESTION_VERSION,
  promptSuggestionInstruction,
  type PromptSuggestionPolicy,
  type PromptSuggestionPolicyDecision,
  type PromptSuggestionPolicyRefusal,
} from '@mavis/harness';
export { createMiniAppIdeasCompletion } from './agent-host/miniapp-ideas-completion.js';
export { createProductionModelTextCompletion } from './execution/model-text-completion.js';
export { PtcSessionStore } from '@mavis/harness';
export type { PtcSessionStoreLogger } from '@mavis/harness';

export { createMiniAppQualityReviewer, type MiniAppQualityReviewPort } from '@mavis/harness';

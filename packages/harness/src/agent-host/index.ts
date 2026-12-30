export {
  AgentEventAssociationError,
  AgentEventIdentityError,
  AgentExecutionSnapshotNotFoundError,
  AgentCompactionAssociationError,
  AgentCompactionCloseError,
  AgentCompactionSnapshotError,
  AgentHostCompactionLeaseError,
  AgentHostTurnLeaseError,
  AgentHostTurnSequenceError,
  AgentHostSessionReadError,
  AgentHistoryOperationIdentityError,
  AgentTerminalConfirmationError,
  LocalAgentHost,
} from './local-agent-host.js';
export { AgentHostAssemblyContextValidationError } from './assembly-context.js';
export {
  AgentHostTurnCapabilityLifecycle,
  type AgentHostTurnCapabilityLease,
  type AgentHostTurnCapabilityProvider,
  type AgentHostTurnCapabilityView,
  type AgentHostTurnPluginCapability,
  type AgentHostTurnPublicationPort,
  type AgentHostTurnRuntimeToolBinding,
  type AgentHostTurnSkillCapability,
  type AgentHostTurnToolMode,
} from './assembly/turn-capability-lifecycle.js';
export { ContextCompactionResultValidationError } from './compaction/context-compaction.js';
export {
  AgentHostDependencyUnavailableError,
  assertAgentHostCapabilityAvailable,
  assertAgentHostCompactionDependenciesReady,
  createEmptyAgentHostDependencies,
  type EmptyAgentHostCapability,
} from './empty-dependencies.js';
export { combineAgentEventObservers } from './events/combined-event-observer.js';
export {
  AgentEventAcknowledgementError,
  AgentEventIdentityConflictError,
  AgentEventSequenceError,
  AgentEventValidationError,
  AgentHistoryFailureValidationError,
  RequiredAgentEventDelivery,
  type AgentEventBestEffortObserver,
  type AgentHistoryFailureProjector,
  type RequiredAgentEventDeliveryOptions,
  type RequiredAgentEventProjector,
  type RequiredAgentEventProjectors,
  type RequiredAgentHistoryProjector,
  type RequiredAgentRuntimeProjector,
} from './events/required-agent-event-delivery.js';
export {
  CanonicalHistoryValidationError,
  DurableCanonicalHistoryStore,
  type DurableCanonicalHistoryProvider,
} from './history/durable-canonical-history-store.js';
export {
  ADVISOR_TOOL_NAME,
  buildLocalTurnToolCatalog,
  createLocalAgentCapabilitySelector,
  filterLocalTurnCapabilityInventory,
  isAgentSelectorMcpToolName,
  isLocalTurnBuiltinToolAllowed,
  resolveToolsAllowlistScope,
  type BuildLocalTurnToolCatalogInput,
  type FilteredLocalTurnCapabilityInventory,
  type HostPromptBlocks,
  type HostToolCatalogRules,
  type PtcMavisToolSplit,
  type LocalAgentCapabilitySelector,
  type LocalTurnAgentProfileFacts,
  type LocalTurnRawToolSources,
  type LocalTurnSkillReader,
  type LocalTurnToolCatalog,
} from './assembly/local-turn-tool-catalog.js';
export {
  buildLocalRequestPayloadTransform,
  buildLocalTurnPayloadTransform,
} from './assembly/payload/local-turn-payload-transform.js';
export { withUserQuestionTools, type UserQuestionHost } from './tools/user-question-tools.js';
// A Host wraps its own tool-result History finalizer around the harness one
// (`HarnessDependencies.toolResultHistoryFinalizer`); this is the product recorder it uses.
export {
  createAssetsUploadSyncRecorder,
  type AssetsUploadSyncRecorder,
  type AssetsUploadSyncRecorderOptions,
} from './tools/assets-upload-sync-recorder.js';
export {
  NativeLocalTurnExecutionPreparationSource,
  type LocalTurnAskUserPolicySource,
} from './assembly/local-turn-execution-preparation.js';
export {
  LocalTurnInputPreparer,
  type LocalTurnAttachmentMaterializer,
  type LocalTurnInputPreparationRequest,
  type LocalTurnInputPreparerOptions,
  type LocalTurnPreparedAttachment,
  type LocalTurnReminderFacts,
  type PreparedLocalTurnInput,
} from './assembly/local-turn-input-preparation.js';
export * from './runner/index.js';
export { AgentHostTurnCloseError } from './runner/turn-close-error.js';
export {
  LocalRuntimeTurnExecutor,
  type LocalTurnPermissionResolution,
  type LocalTurnExecutionPreparation,
  type LocalTurnExecutionPreparationSource,
  type LocalTurnFileChangeLifecycle,
  type LocalRuntimeTurnExecutorOptions,
  type LocalRuntimeTurnReconcileSignal,
  type LocalRuntimeTurnRunnerInput,
  type LocalRuntimeTurnRunnerPort,
  type LocalRuntimeTurnRunnerResult,
  type LocalRuntimeTurnRuntimeOutcome,
  type LocalRuntimeTurnToolContext,
  type LocalTurnEventWriter,
} from './execution/executor.js';
export type {
  LocalTurnOutputTokenCapResolver,
  LocalTurnToolPolicyGuard,
  TurnRequestControl,
  TurnRequestControlResolver,
  TurnUsageRecorderResolver,
} from './execution/executor.js';
export {
  LocalRuntimeTerminalError,
  LocalRuntimeTerminalIdentityError,
} from './events/turn-commit-pipeline.js';
export {
  AgentHostUserInputValidationError,
  captureAgentHostExecutionRequest,
  createCanonicalAgentHostUserInput,
  isUserAuthoredSource,
  isUserAuthoredTurnSource,
} from './canonical-user-input.js';
export type {
  AgentHost,
  AgentHostAssemblyObserver,
  AgentHostCompactionDependencies,
  AgentHostDependencies,
  AgentHostRuntimeProfiles,
  AgentHostRunInput,
  AgentHostTurnTimingPort,
} from './contracts.js';
export type {
  AgentCompactionInput,
  AgentHostCompactionControl,
  CheckpointAttemptMetadata,
  CheckpointCandidate,
  CompactionOutcome,
  CompletedContextCompaction,
  ContextCompactionHooks,
  ManualContextCompactionInput,
  ContextCompactionLifecycle,
  ContextCompactionLifecycleMetadata,
  ContextCompactionObservation,
  ContextCompactionObserver,
  ContextCompactionPhase,
  ContextCompactionResult,
  ContextCompactor,
  FilteredContextReplacement,
  SegmentBeforeLlmOutcome,
  SegmentCompactionCommit,
  SegmentCompactionRoute,
  SegmentCompactionTurn,
  SegmentCompactionTurnPort,
  SegmentContextResetInput,
  SegmentContextResetOutcome,
  SegmentTurnSettlement,
} from './compaction/contracts.js';
export type {
  AgentEventContext,
  AgentEventDelivery,
  AgentEventResult,
} from './events/contracts.js';
export type {
  AgentHostHistoryFailure,
  AgentHostUsageProjection,
  CanonicalHistoryChange,
  CanonicalHistoryCommit,
  CanonicalHistorySnapshot,
  CanonicalHistoryStore,
  CommittedHistoryChange,
  CommittedUsageProjector,
  HistoryCommitOperation,
  HistoryCommitOperationKind,
  HistoryReconcileIntent,
} from './history/contracts.js';
export type {
  AgentExecutionSnapshot,
  AgentExecutionSource,
  AgentHostCanonicalUserInput,
  AgentHostChannelContext,
  AgentHostExecutionRequest,
  AgentHostInputAttachment,
  AgentHostQueuedUserInput,
  AgentHostResumeFrom,
  AgentHostTurnProvenance,
  AgentHostUserInput,
  ContextCompactionPreparationInput,
  ContextCompactionPreparationSource,
  LocalTurnPreparation,
  LocalTurnPreparationInput,
  LocalTurnPreparationSource,
  ResolvedAdvisorModel,
  TurnWakeReason,
} from './preparation/contracts.js';
export {
  WAKE_LINE_CUSTOM_TYPE,
  createWakeLineMessage,
  isSilentTurn,
  isUserSourcedWakeReason,
  renderWakeLine,
  resolveInputWakeReason,
  resolveTurnWakeReasons,
  wakeReasonsAllowSilence,
} from './preparation/turn-wake-reasons.js';
export {
  createRecallPointersMessage,
  createStateDeltaMessage,
  RECALL_POINTERS_HEADER,
  STATE_DELTA_MESSAGE_ID_PREFIX,
} from './execution/turn-state-layer/state-delta-message.js';
export {
  isRecallPointersMessage,
  isStateDeltaMessage,
  RECALL_POINTERS_CUSTOM_TYPE,
  STATE_DELTA_CUSTOM_TYPE,
} from './execution/turn-state-layer/hidden-messages.js';
export {
  FrozenTurnPrefixes,
  MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
  resolvePromptCacheTtlMs,
  type PrefixRefreshReason,
} from './execution/turn-state-layer/prefix-freeze.js';
export type {
  TurnStateLayerInput,
  TurnStateLayerPort,
  TurnStatePrefixFacts,
} from './execution/turn-state-layer/turn-state-port.js';
export { scopeAgentExtension, type ExtensionTurn } from './assembly/scoped-extension.js';
export { scopeSegmentCompaction, type ScopedSegmentCompaction } from './compaction/segment-turn.js';
export { SegmentPlanRefusedError } from './history/committed-history-writer.js';
export { projectTurnRequestContext } from './execution/ptc/compaction-reminder.js';
export type {
  AcceptedCompactionLease,
  AcceptedLeaseBase,
  AcceptedTurnLease,
  AgentHostCloseResult,
  AgentHostMcpRuleSubject,
  AgentHostRunOutcome,
  AgentHostScopedTurnControl,
  AgentHostSteeringMessage,
  AgentHostTurnControl,
  AgentHostTurnOutcome,
  AgentHostYieldReason,
  AgentHostYieldedOutcome,
  LocalTurnExecutionInput,
  LocalTurnExecutor,
} from './runner/contracts.js';

export {
  normalizeModelSelection,
  type UserModelSelection,
} from './preparation/config/model-selection-input.js';

export type {
  LocalToolResultHistoryFinalizer,
  LocalToolResultHistoryFinalizerInput,
  PtcScriptCatalogBlock,
  PtcScriptCatalogInjection,
  PtcScriptCatalogLoader,
  PtcScriptCatalogReminder,
} from './execution/contracts.js';

export type { PtcProgramStore } from './execution/ptc/contracts.js';

// Re-exported for local-runtime-v2, which consumes these through the harness
// root entrypoint only (its own agent-host barrel no longer forwards them).
export { BunnyContextResetError } from './compaction/segment-turn.js';
export { continuationTailWait } from './history/continuation-history.js';
export { RECALL_POINTERS_HEADING } from './execution/turn-state-layer/state-delta-message.js';
export { report } from './runner/ptc/ptc-observability.js';
export {
  resolveChildBashSteeringContext,
  waitsForChildBash,
  withGenuineQueryProvenance,
} from './execution/user-input-control.js';
export { coordinatorSteeringOptions } from './execution/turn-state-layer/turn-state.js';
export { STORE_HINT } from './execution/ptc/run-code-description.js';
// The exact words a top-level call of a run_code child reads; integration tests assert them.
export { ptcHiddenToolRefusalText } from './assembly/local-turn-tool-ptc/ptc-unavailable-tools.js';

export {
  PtcSessionStore,
  ptcStoredValuesBlock,
  type PtcSessionStoreLogger,
} from './execution/ptc/session-store/index.js';

// Host-owned Turn reminders; local-runtime-v2 assembles them against its usage anchor.
export { createHostTurnReminders } from './runner/reminder/host-turn-reminders.js';

// PTC saved-script specifier normalization; the script loader moved into harness
// with the rest of runner/ptc/script, so the Host reaches it through the barrel.
export { normalizePtcScriptSpecifier } from './runner/ptc/script/loader.js';

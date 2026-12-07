// Public entry for `@mavis/harness/compaction`.
export { AutomaticContextCompactor } from './automatic-context-compactor.js';
export { createAutomaticFootprintMeasurer } from './automatic-context-compactor.js';
export { LocalContextCompactor } from './local-context-compactor.js';
export {
  TODO_CADENCE_INTERVAL,
  appendCompactionState,
  readCompactionCompatibility,
  type CompactionCompatibility,
  type CompactionSubagentState,
  type CompactionTodoCadence,
  type CompactionTodoItem,
  type CompactionUserQuery,
} from './compat.js';
export {
  CheckpointCandidateMediaRejectedError,
  CheckpointCandidateTooLargeError,
  ContextCompactionError,
  type CheckpointCandidateTooLargeReason,
  type CheckpointEarlierFiles,
  type CheckpointGenerationMetadata,
  type CheckpointRequestShape,
  type CheckpointResponseContentKind,
  type CheckpointSharedPrefixFallbackReason,
  type CheckpointStopReason,
  type ContextCompactionErrorCode,
  type ContextCompactionHistoryRepair,
  type ContextCompactionSizeDiagnostics,
  type ContextCompactionStage,
  type EarlierFilesResolver,
  type SubagentCheckpointStateSource,
  type ToolResultCompactionConfig,
} from './contracts.js';
export type {
  AutomaticContextCompactionInput,
  AutomaticContextCompactionProbe,
  AutomaticContextCompactor as AutomaticContextCompactorPort,
  CheckpointAttemptMetadata,
  CheckpointCandidate,
  CompactionTokenUsage,
  CompletedContextCompaction,
  ContextCompactionHooks,
  ContextCompactionMethod,
  ContextCompactionPhase,
  ContextCompactionResult,
  ContextCompactor,
  FilteredContextReplacement,
  ManualContextCompactionInput,
  PostCompactionContextUsage,
  SegmentCheckpointCommitPlan,
} from './host-contracts.js';
export {
  BACKGROUND_CADENCE_REMINDER_CUSTOM_TYPE,
  BACKGROUND_TASK_READ_SETTLEMENT_CUSTOM_TYPE,
  hasValidBackgroundTaskHostMetadata,
  isBackgroundTaskReadSettlement,
  parseBackgroundTaskOriginMetadata,
  readBackgroundTaskOriginMetadata,
  type BackgroundTaskOriginMetadata,
  type CanonicalHistoryMessage,
  type CanonicalHistoryMessages,
} from '../contracts/history.js';
export { projectBackgroundHistory } from './algorithm/background-cadence.js';
export {
  buildCheckpointMessage,
  validateCheckpointGeneration,
} from './algorithm/checkpoint-format.js';
export {
  compactContext,
  type CheckpointSession,
  type CompactContextInput,
} from './algorithm/compact-context.js';
export type { ContextFootprint } from './algorithm/context-footprint.js';
export { isGenuineUserInput, readGenuineUserQueryText } from './algorithm/genuine-user-query.js';
export { TODO_REMINDER_CUSTOM_TYPE, projectTodoHistory } from './algorithm/todo-cadence.js';
export {
  CheckpointImageFileWriter,
  type CheckpointImageFileWriterOptions,
} from './algorithm/checkpoint-image-file-writer.js';
export {
  TOOL_OUTPUT_READABLE_FORMAT,
  boundedTextChunks,
  hasLineExceedingReadLimit,
  readableArtifactLines,
  toolOutputArtifactNames,
  toolOutputImageArtifactName,
  type ReadableArtifactIdentity,
  type ToolOutputArtifactNames,
  type ToolOutputArtifactOwner,
} from './execution/tool-output-artifact-format.js';
export {
  CHECKPOINT_SYSTEM_PROMPT,
  buildCheckpointControl,
  buildSharedPrefixCheckpointControl,
  checkpointMaxOutputTokens,
} from './execution/checkpoint-prompt.js';
export {
  createCheckpointSession,
  type CheckpointRequestProjection,
} from './execution/checkpoint-provider.js';
export {
  resolveCheckpointSharedPrefix,
  type CheckpointSharedPrefix,
} from './execution/checkpoint-shared-prefix.js';
export { createLocalContextFootprintMeasurer } from './execution/local-context-footprint.js';
export {
  createCompactionTriggerAtGetter,
  createContextCompactors,
} from './execution/production-context-compactors.js';
export {
  createMainRequestProjection,
  type MainRequestProjection,
  type RequestMessageFilter,
} from './execution/request-projection/request-projection.js';
export { ContextUsageAnchorState } from './execution/usage-anchor.js';

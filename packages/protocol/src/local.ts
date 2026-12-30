/**
 * Data model shared by local CLI/TUI. This module defines no routes, clients, accounts, or RPC
 * envelopes. Applications validate inputs; timestamps use Unix milliseconds. Numeric enums preserve
 * compatibility when reading saved sessions.
 */

export const SessionResultSyncState = {
  Unknown: 0,
  Ready: 1,
  Approved: 2,
  Completed: 3,
  Failed: 4,
} as const;

export type SessionResultSyncState =
  (typeof SessionResultSyncState)[keyof typeof SessionResultSyncState];

export const TurnContinuationState = {
  Unavailable: 0,
  Available: 1,
  Running: 2,
  WaitingForUser: 3,
} as const;

export type TurnContinuationState =
  (typeof TurnContinuationState)[keyof typeof TurnContinuationState];

export const SessionActivityState = {
  Idle: 0,
  Running: 1,
  WaitingForUser: 2,
  Scheduled: 3,
} as const;

export type SessionActivityState =
  (typeof SessionActivityState)[keyof typeof SessionActivityState];

export const SessionActivityKind = {
  Turn: 1,
  QueuedMessages: 2,
  BackgroundTask: 3,
  TaskNotification: 4,
  ThreadGoal: 5,
  TeamPlan: 6,
  CronRun: 7,
  CronSchedule: 8,
  Questionnaire: 9,
  Permission: 10,
  PausedQueue: 11,
} as const;

export type SessionActivityKind =
  (typeof SessionActivityKind)[keyof typeof SessionActivityKind];

export const SessionTypeView = {
  Branch: 0,
  Root: 1,
} as const;

export type SessionTypeView =
  (typeof SessionTypeView)[keyof typeof SessionTypeView];

export const SessionStatusView = {
  Idle: 0,
  Started: 1,
  Error: 2,
  Abort: 3,
} as const;

export type SessionStatusView =
  (typeof SessionStatusView)[keyof typeof SessionStatusView];

export const SessionInteractionModeView = {
  Default: 0,
  Plan: 1,
  Goal: 2,
} as const;

export type SessionInteractionModeView =
  (typeof SessionInteractionModeView)[keyof typeof SessionInteractionModeView];

export const MCODE_CONTEXT_MODES = ['standard', 'lightweight'] as const;
export type McodeContextMode = (typeof MCODE_CONTEXT_MODES)[number];

/**
 * Immutable marker for an explicitly created lightweight root Session.
 *
 * Purpose is already persisted with Sessions and intentionally does not flow
 * into child Sessions, which have their own task/side-session purpose.
 */
export const LIGHTWEIGHT_SESSION_PURPOSE = 'context-mode:lightweight';

export const SessionKind = {
  Unknown: 0,
  Conversation: 1,
  Task: 2,
  Peek: 3,
  Channel: 4,
  Cron: 5,
} as const;

export type SessionKind = (typeof SessionKind)[keyof typeof SessionKind];

export const SessionCollaborationKind = {
  LocalCloudHandoff: 1,
} as const;

export type SessionCollaborationKind =
  (typeof SessionCollaborationKind)[keyof typeof SessionCollaborationKind];

export const DriveNodeType = {
  Folder: 1,
  File: 2,
} as const;

export type DriveNodeType = (typeof DriveNodeType)[keyof typeof DriveNodeType];

export const DriveNodeSource = {
  UserUpload: 1,
  AgentDeliverable: 2,
  SystemGenerated: 3,
} as const;

export type DriveNodeSource =
  (typeof DriveNodeSource)[keyof typeof DriveNodeSource];

export const PluginInstallationPolicy = {
  USER_MANAGED: 1,
  DEFAULT_INSTALLED_UNREMOVABLE: 2,
} as const;

export type PluginInstallationPolicy =
  (typeof PluginInstallationPolicy)[keyof typeof PluginInstallationPolicy];

export const InstalledPluginSource = {
  OFFICIAL: 1,
  LOCAL: 2,
} as const;

export type InstalledPluginSource =
  (typeof InstalledPluginSource)[keyof typeof InstalledPluginSource];

export const PluginCapabilityType = {
  APP: 1,
  MCP: 2,
  SKILL: 3,
} as const;

export type PluginCapabilityType =
  (typeof PluginCapabilityType)[keyof typeof PluginCapabilityType];

export const SkillScope = {
  AGENT: 1,
  GLOBAL: 2,
} as const;

export type SkillScope = (typeof SkillScope)[keyof typeof SkillScope];

export const SkillSourceType = {
  MINIMAX_OFFICIAL: 1,
  USER_CONTRIBUTION: 2,
} as const;

export type SkillSourceType =
  (typeof SkillSourceType)[keyof typeof SkillSourceType];

export const SkillSortType = {
  USE_COUNT: 1,
  CREATE_TIME_ASC: 2,
  CREATE_TIME_DESC: 3,
} as const;

export type SkillSortType = (typeof SkillSortType)[keyof typeof SkillSortType];

export const MarketplaceCategory = {
  OTHER: 0,
  OFFICE: 1,
  STUDIO: 2,
  DESIGN_AND_SITES: 3,
  CODE: 4,
  BUSINESS: 5,
  SALES: 6,
  PRODUCTIVITY: 7,
  TOOLS: 8,
  SCIENCE_AND_HEALTHCARE: 9,
  EDUCATION: 10,
} as const;

export type MarketplaceCategory =
  (typeof MarketplaceCategory)[keyof typeof MarketplaceCategory];

export const AgentCreationSource = {
  UnknownCreationSource: 0,
  Manual: 1,
  Auto: 2,
  Builtin: 3,
} as const;

export type AgentCreationSource =
  (typeof AgentCreationSource)[keyof typeof AgentCreationSource];

export const ScheduleKind = {
  Recurring: 0,
  Once: 1,
} as const;

export type ScheduleKind = (typeof ScheduleKind)[keyof typeof ScheduleKind];

export const PermissionReply = {
  AllowOnce: 0,
  AllowAlways: 1,
  Deny: 2,
} as const;

export type PermissionReply =
  (typeof PermissionReply)[keyof typeof PermissionReply];

export const QuestionnaireSelectionMode = {
  Single: 0,
  Multiple: 1,
} as const;

export type QuestionnaireSelectionMode =
  (typeof QuestionnaireSelectionMode)[keyof typeof QuestionnaireSelectionMode];

export const QuestionnairePurpose = {
  General: 0,
  Goal: 1,
} as const;

export type QuestionnairePurpose =
  (typeof QuestionnairePurpose)[keyof typeof QuestionnairePurpose];

export const QuestionnaireStatus = {
  Pending: 0,
  Answered: 1,
  Expired: 2,
  Superseded: 3,
  Dismissed: 4,
} as const;

export type QuestionnaireStatus =
  (typeof QuestionnaireStatus)[keyof typeof QuestionnaireStatus];

export interface AttachmentMeta {
  attachmentType?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface LocalAttachmentRef {
  assetId?: string;
  filePath?: string;
  dataUrl?: string;
  desktopPath?: string;
  driveNodeId?: string;
  drivePath?: string;
}

export interface RemoteAttachmentRef {
  url?: string;
  dataUrl?: string;
}

export interface AttachmentInput {
  meta?: AttachmentMeta;
  local?: LocalAttachmentRef;
  cloud?: CloudAttachmentRef;
}

export interface ModelThinkingBudgetsInput {
  minimal?: number;
  low?: number;
  medium?: number;
  high?: number;
}

export interface ModelThinkingInput {
  effort?: string;
  offBehavior?: string;
  budgets?: ModelThinkingBudgetsInput;
}

export interface ModelSelectionInput {
  providerId?: string;
  modelId?: string;
  variant?: string;
  reasoning?: boolean;
  thinking?: ModelThinkingInput;
  contextLimit?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface AttachmentView {
  meta?: AttachmentMeta;
  local?: LocalAttachmentRef;
  cloud?: CloudAttachmentRef;
  previewUrl?: string;
  status?: string;
}

export interface SessionToolCallView {
  toolName: string;
  toolCallId: string;
  toolCallStatus?: number;
  toolCallArgs?: string;
  toolCallResultData?: string;
  pluginProvenances?: PluginCapabilityProvenance[];
  toolCallResultOriginalBytes?: number;
}

export interface SessionMessageUsageView {
  totalTokens?: number;
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface SessionMessageContextUsageComponentView {
  kind?: string;
  tokens?: number;
}

export interface SessionMessageContextUsageView {
  contextWindowTokens?: number;
  usedTokens?: number;
  totalCountSource?: string;
  components?: SessionMessageContextUsageComponentView[];
}

export interface SessionMessageActionCapabilities {
  fork?: boolean;
  rewind?: boolean;
}

export interface SessionMessageActionDeltaView {
  messageId: string;
  actions: SessionMessageActionCapabilities;
}

export interface SessionResultChangeView {
  relativePath: string;
  kind: string;
  previousPath?: string;
  baseSha256?: string;
  cloudSha256?: string;
  sizeBytes?: number;
  sensitive: boolean;
  preview?: FileDiffInfoView;
}

export interface SessionResultSyncView {
  state: SessionResultSyncState;
  syncRequestId?: string;
  selectedPaths?: string[];
  failedPaths?: string[];
  failureMessage?: string;
  updatedAt: number;
}

export interface SessionTurnResultView {
  resultId: string;
  turnId: string;
  baseRevisionId: string;
  cloudRevisionId: string;
  fileChanges?: SessionResultChangeView[];
  artifacts?: AttachmentView[];
  sync: SessionResultSyncView;
  expiresAt: number;
}

export interface SessionConversationCapabilities {
  fork: boolean;
  rewind: boolean;
}

export interface SessionFeatures {
  backgroundTasks?: boolean;
  manualCompaction?: boolean;
  sessionUsage?: boolean;
  questionnaireContextImages?: boolean;
  sideChat?: boolean;
  promptSuggestion?: boolean;
  advisor?: boolean;
}

export interface SessionForkOriginView {
  sourceSessionId: string;
  sourceMessageId: string;
  sourceTitle: string;
}

export interface MemoryReferenceView {
  kind: string;
  displayName: string;
  path: string;
}

export interface SessionMessageView {
  msgId: string;
  parentMsgId?: string;
  timestamp?: number;
  msgContent?: string;
  msgType?: number;
  role?: string;
  thinkingContent?: string;
  thinkingDurationMs?: number;
  finishReason?: string;
  toolCalls?: SessionToolCallView[];
  attachments?: AttachmentView[];
  usage?: SessionMessageUsageView;
  source?: string;
  kind?: string;
  originJson?: string;
  communicationInfosJson?: string;
  rawJson?: string;
  sourceMessageId?: string;
  turnId?: string;
  queryKey?: string;
  actions?: SessionMessageActionCapabilities;
  forkOrigin?: SessionForkOriginView;
  memoryReferences?: MemoryReferenceView[];
  contextUsage?: SessionMessageContextUsageView;
}

export interface QueryCollapseView {
  queryKey: string;
  currentTurnId: string;
  forceExpanded: boolean;
  processingStartedAtMs: number;
  processingFinishedAtMs?: number;
}

export interface SessionStreamFrameView {
  cursor?: string;
  eventJson?: string;
  dataJson?: string;
  messageActionDeltas?: SessionMessageActionDeltaView[];
}

export interface SessionStreamErrorBody {
  sseErrorCode: number;
  code: number;
  key: string;
  message: string;
  detail?: string;
}

export interface GetMessagesInput {
  id: string;
  limit?: number;
  before?: string;
  includeAttachmentReadUrls?: boolean;
  source?: string;
  systemEventsOnly?: boolean;
  toolResultInlineBytes?: number;
}

export interface GetMessagesResult {
  messages?: SessionMessageView[];
  nextCursor?: string;
  lastMsgId?: string;
  hasMore?: boolean;
  todosJson?: string;
  queryCollapseViews?: QueryCollapseView[];
  turnResults?: SessionTurnResultView[];
}

export interface GetSessionForkOptionsInput {
  id: string;
  assistantMessageId?: string;
}

export interface GetSessionForkOptionsResult {
  canFork: boolean;
  unavailableReason?: string;
  suggestedTitle?: string;
  nextForkOrdinal?: number;
  sourceTitle?: string;
  worktreeVisible: boolean;
  worktreeEligible: boolean;
  worktreeUnavailableReason?: string;
  resolvedAssistantMessageId?: string;
  historyRevision?: string;
  displayRevision?: string;
}

export interface ForkSessionInput {
  id: string;
  assistantMessageId?: string;
  clientRequestId: string;
  title?: string;
  useSuggestedTitle: boolean;
  createIsolatedWorktree: boolean;
  expectedHistoryRevision?: string;
  expectedDisplayRevision?: string;
}

export interface ForkSessionResult {
  session?: SessionInfoView;
  forkOriginMessageId?: string;
  sourceDisplayMessageId?: string;
  displayRevision?: string;
  historyRevision?: string;
  workspaceRewind?: TurnDiffRewindOutcome;
}

export interface GetSessionRewindPreviewInput {
  id: string;
  userMessageId: string;
}

export interface TurnDiffRewindPreviewFile {
  filePath: string;
  action: string;
  skipped: boolean;
}

export interface TurnDiffRewindPreviewTurn {
  turnId: string;
  files: TurnDiffRewindPreviewFile[];
}

export interface GetSessionRewindPreviewResult {
  turns: TurnDiffRewindPreviewTurn[];
  historyRevision?: string;
  displayRevision?: string;
}

export interface RewindSessionInput {
  id: string;
  userMessageId: string;
  clientRequestId: string;
  rewindTurnDiff?: boolean;
  expectedHistoryRevision?: string;
  expectedDisplayRevision?: string;
}

export interface TurnDiffRewindOutcome {
  status: string;
  revertedTurnIds?: string[];
  errorCode?: string;
  files?: TurnDiffRewindFileOutcome[];
  complete?: boolean;
}

export interface RewindSessionResult {
  rewound: boolean;
  displayRevision?: string;
  historyRevision?: string;
  deletedMessageIds?: string[];
  turnDiffRewind?: TurnDiffRewindOutcome;
}

export interface EditSessionMessageInput {
  id: string;
  userMessageId: string;
  clientRequestId: string;
  content: string;
  attachments?: AttachmentInput[];
  rewindTurnDiff?: boolean;
}

export interface EditSessionMessageResult {
  rewound: boolean;
  turnId?: string;
  userMessageId?: string;
  displayRevision?: string;
  historyRevision?: string;
  deletedMessageIds?: string[];
}

export interface SessionMessageHeadView {
  msgId: string;
  contentHead?: string;
  timestamp: number;
}

export interface SessionInputSummaryView {
  userInput: SessionMessageHeadView;
  assistantResponse?: SessionMessageHeadView;
  artifacts?: DriveNode[];
  fileChangeCount: number;
}

export interface ListSessionInputSummariesInput {
  id: string;
  limit?: number;
  before?: string;
}

export interface ListSessionInputSummariesResult {
  summaries?: SessionInputSummaryView[];
  total?: number;
  nextCursor?: string;
  hasMore?: boolean;
}

export interface SessionSourceRecordView {
  sourceId: string;
  resourceType: string;
  resourceDataJson: string;
  resourceDataVersion: number;
  msgId: string;
  toolCallId: string;
  resourceOrdinal: number;
  createdAt: number;
}

export interface SessionSourceTurnView {
  turnId: string;
  sourceStartedAt: number;
  sources: SessionSourceRecordView[];
}

export interface ListSessionSourceHistoryInput {
  id: string;
  limit?: number;
  before?: string;
}

export interface ListSessionSourceHistoryResult {
  sourcedTurnCount: number;
  sourceCount: number;
  recentSources: SessionSourceRecordView[];
  turns: SessionSourceTurnView[];
  nextCursor?: string;
  hasMore?: boolean;
}

export interface GetSessionSourceDetailInput {
  id: string;
  msgId: string;
  toolCallId: string;
}

export interface SessionSourceDetailView {
  msgId: string;
  toolCall: SessionToolCallView;
}

export interface GetSessionSourceDetailResult {
  detail?: SessionSourceDetailView;
}

export interface SendMessageInput {
  id: string;
  content?: string;
  model?: ModelSelectionInput;
  attachments?: AttachmentInput[];
  turnId?: string;
  clientIntent?: string;
  enableTeam?: boolean;
  reviewRequest?: ReviewRequest;
  computerUse?: ComputerUseInput;
  retryMessageId?: string;
  discardMessageId?: string;
  toolResultInlineBytes?: number;
  computeEnvId?: string;
  computeWorkspaceRoot?: string;
  permissionMode?: string;
  genUi?: GenUiInput;
  computeSessionGrantJson?: string;
}

export interface ResumeSessionInput {
  id: string;
  afterMsgId?: string;
  afterCursor?: string;
  drainQueued?: boolean;
  continuePausedQueue?: boolean;
  includeAttachmentReadUrls?: boolean;
  toolResultInlineBytes?: number;
}

export interface InspectTurnContinuationInput {
  id: string;
}

export interface InspectTurnContinuationResult {
  state: TurnContinuationState;
}

export interface ContinueTurnInput {
  id: string;
  toolResultInlineBytes?: number;
  model?: ModelSelectionInput;
}

export interface AbortSessionInput {
  id: string;
  turnId?: string;
  reason?: string;
}

export interface AbortSessionResult {
  success?: boolean;
}

export interface SteerSessionInput {
  id: string;
  queueItemId?: string;
}

export interface SteerSessionResult {
  success: boolean;
  queueItemId?: string;
  turnId?: string;
}

export interface SessionTokenUsageSummaryView {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  turns?: number;
}

export interface SessionTokenUsageRowView {
  id?: number;
  sessionId?: string;
  agentName?: string;
  frameworkType?: string;
  turnId?: string;
  model?: string;
  ts?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  rawJson?: string;
}

export interface ModelThinkingConfigView {
  mode?: string;
  defaultValue?: string;
}

export interface ModelInfoView {
  providerId?: string;
  modelId?: string;
  variant?: string;
  displayName?: string;
  contextLimit?: number;
  supportedVariants?: string[];
  thinkingConfig?: ModelThinkingConfigView;
  reasoning?: boolean;
  thinking?: ModelThinkingInput;
}

export interface SessionAdvisorView {
  enabled: boolean;
  providerId?: string;
  modelId?: string;
  thinking?: ModelThinkingInput;
  contextLimit?: number;
}

export interface SessionStatusInfoView {
  statusType?: SessionStatusView;
  message?: string;
  errorCode?: number;
  errorSource?: string;
  errorDetail?: string;
  errorProviderId?: string;
  backgroundTaskWait?: BackgroundTaskWaitView;
}

export interface RunLocationView {
  mode?: string;
  resolvedDir?: string;
  resolvedBranch?: string;
  parentRepoDir?: string;
  createdAt?: number;
  cleanedAt?: number;
  restorable?: boolean;
}

export interface RunLocationInput {
  mode?: string;
  worktreeDir?: string;
  branch?: string;
  newWorktreeBranch?: string;
  newWorktreeBase?: string;
}

export interface SessionMemoryPolicyInput {
  recallEnabled?: boolean;
  writeEnabled?: boolean;
}

export interface SessionMemoryPolicyView {
  recallEnabled: boolean;
  writeEnabled: boolean;
  recallLocked: boolean;
  recallLockedAtMs?: number;
}

export interface SessionCollaborationView {
  kind: SessionCollaborationKind;
  dispatchId: string;
  canDownloadResult?: boolean;
  canOverwriteWorkspace?: boolean;
  canBrowseCloudWorkspace?: boolean;
}

export interface SessionInfoView {
  sessionId?: string;
  agentName?: string;
  sessionType?: SessionTypeView;
  title?: string;
  parentSessionId?: string;
  archived?: boolean;
  status?: SessionStatusInfoView;
  createdAt?: number;
  updatedAt?: number;
  model?: ModelInfoView;
  teamMode?: boolean;
  workspaceDir?: string;
  frameworkType?: string;
  isDefaultWorkspace?: boolean;
  visibility?: string;
  purpose?: string;
  effectiveModel?: string;
  effectiveModelVariant?: string;
  lastActiveAt?: number;
  runLocation?: RunLocationView;
  sessionKind?: SessionKind;
  interactionMode?: SessionInteractionModeView;
  conversationCapabilities?: SessionConversationCapabilities;
  memoryPolicy?: SessionMemoryPolicyView;
  collaboration?: SessionCollaborationView;
  sideChat?: SideChatRelationView;
  sideChatOrigin?: SideChatOriginView;
  projectId?: number;
  advisor?: SessionAdvisorView;
  features?: SessionFeatures;
  assignment?: SessionAssignmentView;
  computeEnv?: SessionComputeEnvView;
  externalAssistant?: SessionExternalAssistantView;
}

export interface SessionTreeChildView {
  sessionId?: string;
  agentName?: string;
  frameworkType?: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  archived?: boolean;
  compressed?: boolean;
  status?: SessionStatusInfoView;
  sessionKind?: SessionKind;
  purpose?: string;
}

export interface QueuedMessageItemView {
  itemId: string;
  sessionId: string;
  status: string;
  source?: string;
  content?: string;
  attachments?: AttachmentView[];
  modelInfo?: ModelInfoView;
  createdAt?: number;
  expiresAt?: number;
  startedAt?: number;
  finishedAt?: number;
  failedReason?: string;
  reviewRequest?: ReviewRequest;
  computerUse?: ComputerUseInput;
}

export interface FileDiffHunkView {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines?: string[];
}

export interface FileDiffInfoPatchView {
  oldFileName: string;
  newFileName: string;
  hunks?: FileDiffHunkView[];
}

export interface FileDiffInfoView {
  file: string;
  additions: number;
  deletions: number;
  status?: string;
  diff?: string;
  patch?: FileDiffInfoPatchView;
  previewState?: string;
  external?: boolean;
}

export interface TurnDiffView {
  fileChanges?: FileDiffInfoView[];
  sourceMessageId?: string;
  changeSetId?: string;
  status?: string;
  revertedAt?: number;
  undoable?: boolean;
  canUndo?: boolean;
  canReapply?: boolean;
}

export interface GetRootSessionInput {
  name: string;
}

export interface GetRootSessionResult {
  session?: SessionInfoView;
}

export interface ReplaceRootSessionInput {
  name: string;
  sessionId: string;
}

export interface ReplaceRootSessionResult {
  ok?: boolean;
}

export interface CreateSessionInput {
  name: string;
  workspaceDir?: string;
  parentSessionId?: string;
  title?: string;
  visibility?: string;
  purpose?: string;
  teamModeOff?: boolean;
  model?: ModelSelectionInput;
  runLocation?: RunLocationInput;
  appMode?: string;
  projectId?: number;
  sessionKind?: SessionKind;
  expectedAgentInstanceId?: string;
  computeEnvId?: string;
  computeWorkspaceRoot?: string;
  permissionMode?: string;
  computeSessionGrantJson?: string;
  advisor?: SessionAdvisorView;
}

export interface CreateSessionResult {
  agentName?: string;
  sessionId?: string;
  session?: SessionInfoView;
}

export interface UpdateSessionInput {
  id: string;
  title?: string;
  memoryPolicy?: SessionMemoryPolicyInput;
  projectId?: number;
}

export interface UpdateSessionResult {
  session?: SessionInfoView;
}

export interface GetSessionUsageInput {
  id: string;
  fromMs?: number;
  toMs?: number;
}

export interface GetSessionUsageResult {
  summary?: SessionTokenUsageSummaryView;
  rows?: SessionTokenUsageRowView[];
}

export interface GetPeekContextInput {
  id: string;
}

export interface GetPeekContextResult {
  context?: string;
}

export interface GetSessionDiffInput {
  id: string;
  messageId?: string;
}

export interface GetSessionDiffResult {
  diffs?: FileDiffInfoView[];
  changeSetId?: string;
}

export interface DeleteSessionInput {
  id: string;
}

export interface DeleteSessionResult {
  success?: boolean;
}

export interface ArchiveSessionInput {
  id: string;
  archived?: boolean;
}

export interface ArchiveSessionResult {
  success?: boolean;
}

export interface CompressSessionInput {
  id: string;
  archived?: boolean;
}

export interface CompressSessionResult {
  success?: boolean;
}

export interface ListQueueMessagesInput {
  id: string;
}

export interface ListQueueMessagesResult {
  items?: QueuedMessageItemView[];
  paused?: boolean;
  pendingCount?: number;
}

export interface GetQueueItemInput {
  id: string;
  itemId: string;
}

export interface GetQueueItemResult {
  item?: QueuedMessageItemView;
}

export interface EnqueueMessageInput {
  id: string;
  content?: string;
  model?: ModelSelectionInput;
  attachments?: AttachmentInput[];
  clientRequestId?: string;
  expiresAt?: number;
  reviewRequest?: ReviewRequest;
  clientIntent?: string;
  computerUse?: ComputerUseInput;
  permissionMode?: string;
  genUi?: GenUiInput;
}

export interface EnqueueMessageResult {
  itemId?: string;
  status?: string;
  position?: number;
}

export interface UpdateQueueItemInput {
  id: string;
  itemId: string;
  content?: string;
  model?: ModelSelectionInput;
  attachments?: AttachmentInput[];
  expiresAt?: number;
}

export interface UpdateQueueItemResult {
  item?: QueuedMessageItemView;
}

export interface ReorderQueueInput {
  id: string;
  itemIds: string[];
}

export interface ReorderQueueResult {
  items?: QueuedMessageItemView[];
}

export interface DeleteQueueItemInput {
  id: string;
  itemId: string;
}

export interface DeleteQueueItemResult {
  item?: QueuedMessageItemView;
}

export interface GetTurnDiffInput {
  id: string;
  assistantMessageId?: string;
}

export interface GetTurnDiffResult {
  fileChanges?: FileDiffInfoView[];
  sourceMessageId?: string;
  changeSetId?: string;
  status?: string;
  revertedAt?: number;
  undoable?: boolean;
  canUndo?: boolean;
  canReapply?: boolean;
}

export interface RequestCompactionInput {
  name: string;
  id: string;
  reason?: string;
  customInstructions?: string;
}

export interface RequestCompactionResult {
  success: boolean;
  sessionId?: string;
  compactionId?: string;
  messagesBefore?: number;
  messagesAfter?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  error?: string;
  code?: string;
}

export interface RevertTurnDiffInput {
  id: string;
  changeSetId?: string;
  assistantMessageId?: string;
}

export interface RevertTurnDiffResult {
  success?: boolean;
  error?: string;
  turnDiff?: TurnDiffView;
}

export interface ReapplyTurnDiffInput {
  id: string;
  changeSetId?: string;
  assistantMessageId?: string;
  turnId?: string;
}

export interface ReapplyTurnDiffResult {
  success: boolean;
  error?: string;
  fileChanges?: FileDiffInfoView[];
  sourceMessageId?: string;
  changeSetId?: string;
  status?: string;
  revertedAt?: number;
  undoable?: boolean;
  canUndo?: boolean;
  canReapply?: boolean;
}

export interface ListSessionFilesInput {
  id: string;
  limit?: number;
  cursor?: string;
}

export interface ListSessionFilesResult {
  nodes?: DriveNode[];
  nextCursor?: string;
  hasMore?: boolean;
}

export interface DriveNode {
  nodeId?: string;
  nodeType?: DriveNodeType;
  parentId?: string;
  name?: string;
  fileExt?: string;
  category?: string;
  mimeType?: string;
  sizeBytes?: number;
  cdnUrl?: string;
  source?: DriveNodeSource;
  sessionId?: string;
  childCount?: number;
  createdAt?: number;
  updatedAt?: number;
  isFavorited?: boolean;
  frontPageScreenshot?: string;
  path?: string;
  projectId?: number;
  isDeployedSite?: boolean;
  thumbnailUrl?: string;
  firstDeliveredAtMs?: number;
  artifactRole?: string;
  artifactRoleSource?: string;
  website?: DriveWebsiteInfo;
}

export interface ConnectorActionState {
  canConnect?: boolean;
  canDisconnect?: boolean;
  connectButtonText?: string;
  disabledReason?: string;
}

export interface ConnectorConnectionView {
  status?: string;
  connectedAtMs?: number;
  expiresAtMs?: number;
  lastUsedAtMs?: number;
  statusReason?: string;
}

export interface ReviewRequest {
  scope: string;
}

export interface PluginPackageVersion {
  name: string;
  version: string;
  archiveSha256: string;
  contentDigest: string;
}

export interface PluginCapabilitySummary {
  appCount: number;
  mcpServerCount: number;
  skillCount: number;
  hookCount?: number;
  agentCount?: number;
  harnessCount?: number;
}

export interface PluginAppInfo {
  provider: string;
  displayName?: string;
  logoUrl?: string;
  status?: string;
  connection?: ConnectorConnectionView;
  actions?: ConnectorActionState;
  darkLogoUrl?: string;
}

export interface PluginMcpServerInfo {
  name: string;
  transport: string;
  description?: string;
  configJson: string;
}

export interface PluginSkillInfo {
  name: string;
  displayName?: string;
  description?: string;
  content: string;
}

export interface PluginMarketplaceSummary {
  name: string;
  version?: string;
  displayName?: string;
  description?: string;
  author?: string;
  iconUrl?: string;
  capabilities: PluginCapabilitySummary;
  installExists: boolean;
  enabled: boolean;
  category?: MarketplaceCategory;
  darkIconUrl?: string;
  installationPolicy?: PluginInstallationPolicy;
  tags?: PluginTag[];
  marketplace?: string;
  updateAvailable?: boolean;
  unavailableReason?: string;
  nameOwner?: string;
  recommendation?: PluginRecommendation;
  exampleQueries?: string[];
  deliveryTargets?: PluginDeliveryTarget[];
  canEditMiniAppAppearance?: boolean;
}

export interface PluginMarketplaceDetail {
  summary: PluginMarketplaceSummary;
  apps: PluginAppInfo[];
  mcpServers: PluginMcpServerInfo[];
  skills: PluginSkillInfo[];
  exampleQueries?: string[];
  showcaseConfig?: PluginShowcaseConfig;
  agents?: PluginAgentInfo[];
  dependencies?: string[];
  postInstall?: PluginPostInstallAction;
}

export interface GithubPluginSource {
  repositoryUrl: string;
  commitSha: string;
  subPath?: string;
}

export interface PluginImportDiagnostic {
  code: string;
  capability?: string;
  name?: string;
}

export interface PreviewGithubPluginInput {
  url: string;
  readmeLocale?: string;
}

export interface GithubPluginPreview {
  summary: PluginMarketplaceSummary;
  skillCount: number;
  mcpServerCount: number;
  hasStdioMcp: boolean;
  miniApp?: GithubPluginMiniAppPreview;
}

export interface PreviewGithubPluginResult {
  source: GithubPluginSource;
  plugin: GithubPluginPreview;
  diagnostics: PluginImportDiagnostic[];
  packageSizeBytes: number;
  canImport: boolean;
}

export interface ImportGithubPluginInput {
  source: GithubPluginSource;
}

export interface ImportGithubPluginResult {
  plugin: PluginMarketplaceSummary;
}

export interface PluginCapabilityProvenance {
  pluginName: string;
  pluginVersion?: string;
  source: InstalledPluginSource;
  capabilityType: PluginCapabilityType;
  capabilityName: string;
  iconUrl?: string;
  darkIconUrl?: string;
}

export interface InstalledPluginSummary {
  name: string;
  version?: string;
  displayName?: string;
  description?: string;
  author?: string;
  iconUrl?: string;
  capabilities: PluginCapabilitySummary;
  source: InstalledPluginSource;
  enabled: boolean;
  category?: MarketplaceCategory;
  darkIconUrl?: string;
  installationPolicy?: PluginInstallationPolicy;
  marketplace?: string;
  updateAvailable?: boolean;
  nameOwner?: string;
  unavailableReason?: string;
  hasLocalChanges?: boolean;
  canEditMiniAppAppearance?: boolean;
}

export interface ListMarketplacePluginsInput {
  cursor?: string;
  limit?: number;
  keyword?: string;
  category?: MarketplaceCategory;
  skillCursor?: string;
  skillLimit?: number;
  source?: InstalledPluginSource;
  skillSourceType?: SkillSourceType;
  skillSortType?: SkillSortType;
  marketplace?: string;
  includeDesktopOnly?: boolean;
}

export interface ListMarketplacePluginsResult {
  plugins: PluginMarketplaceSummary[];
  nextCursor?: string;
  hasMore?: boolean;
  marketplaceSkills?: SkillHubItem[];
  skillNextCursor?: string;
  skillHasMore?: boolean;
  pluginTotal?: number;
  cursorResetRequired?: boolean;
  tagDefinitions?: PluginTag[];
}

export interface GetMarketplacePluginInput {
  pluginName: string;
  source?: InstalledPluginSource;
  marketplace?: string;
  includeDesktopOnly?: boolean;
}

export interface GetMarketplacePluginResult {
  plugin?: PluginMarketplaceDetail;
}

export interface ListInstalledPluginsInput {
  cursor?: string;
  limit?: number;
  keyword?: string;
}

export interface ListInstalledPluginsResult {
  plugins: InstalledPluginSummary[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface EnabledPluginSummary {
  name: string;
  displayName?: string;
  iconUrl?: string;
  darkIconUrl?: string;
}

export interface ListEnabledPluginsInput {
}

export interface MutatePluginInput {
  pluginName: string;
  source?: InstalledPluginSource;
  marketplace?: string;
}

export interface MutatePluginResult {
  source: InstalledPluginSource;
  installExists: boolean;
  enabled: boolean;
  package?: PluginPackageVersion;
  installationPolicy?: PluginInstallationPolicy;
  discardedLocalChanges?: string[];
  postInstall?: PluginPostInstallAction;
}

export interface CreatorInfo {
  userId?: string;
  userName?: string;
  avatarUrl?: string;
}

export interface SkillInfo {
  name: string;
  displayName?: string;
  description?: string;
  displayDescription?: string;
  scope?: SkillScope;
  sourceType?: SkillSourceType;
  agentName?: string;
  url?: string;
  id?: number;
  createdAt?: number;
  updatedAt?: number;
  creatorInfo?: CreatorInfo;
  locationUri?: string;
  displayNames?: Record<string, string>;
  descriptions?: Record<string, string>;
  sourceKind?: string;
  enabled?: boolean;
  publisherSourceType?: SkillSourceType;
  shareable?: boolean;
}

export interface SkillHubItem {
  id: number;
  name: string;
  displayName?: string;
  description?: string;
  displayDescription?: string;
  content?: string;
  sourceUrl?: string;
  sourceType?: SkillSourceType;
  creatorInfo?: CreatorInfo;
  useCount?: number;
  added?: boolean;
  createdAt?: number;
  updatedAt?: number;
  category?: MarketplaceCategory;
}

export interface SkillFileInfo {
  name: string;
  path: string;
  isDir?: boolean;
}

export interface ListRuntimeSkillsInput {
  agentName?: string;
  sessionId?: string;
  workspaceDir?: string;
  includePluginSkills?: boolean;
}

export interface ListRuntimeSkillsResult {
  skills?: SkillInfo[];
  refreshedAt?: number;
}

export interface AgentDetail {
  name?: string;
  displayName?: string;
  agentRole?: string;
  rootSessionId?: string;
  agentConfigDir?: string;
  createdAt?: number;
  updatedAt?: number;
  defaultWorkspaceDir?: string;
  userDefaultWorkspaceDir?: string;
  creationSource?: AgentCreationSource;
  avatar?: string;
  description?: string;
  showInImBinding?: boolean;
  showInAgentList?: boolean;
  persona?: string;
  systemPrompt?: string;
}

export interface ListAgentsInput {
  limit?: number;
  offset?: number;
  search?: string;
  include?: string;
  excludePrimary?: boolean;
}

export interface ListAgentsResult {
  agents?: AgentDetail[];
}

export interface CreateAgentInput {
  name?: string;
  displayName?: string;
  persona?: string;
  systemPrompt?: string;
  description?: string;
  avatar?: string;
  defaultWorkspaceDir?: string;
  avatarObjectKey?: string;
  definitionOnly?: boolean;
  initialDefinition?: AgentConfiguredDefinition;
}

export interface CreateAgentResult {
  name?: string;
  rootSessionId?: string;
}

export interface GetAgentInput {
  name: string;
  include?: string;
}

export interface GetAgentResult {
  agent?: AgentDetail;
}

export interface UpdateAgentInput {
  name: string;
  displayName?: string;
  persona?: string;
  systemPrompt?: string;
  description?: string;
  avatar?: string;
  avatarObjectKey?: string;
}

export interface UpdateAgentResult {
  success?: boolean;
  agent?: AgentDetail;
}

export interface DeleteAgentInput {
  name: string;
}

export interface DeleteAgentResult {
  success?: boolean;
}

export interface AgentConfiguredMavisFields {
  displayName?: string;
  avatar?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  defaultWorkspaceDir?: string;
  extensionSkills?: string[];
}

export interface AgentConfiguredDefinition {
  name: string;
  description: string;
  model?: string;
  effort?: string;
  tools?: string[];
  disallowedTools?: string[];
  mcpServers?: string[];
  skills?: string[];
  mavis?: AgentConfiguredMavisFields;
  systemPrompt: string;
  modelMode?: string;
}

export interface CronSessionConfig {
  mode?: string;
  sessionId?: string;
  keepSessions?: number;
}

export interface ActiveHours {
  start?: string;
  end?: string;
}

export interface CronTask {
  cronId?: string;
  cronName?: string;
  agentName?: string;
  schedule?: string;
  timezone?: string;
  enabled?: boolean;
  prompt?: string;
  session?: CronSessionConfig;
  activeHours?: ActiveHours;
  status?: string;
  lastRun?: number;
  lastResult?: string;
  lastError?: string;
  nextRun?: number;
  projectId?: number;
  model?: ModelSelectionInput;
  scheduleKind?: CloudCronScheduleKind;
  runAt?: number;
  runCount?: number;
}

export interface CreateCronInput {
  name: string;
  cronName: string;
  schedule?: string;
  prompt?: string;
  timezone?: string;
  activeHours?: ActiveHours;
  session?: CronSessionConfig;
  enabled?: boolean;
  projectId?: number;
  model?: ModelSelectionInput;
  scheduleKind?: CloudCronScheduleKind;
  runAt?: number;
  runCount?: number;
}

export interface UpdateCronInput {
  cronId: string;
  enabled?: boolean;
  schedule?: string;
  timezone?: string;
  activeHours?: ActiveHours;
  prompt?: string;
  session?: CronSessionConfig;
  projectId?: number;
  model?: ModelSelectionInput;
  scheduleKind?: CloudCronScheduleKind;
  runAt?: number;
  runCount?: number;
}

export interface CronDeliveryRequest {
  cronId: string;
  runId: string;
  sessionId: string;
  text: string;
}

export interface CronDeliveryResult {
  delivered: boolean;
  errorCode?: string;
  error?: string;
}

export interface GoalVerificationSummary {
  backend?: string;
  verdict?: string;
  reason?: string;
  missing?: string[];
  notMetStreak?: number;
  at?: number;
}

export interface GoalExecutionState {
  waitReason?: string;
  waitSince?: number;
  waitedTasks?: GoalWaitedTask[];
  finishedTaskCount?: number;
  backgroundTasksUnreadable?: boolean;
}

export interface GoalState {
  goalId?: string;
  sessionId?: string;
  objective?: string;
  status?: string;
  createdAt?: number;
  updatedAt?: number;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  tokenBudget?: number;
  hasKickoffAttachments?: boolean;
  turnsUsed?: number;
  statusReason?: string;
  lastVerification?: GoalVerificationSummary;
  execution?: GoalExecutionState;
  dismissedAt?: number;
  objectiveResources?: AttachmentInput[];
  accountingVersion?: number;
  requestsUsed?: number;
  workRequests?: number;
  graceRequests?: number;
  legacyTurns?: number;
  reservedRequests?: number;
  unknownRequests?: number;
  usageIncomplete?: boolean;
  usageRecoveryScheduled?: boolean;
  tokenUsage?: GoalTokenUsage;
  requestLimit?: number;
  activeSecondsLimit?: number;
  effectiveLimits?: GoalEffectiveLimits;
}

export interface CreateGoalInput {
  sessionId: string;
  objective?: string;
  tokenBudget?: number;
  attachments?: AttachmentInput[];
  objectiveResources?: AttachmentInput[];
  sendBehavior?: string;
}

export interface PatchGoalInput {
  sessionId: string;
  status?: string;
  objective?: string;
  tokenBudget?: number;
  objectiveResources?: AttachmentInput[];
  expectedGoalId?: string;
  expectedUpdatedAt?: number;
}

export interface PendingPermissionItem {
  requestId?: string;
  toolName?: string;
  ruleContents?: string[];
  toolInput?: string;
  toolDescription?: string;
  reason?: string;
  sessionId?: string;
  agentName?: string;
  allowAlwaysSupported?: boolean;
  createdAt?: number;
  permissionScope?: string;
  approvalContextJson?: string;
  taskSessionId?: string;
  bunnyMainSessionId?: string;
}

export interface ReplyPermissionInput {
  name: string;
  requestId: string;
  reply: PermissionReply;
  message?: string;
  permissionMode?: string;
  approvalGrantJson?: string;
}

export interface ReplyPermissionResult {
  success?: boolean;
}

export interface ListPendingPermissionsInput {
  bunnyMainSessionId?: string;
}

export interface QuestionnaireImage {
  src: string;
  alt?: string;
  caption?: string;
  width?: number;
  height?: number;
}

export interface QuestionnaireOption {
  id: string;
  label: string;
  description?: string;
  image?: QuestionnaireImage;
  recommended?: boolean;
}

export interface QuestionnaireStep {
  id: string;
  header?: string;
  question: string;
  description?: string;
  image?: QuestionnaireImage;
  selectionMode: QuestionnaireSelectionMode;
  options?: QuestionnaireOption[];
  allowOther: boolean;
  otherPlaceholder: string;
  required: boolean;
}

export interface QuestionnaireToolCall {
  messageId: string;
  callId: string;
}

export interface QuestionnaireRequester {
  sessionId: string;
  runId?: string;
  toolCallId?: string;
  agentName?: string;
  taskSessionId?: string;
  bunnyMainSessionId?: string;
}

export interface QuestionnairePresentation {
  replaceComposer: boolean;
  showProgress: boolean;
  allowBackNavigation: boolean;
}

export interface QuestionnairePlanReviewView {
  markdown: string;
  path: string;
}

export interface QuestionnaireModePayload {
  featureKey?: string;
  planReview?: QuestionnairePlanReviewView;
  pluginPreparation?: QuestionnairePluginPreparation;
}

export interface QuestionnaireRequestView {
  schemaVersion: number;
  id: string;
  title?: string;
  tool?: QuestionnaireToolCall;
  requester?: QuestionnaireRequester;
  presentation: QuestionnairePresentation;
  steps: QuestionnaireStep[];
  expiresAt?: number;
  status?: QuestionnaireStatus;
  createdAt?: number;
  mode?: string;
  modePayload?: QuestionnaireModePayload;
  purpose?: QuestionnairePurpose;
  reopenReason?: QuestionnaireReopenReason;
  prefillAnswers?: QuestionnaireReplyAnswer[];
  responseMode?: string;
  answeredAt?: number;
  injectedAt?: number;
  countdownSeconds?: number;
  syncWaiting?: boolean;
  originTurnRunning?: boolean;
}

export interface QuestionnaireReplyAnswer {
  stepId: string;
  selectedOptionIds?: string[];
  selectedOther?: boolean;
  otherText?: string;
  skipped?: boolean;
  contextImages?: QuestionnaireContextImage[];
}

export interface ReplyQuestionnaireInput {
  name: string;
  requestId: string;
  schemaVersion: number;
  answers: QuestionnaireReplyAnswer[];
  submittedAt?: number;
}

export interface ReplyQuestionnaireResult {
  ok: boolean;
  requestId: string;
  sessionId: string;
  agentName?: string;
  answeredAt: number;
  state?: QuestionnaireStateView;
}

export interface DismissQuestionnaireInput {
  name: string;
  requestId: string;
}

export interface DismissQuestionnaireResult {
  ok: boolean;
  requestId: string;
  sessionId: string;
  agentName?: string;
  dismissedAt: number;
}

export interface GetPendingQuestionnaireInput {
  name: string;
  sessionId: string;
  includeUnanswered?: boolean;
}

export interface GetPendingQuestionnaireResult {
  request?: QuestionnaireRequestView;
  unansweredRequests?: QuestionnaireRequestView[];
}

export interface GetLatestPlanReviewInput {
  name: string;
  sessionId: string;
}

export interface GetQuestionnaireResult {
  request?: QuestionnaireRequestView;
  status?: QuestionnaireStatus;
  sessionId?: string;
  agentName?: string;
  createdAt?: number;
  answeredAt?: number;
  dismissedAt?: number;
}

export interface LocalMcpOAuthConfig {
  clientId?: string;
  scopes?: string[];
  callbackPort?: number;
  callbackHost?: string;
  authServerMetadataUrl?: string;
  clientSecretConfigured?: boolean;
}

export interface LocalMcpServerSummary {
  name: string;
  enabled: boolean;
  transport?: string;
  description?: string;
  configJson: string;
  endpoint?: string;
  authState?: string;
}

export interface ListLocalMcpServersInput {
  keyword?: string;
}

export interface ListLocalMcpServersResult {
  servers: LocalMcpServerSummary[];
}

export interface SessionActivityItem {
  kind: SessionActivityKind;
  sessionId: string;
  refId?: string;
  status?: string;
  detail?: string;
  atMs?: number;
}

export interface GetSessionActivityInput {
  id: string;
}

export interface GetSessionActivityResult {
  state: SessionActivityState;
  items?: SessionActivityItem[];
  sessionCount?: number;
  truncated?: boolean;
  checkedAtMs?: number;
}

export interface SelectAdvisorModelInput {
  enabled: boolean;
  providerId?: string;
  modelId?: string;
  sessionId?: string;
  thinking?: ModelThinkingInput;
  contextLimit?: number;
}

export interface SelectAdvisorModelResult {
  advisor?: SessionAdvisorView;
}

export interface ApiKeyRest {
  reason: string;
  status?: number;
  until: number;
}

export interface ApiKeyProbe {
  ok: boolean;
  status?: number;
  error?: string;
  ms?: number;
  modelId?: string;
  at: number;
}

export interface ApiKeyInfo {
  id: string;
  name?: string;
  masked: string;
  enabled: boolean;
  rest?: ApiKeyRest;
  lastProbe?: ApiKeyProbe;
}

export interface ApiKeyDraft {
  id?: string;
  name?: string;
  key?: string;
  enabled: boolean;
}


export const PluginMarketplaceSourceKind = {
  OFFICIAL: 1,
  LOCAL: 2,
  GIT: 3,
  DIRECTORY: 4,
} as const;
export type PluginMarketplaceSourceKind =
  (typeof PluginMarketplaceSourceKind)[keyof typeof PluginMarketplaceSourceKind];

export const QuestionnaireReopenReason = {
  ContentRecall: 1,
} as const;
export type QuestionnaireReopenReason =
  (typeof QuestionnaireReopenReason)[keyof typeof QuestionnaireReopenReason];

export interface PluginTag {
  key: string;
  displayName: string;
}

export interface PluginRecommendation {
  enabled: boolean;
  brandKeywords: string[];
}

export const PluginDeliveryTarget = {
  DESKTOP: 1,
  CLOUD: 2,
} as const;
export type PluginDeliveryTarget = (typeof PluginDeliveryTarget)[keyof typeof PluginDeliveryTarget];

export interface PluginShowcaseConfig {
  items: PluginShowcase[];
}

export interface PluginAgentInfo {
  name: string;
  description?: string;
  content: string;
}

export interface PluginPostInstallAction {
  type: PluginPostInstallActionType;
  label: string;
  url?: string;
  browser?: PluginPostInstallBrowser;
  settingsPage?: PluginPostInstallSettingsPage;
}

export interface PluginMarketplaceSource {
  kind: PluginMarketplaceSourceKind;
  url?: string;
  ref?: string;
  sparsePaths?: string[];
  path?: string;
}

export interface PluginMarketplaceInfo {
  name: string;
  displayName?: string;
  description?: string;
  source: PluginMarketplaceSource;
  builtIn: boolean;
  autoUpdate: boolean;
  pluginCount?: number;
  installedPlugins: string[];
  lastSyncedAtMs?: number;
  lastErrorCode?: string;
}

export interface PluginMarketplaceUninstallFailure {
  pluginId: string;
  errorCode: string;
}

export interface ComputerUseInput {
  enable: boolean;
}

export interface GenUiInput {
  states?: GenUiStateSnapshot[];
  publish?: GenUiPublishInput;
}

export interface SideChatRelationView {
  mainSessionId: string;
  createdAtMs: number;
}

export interface SideChatOriginView {
  mainSessionId: string;
  capturedAtMs: number;
  historyRevision: string;
  sourceMessageId?: string;
  inheritedThroughMessageId?: string;
}

export interface SideChatPageView {
  items: SessionInfoView[];
  hasMore: boolean;
  nextCursor?: string;
}

export interface SessionAssignmentCompletionView {
  state: string;
  by: string;
  at: number;
  summary?: string;
  artifacts?: string[];
  reason?: string;
  successorSessionId?: string;
  deliverables?: string[];
  evidence?: string[];
}

export interface SessionAssignmentView {
  assignerSessionId: string;
  assignerAgentName?: string;
  reportBack: boolean;
  assignedAt: number;
  via?: string;
  depth?: number;
  worklineId?: string;
  completion?: SessionAssignmentCompletionView;
}

export interface SessionComputeEnvView {
  envId: string;
  kind: number;
  name: string;
  status: number;
  osPlatform?: string;
  workspaceRoot?: string;
  permissionMode?: string;
}

export interface SessionExternalAssistantView {
  pluginId: string;
  label: string;
  phase?: string;
  attachments?: string[];
  canWait?: boolean;
  perRequest?: boolean;
}

export interface SessionTreeChild {
  sessionId?: string;
  agentName?: string;
  title?: string;
  createdAt?: number;
  status?: SessionStatusInfoView;
  sessionKind?: SessionKind;
}

export interface SessionTreeNode {
  session?: SessionInfoView;
  childSessions?: SessionTreeChild[];
}

export interface SessionTreeNodeView {
  session?: SessionInfoView;
  childSessions?: SessionTreeChildView[];
}

export interface SessionSearchMessageMatch {
  sessionId: string;
  messageId: string;
  snippet: string;
}

export interface SessionSearchProject {
  sessionId: string;
  projectKey: string;
}

export interface SessionFileSync {
  path: string;
  nodeId: string;
  drivePath?: string;
  modified?: boolean;
}

export interface SessionFileSyncSource {
  sessionId: string;
  path: string;
  nodeId: string;
  updatedAtMs: number;
  sha256: string;
  accountId?: string;
}

export interface PromptSuggestionUsageView {
  inputTokens?: number;
  outputTokens?: number;
}

export interface ArtifactView {
  id: string;
  name: string;
  path: string;
  extension: string;
  category: string;
  sessionId: string;
  sessionTitle: string;
  sessionArchived: boolean;
  workspaceDir: string;
  messageId: string;
  deliveredAtMs: number;
  fileStatus: string;
  spaceId?: string;
  origin?: string;
  sourceAvailable?: boolean;
  updatedAtMs?: number;
  artifactRole?: string;
  artifactRoleSource?: string;
}

export interface ArtifactSpaceContext {
  id: string;
  name: string;
  path: string;
  kind: string;
}

export interface ArtifactSpaceView {
  id: string;
  name: string;
  color: string;
  count: number;
  objective?: string;
  updatedAtMs?: number;
  context: ArtifactSpaceContext[];
  projects: string[];
  createdAtMs: number;
  lastActivityAtMs?: number;
}

export interface AssignmentActivityView {
  kind: string;
  target?: string;
  at: number;
}

export interface SessionAssignmentStateView {
  session: SessionInfoView;
  state: string;
  pendingPermissionCount?: number;
  pendingQuestionCount?: number;
  waitingDetail?: string;
  turnStartedAt?: number;
  turnEndedAt?: number;
  errorMessage?: string;
  projectName?: string;
  activity?: AssignmentActivityView;
  stalled?: boolean;
  stallReason?: string;
  reviewing?: boolean;
  artifactCount?: number;
  reportPending?: boolean;
  executorRuntimeId?: string;
  host?: string;
  dispatchState?: string;
  connectionState?: string;
  gitBranch?: string;
  gitAheadCount?: number;
  gitDirtyCount?: number;
}

export interface BunnyGreetingResult {
  greeting: string;
  prompts: string[];
}

export interface BunnyGreetingState {
  status: string;
  attempt: number;
  requestId?: string;
  turnId?: string;
  result?: BunnyGreetingResult;
  error?: string;
}

export interface AddPluginMarketplaceInput {
  source: string;
  ref?: string;
  sparsePaths?: string[];
  autoUpdate?: boolean;
}

export interface AddPluginMarketplaceResult {
  marketplace: PluginMarketplaceInfo;
  alreadyAdded: boolean;
}

export interface ListPluginMarketplacesInput {
}

export interface ListPluginMarketplacesResult {
  marketplaces: PluginMarketplaceInfo[];
}

export interface RefreshPluginMarketplacesInput {
  marketplaceName?: string;
}

export interface RefreshPluginMarketplacesResult {
  marketplaces: PluginMarketplaceInfo[];
  updatedPlugins?: string[];
  failedPlugins?: PluginMarketplaceUninstallFailure[];
}

export interface RemovePluginMarketplaceInput {
  marketplaceName: string;
}

export interface RemovePluginMarketplaceResult {
  removed: boolean;
  uninstalledPlugins: string[];
  failedPlugins: PluginMarketplaceUninstallFailure[];
}

export interface SetPluginMarketplaceAutoUpdateInput {
  marketplaceName: string;
  autoUpdate: boolean;
}

export interface SetPluginMarketplaceAutoUpdateResult {
  marketplace: PluginMarketplaceInfo;
}

export interface GetMiniAppAppearanceInput {
  pluginName: string;
  expectedAccountId: string;
}

export interface MiniAppAppearanceResult {
  ok: boolean;
  displayName?: string;
  iconUrl?: string;
  defaultDisplayName?: string;
  defaultIconUrl?: string;
  hasCustomIcon?: boolean;
  code?: string;
}

export interface UpdateMiniAppAppearanceInput {
  pluginName: string;
  displayName?: string;
  iconPng?: string;
  expectedAccountId: string;
}

export interface GetPromptSuggestionInput {
  id: string;
  turnId: string;
}

export interface GetPromptSuggestionResult {
  suggestion?: string;
  promptVersion?: string;
  generatedAt?: number;
  elapsedMs?: number;
  usage?: PromptSuggestionUsageView;
  status?: string;
}

export interface CancelPromptSuggestionInput {
  id: string;
  turnId: string;
}

export interface CancelPromptSuggestionResult {
  cancelled: boolean;
}

export interface GetSessionToolCallResultInput {
  id: string;
  msgId: string;
  toolCallId: string;
}

export interface GetSessionToolCallResultResult {
  toolCall?: SessionToolCallView;
}

export interface ListArtifactsInput {
  limit?: number;
  cursor?: string;
  retryIndex?: boolean;
  spaceId?: string;
}

export interface ListArtifactsResult {
  artifacts: ArtifactView[];
  hasMore: boolean;
  nextCursor?: string;
  indexing: boolean;
  indexErrorCount: number;
  spaces: ArtifactSpaceView[];
}

export interface GetSessionFileSyncsInput {
  id: string;
  paths: string[];
}

export interface GetSessionFileSyncsResult {
  syncs?: SessionFileSync[];
}

export interface RecordSessionFileSyncInput {
  id: string;
  path: string;
  nodeId: string;
  sha256: string;
  drivePath?: string;
  accountId?: string;
}

export interface RecordSessionFileSyncResult {
  sync?: SessionFileSync;
}

export interface BindSessionFileSyncOwnerInput {
  sources: SessionFileSyncSource[];
  accountId: string;
}

export interface BindSessionFileSyncOwnerResult {
}

export interface InvalidateSessionFileSyncSourcesInput {
  sources: SessionFileSyncSource[];
}

export interface InvalidateSessionFileSyncSourcesResult {
  removed: SessionFileSyncSource[];
}

export interface QuerySessionFileSyncSourcesInput {
  nodeIds?: string[];
  offset?: number;
  limit?: number;
}

export interface QuerySessionFileSyncSourcesResult {
  sources: SessionFileSyncSource[];
  hasMore: boolean;
}

export interface GetSidebarSessionTreeInput {
  limit?: number;
  cursor?: string;
  projectId?: string;
}

export interface GetSidebarSessionTreeResult {
  sessions?: SessionTreeNode[];
  hasMore?: boolean;
  nextCursor?: string;
}

export interface SearchSessionsInput {
  keyword?: string;
  limit?: number;
  agentName?: string;
  cursor?: string;
  workspaceDirs?: string[];
  projectIds?: string[];
  includeArchived?: boolean;
  projectKeys?: string[];
}

export interface SearchSessionsResult {
  sessions?: SessionInfoView[];
  hasMore?: boolean;
  nextCursor?: string;
  messageMatches?: SessionSearchMessageMatch[];
  sessionProjects?: SessionSearchProject[];
}

export interface GetSessionInput {
  id: string;
  includeSideChats?: boolean;
  sideChatsLimit?: number;
  sideChatsCursor?: string;
  source?: string;
}

export interface GetSessionResult {
  session?: SessionInfoView;
  sideChats?: SideChatPageView;
}

export interface GetSessionTreeInput {
  name: string;
  limit?: number;
  cursor?: string;
  includeArchived?: boolean;
  onlyArchived?: boolean;
  onlyCompressed?: boolean;
  excludePurposePrefix?: string;
  includePurposePrefix?: string;
  includeHidden?: boolean;
}

export interface GetSessionTreeResult {
  sessions?: SessionTreeNodeView[];
  hasMore?: boolean;
  nextCursor?: string;
}

export interface ListSessionsInput {
  name: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  includeArchived?: boolean;
  onlyArchived?: boolean;
  onlyCompressed?: boolean;
  excludePurposePrefix?: string;
  includePurposePrefix?: string;
  includeHidden?: boolean;
}

export interface ListSessionsResult {
  sessions?: SessionInfoView[];
  hasMore?: boolean;
  nextCursor?: string;
}

export type AbortSessionReq = AbortSessionInput;
export type AbortSessionResp = AbortSessionResult;
export type AddPluginMarketplaceReq = AddPluginMarketplaceInput;
export type AddPluginMarketplaceResp = AddPluginMarketplaceResult;
export type ArchiveSessionReq = ArchiveSessionInput;
export type ArchiveSessionResp = ArchiveSessionResult;
export type AttachmentReq = AttachmentInput;
export type BindSessionFileSyncOwnerReq = BindSessionFileSyncOwnerInput;
export type BindSessionFileSyncOwnerResp = BindSessionFileSyncOwnerResult;
export type BunnyGreetingResp = BunnyGreetingResult;
export type CancelPromptSuggestionReq = CancelPromptSuggestionInput;
export type CancelPromptSuggestionResp = CancelPromptSuggestionResult;
export type CompressSessionReq = CompressSessionInput;
export type CompressSessionResp = CompressSessionResult;
export type ComputerUseReq = ComputerUseInput;
export type ContinueTurnReq = ContinueTurnInput;
export type CreateAgentReq = CreateAgentInput;
export type CreateAgentResp = CreateAgentResult;
export type CreateCronReq = CreateCronInput;
export type CreateGoalReq = CreateGoalInput;
export type CreateSessionReq = CreateSessionInput;
export type CreateSessionResp = CreateSessionResult;
export type CronDeliveryResp = CronDeliveryResult;
export type DeleteAgentReq = DeleteAgentInput;
export type DeleteAgentResp = DeleteAgentResult;
export type DeleteQueueItemReq = DeleteQueueItemInput;
export type DeleteQueueItemResp = DeleteQueueItemResult;
export type DeleteSessionReq = DeleteSessionInput;
export type DeleteSessionResp = DeleteSessionResult;
export type DismissQuestionnaireReq = DismissQuestionnaireInput;
export type DismissQuestionnaireResp = DismissQuestionnaireResult;
export type EditSessionMessageReq = EditSessionMessageInput;
export type EditSessionMessageResp = EditSessionMessageResult;
export type EnqueueMessageReq = EnqueueMessageInput;
export type EnqueueMessageResp = EnqueueMessageResult;
export type ForkSessionReq = ForkSessionInput;
export type ForkSessionResp = ForkSessionResult;
export type GenUiReq = GenUiInput;
export type GetAgentReq = GetAgentInput;
export type GetAgentResp = GetAgentResult;
export type GetLatestPlanReviewReq = GetLatestPlanReviewInput;
export type GetMarketplacePluginReq = GetMarketplacePluginInput;
export type GetMarketplacePluginResp = GetMarketplacePluginResult;
export type GetMessagesReq = GetMessagesInput;
export type GetMessagesResp = GetMessagesResult;
export type GetMiniAppAppearanceReq = GetMiniAppAppearanceInput;
export type GetPeekContextReq = GetPeekContextInput;
export type GetPeekContextResp = GetPeekContextResult;
export type GetPendingQuestionnaireReq = GetPendingQuestionnaireInput;
export type GetPendingQuestionnaireResp = GetPendingQuestionnaireResult;
export type GetPromptSuggestionReq = GetPromptSuggestionInput;
export type GetPromptSuggestionResp = GetPromptSuggestionResult;
export type GetQuestionnaireResp = GetQuestionnaireResult;
export type GetQueueItemReq = GetQueueItemInput;
export type GetQueueItemResp = GetQueueItemResult;
export type GetRootSessionReq = GetRootSessionInput;
export type GetRootSessionResp = GetRootSessionResult;
export type GetSessionActivityReq = GetSessionActivityInput;
export type GetSessionActivityResp = GetSessionActivityResult;
export type GetSessionDiffReq = GetSessionDiffInput;
export type GetSessionDiffResp = GetSessionDiffResult;
export type GetSessionFileSyncsReq = GetSessionFileSyncsInput;
export type GetSessionFileSyncsResp = GetSessionFileSyncsResult;
export type GetSessionForkOptionsReq = GetSessionForkOptionsInput;
export type GetSessionForkOptionsResp = GetSessionForkOptionsResult;
export type GetSessionReq = GetSessionInput;
export type GetSessionResp = GetSessionResult;
export type GetSessionRewindPreviewReq = GetSessionRewindPreviewInput;
export type GetSessionRewindPreviewResp = GetSessionRewindPreviewResult;
export type GetSessionSourceDetailReq = GetSessionSourceDetailInput;
export type GetSessionSourceDetailResp = GetSessionSourceDetailResult;
export type GetSessionToolCallResultReq = GetSessionToolCallResultInput;
export type GetSessionToolCallResultResp = GetSessionToolCallResultResult;
export type GetSessionTreeReq = GetSessionTreeInput;
export type GetSessionTreeResp = GetSessionTreeResult;
export type GetSessionUsageReq = GetSessionUsageInput;
export type GetSessionUsageResp = GetSessionUsageResult;
export type GetSidebarSessionTreeReq = GetSidebarSessionTreeInput;
export type GetSidebarSessionTreeResp = GetSidebarSessionTreeResult;
export type GetTurnDiffReq = GetTurnDiffInput;
export type GetTurnDiffResp = GetTurnDiffResult;
export type ImportGithubPluginReq = ImportGithubPluginInput;
export type ImportGithubPluginResp = ImportGithubPluginResult;
export type InspectTurnContinuationReq = InspectTurnContinuationInput;
export type InspectTurnContinuationResp = InspectTurnContinuationResult;
export type InvalidateSessionFileSyncSourcesReq = InvalidateSessionFileSyncSourcesInput;
export type InvalidateSessionFileSyncSourcesResp = InvalidateSessionFileSyncSourcesResult;
export type ListAgentsReq = ListAgentsInput;
export type ListAgentsResp = ListAgentsResult;
export type ListArtifactsReq = ListArtifactsInput;
export type ListArtifactsResp = ListArtifactsResult;
export type ListEnabledPluginsReq = ListEnabledPluginsInput;
export type ListEnabledPluginsResp = ListEnabledPluginsResult;
export type ListInstalledPluginsReq = ListInstalledPluginsInput;
export type ListInstalledPluginsResp = ListInstalledPluginsResult;
export type ListLocalMcpServersReq = ListLocalMcpServersInput;
export type ListLocalMcpServersResp = ListLocalMcpServersResult;
export type ListMarketplacePluginsReq = ListMarketplacePluginsInput;
export type ListMarketplacePluginsResp = ListMarketplacePluginsResult;
export type ListPendingPermissionsReq = ListPendingPermissionsInput;

export type ListPluginMarketplacesReq = ListPluginMarketplacesInput;
export type ListPluginMarketplacesResp = ListPluginMarketplacesResult;
export type ListQueueMessagesReq = ListQueueMessagesInput;
export type ListQueueMessagesResp = ListQueueMessagesResult;
export type ListRuntimeSkillsReq = ListRuntimeSkillsInput;
export type ListRuntimeSkillsResp = ListRuntimeSkillsResult;
export type ListSessionFilesReq = ListSessionFilesInput;
export type ListSessionFilesResp = ListSessionFilesResult;
export type ListSessionInputSummariesReq = ListSessionInputSummariesInput;
export type ListSessionInputSummariesResp = ListSessionInputSummariesResult;
export type ListSessionSourceHistoryReq = ListSessionSourceHistoryInput;
export type ListSessionSourceHistoryResp = ListSessionSourceHistoryResult;
export type ListSessionsReq = ListSessionsInput;
export type ListSessionsResp = ListSessionsResult;
export type MiniAppAppearanceResp = MiniAppAppearanceResult;
export type ModelSelectionReq = ModelSelectionInput;
export type ModelThinkingBudgetsReq = ModelThinkingBudgetsInput;
export type ModelThinkingReq = ModelThinkingInput;
export type MutatePluginReq = MutatePluginInput;
export type MutatePluginResp = MutatePluginResult;
export type PatchGoalReq = PatchGoalInput;
export type PreviewGithubPluginReq = PreviewGithubPluginInput;
export type PreviewGithubPluginResp = PreviewGithubPluginResult;
export type QuerySessionFileSyncSourcesReq = QuerySessionFileSyncSourcesInput;
export type QuerySessionFileSyncSourcesResp = QuerySessionFileSyncSourcesResult;
export type ReapplyTurnDiffReq = ReapplyTurnDiffInput;
export type ReapplyTurnDiffResp = ReapplyTurnDiffResult;
export type RecordSessionFileSyncReq = RecordSessionFileSyncInput;
export type RecordSessionFileSyncResp = RecordSessionFileSyncResult;
export type RefreshPluginMarketplacesReq = RefreshPluginMarketplacesInput;
export type RefreshPluginMarketplacesResp = RefreshPluginMarketplacesResult;
export type RemovePluginMarketplaceReq = RemovePluginMarketplaceInput;
export type RemovePluginMarketplaceResp = RemovePluginMarketplaceResult;
export type ReorderQueueReq = ReorderQueueInput;
export type ReorderQueueResp = ReorderQueueResult;
export type ReplaceRootSessionReq = ReplaceRootSessionInput;
export type ReplaceRootSessionResp = ReplaceRootSessionResult;
export type ReplyPermissionReq = ReplyPermissionInput;
export type ReplyPermissionResp = ReplyPermissionResult;
export type ReplyQuestionnaireReq = ReplyQuestionnaireInput;
export type ReplyQuestionnaireResp = ReplyQuestionnaireResult;
export type RequestCompactionReq = RequestCompactionInput;
export type RequestCompactionResp = RequestCompactionResult;
export type ResumeSessionReq = ResumeSessionInput;
export type RevertTurnDiffReq = RevertTurnDiffInput;
export type RevertTurnDiffResp = RevertTurnDiffResult;
export type RewindSessionReq = RewindSessionInput;
export type RewindSessionResp = RewindSessionResult;
export type RunLocationReq = RunLocationInput;
export type SearchSessionsReq = SearchSessionsInput;
export type SearchSessionsResp = SearchSessionsResult;
export type SelectAdvisorModelReq = SelectAdvisorModelInput;
export type SelectAdvisorModelResp = SelectAdvisorModelResult;
export type SendMessageReq = SendMessageInput;
export type SessionMemoryPolicyReq = SessionMemoryPolicyInput;
export type SetPluginMarketplaceAutoUpdateReq = SetPluginMarketplaceAutoUpdateInput;
export type SetPluginMarketplaceAutoUpdateResp = SetPluginMarketplaceAutoUpdateResult;
export type SteerSessionReq = SteerSessionInput;
export type SteerSessionResp = SteerSessionResult;
export type UpdateAgentReq = UpdateAgentInput;
export type UpdateAgentResp = UpdateAgentResult;
export type UpdateCronReq = UpdateCronInput;
export type UpdateMiniAppAppearanceReq = UpdateMiniAppAppearanceInput;
export type UpdateQueueItemReq = UpdateQueueItemInput;
export type UpdateQueueItemResp = UpdateQueueItemResult;
export type UpdateSessionReq = UpdateSessionInput;
export type UpdateSessionResp = UpdateSessionResult;


export interface PublishShareWorkResp {
  result: WorkShareCreateResult;
  item?: WorkShareOwnedItem;
  secretHits?: WorkShareSecretHit[];
}


export interface WorkShareSecretHit {
  path: string;
  line: number;
  ruleId: string;
  maskedValue: string;
}


export interface WorkShareOwnedItem {
  work: WorkShareView;
  stats: WorkShareStats;
  shareText?: string;
}


export interface WorkShareStats {
  viewCount: number;
  installCount: number;
}


export interface WorkShareView {
  code: string;
  kind: WorkShareKind;
  status: WorkShareStatus;
  name?: string;
  displayName?: string;
  description?: string;
  versionId?: string;
  manifestVersion?: string;
  iconUrl?: string;
  summaryJson?: string;
  author?: WorkShareAuthor;
  updatedAtMs?: number;
  shareUrl?: string;
  isMine?: boolean;
  viewCount?: number;
  sizeBytes?: number;
  publishedAtMs?: number;
}


export interface WorkShareAuthor {
  profileId: string;
  name?: string;
  avatarUrl?: string;
}


export const WorkShareStatus = {
  UNSPECIFIED: 0,
  ACTIVE: 1,
  REVOKED: 2,
  TAKEN_DOWN: 3,
} as const;
export type WorkShareStatus = (typeof WorkShareStatus)[keyof typeof WorkShareStatus];


export const WorkShareKind = {
  UNSPECIFIED: 0,
  PLUGIN: 1,
  SKILL: 2,
  MINI_APP: 3,
} as const;
export type WorkShareKind = (typeof WorkShareKind)[keyof typeof WorkShareKind];


export const WorkShareCreateResult = {
  UNSPECIFIED: 0,
  OK: 1,
  UNCHANGED: 2,
  PACKAGE_INVALID: 3,
  SECRET_DETECTED: 4,
  MODERATION_REJECTED: 5,
  MODERATION_UNAVAILABLE: 6,
  CONTENT_BLOCKED: 7,
  NAME_TAKEN_DOWN: 8,
  QUOTA_EXCEEDED: 9,
  CONTENT_TOO_LARGE: 10,
  DISABLED: 11,
} as const;
export type WorkShareCreateResult =
  (typeof WorkShareCreateResult)[keyof typeof WorkShareCreateResult];


export interface PackShareWorkReq {
  kind: WorkShareKind;
  pluginName?: string;
  skillLocationUri?: string;
}


export interface ListShareInstallationsResp {
  installations: WorkShareInstallation[];
}


export interface WorkShareInstallation {
  kind: WorkShareKind;
  localKey: string;
  shareCode: string;
  versionId: string;
  contentDigest: string;
  sharerProfileId: string;
  installedAtMs: number;
}


export const WorkSharePackDiagnosticCode = {
  UNSPECIFIED: 0,
  NOT_SHAREABLE: 1,
  UNREADABLE: 2,
  LIMIT_EXCEEDED: 3,
  INVALID_PATH: 4,
  SYMLINK_REJECTED: 5,
  INVALID_SKILL: 6,
} as const;
export type WorkSharePackDiagnosticCode =
  (typeof WorkSharePackDiagnosticCode)[keyof typeof WorkSharePackDiagnosticCode];


export const WorkShareConflictKind = {
  NONE: 0,
  OVERWRITABLE: 1,
  BLOCKED: 2,
} as const;
export type WorkShareConflictKind =
  (typeof WorkShareConflictKind)[keyof typeof WorkShareConflictKind];


export interface WorkShareMcpConsent {
  name: string;
  transport: string;
  command?: string;
  args?: string[];
  envKeys?: string[];
  url?: string;
}


export interface WorkSharePackDiagnostic {
  code: WorkSharePackDiagnosticCode;
  message: string;
  path?: string;
}


export interface WorkShareConflict {
  kind: WorkShareConflictKind;
  location?: string;
  existingPath?: string;
}


export interface WorkShareConsent {
  kind: WorkShareKind;
  mcpServers?: WorkShareMcpConsent[];
  hooks?: WorkShareHookConsent[];
  miniapp?: WorkShareMiniAppConsent;
  agents?: WorkShareNamedItem[];
  skills?: WorkShareNamedItem[];
  files?: WorkShareFileConsent[];
  diagnostics?: string[];
}


export interface WorkShareFileConsent {
  path: string;
  sizeBytes: number;
  isScript: boolean;
}


export interface WorkShareNamedItem {
  name: string;
  description?: string;
}


export interface WorkShareMiniAppConsent {
  entry: string;
  permissions?: string[];
}


export interface WorkShareHookConsent {
  event: string;
  matcher?: string;
  command: string;
  args?: string[];
}





export interface PinnedItem {
  itemType: PinnedItemType;
  id: string;
  type?: string;
  agent?: AgentDetail;
  session?: SessionInfoView;
  project?: PinnedProjectInfo;
  desktopProject?: ProjectDetail;
}


export interface ProjectDetail {
  key: string;
  projectId?: number;
  workspaceDir?: string;
  displayName?: string;
  archived?: boolean;
  latestActivityAt?: number;
  sessionCount?: number;
  state?: ProjectUserState;
  extraDataJson?: string;
  createdAt?: number;
  updatedAt?: number;
  workspaceRoots?: string[];
}


export interface ProjectUserState {
  pinned?: boolean;
  hidden?: boolean;
  orderIndex?: number;
  recentAt?: number;
}


export interface PinnedProjectInfo {
  id: number;
  name?: string;
  pinned?: boolean;
  extraDataJson?: string;
  createdAt?: number;
  updatedAt?: number;
}


export const PinnedItemType = {
  Session: 1,
  Agent: 2,
  Project: 3,
} as const;
export type PinnedItemType = (typeof PinnedItemType)[keyof typeof PinnedItemType];


export interface SetProjectPinnedReq {
  project: ProjectRef;
  pinned: boolean;
}


export interface ProjectRef {
  key?: string;
  projectId?: number;
  workspaceDir?: string;
}


export interface PinSessionResp {
  success?: boolean;
  item?: PinnedItem;
  items?: PinnedItem[];
}


export interface PinSessionReq {
  sessionId: string;
  pinned: boolean;
  insertIndex?: number;
}


export interface PinAgentResp {
  success?: boolean;
  item?: PinnedItem;
  items?: PinnedItem[];
}


export interface PinAgentReq {
  name: string;
  pinned: boolean;
  insertIndex?: number;
}


export interface ListProjectsResp {
  projects?: ProjectSessionGroup[];
  hasMore?: boolean;
  nextCursor?: string;
}


export interface ProjectSessionGroup {
  project?: ProjectDetail;
  sessions?: SessionTreeNodeView[];
  hasMoreSessions?: boolean;
  nextSessionCursor?: string;
}


export interface ListProjectsReq {
  agentName?: string;
  limit?: number;
  cursor?: string;
  sessionLimit?: number;
  excludePurposePrefix?: string;
  includePurposePrefix?: string;
  includeHidden?: boolean;
  includeArchived?: boolean;
}


export interface GetPinnedItemsOrderResp {
  items?: PinnedItem[];
}


export const PluginPostInstallSettingsPage = {
  BROWSER: 1,
} as const;
export type PluginPostInstallSettingsPage =
  (typeof PluginPostInstallSettingsPage)[keyof typeof PluginPostInstallSettingsPage];


export const PluginPostInstallBrowser = {
  CHROME: 1,
  EDGE: 2,
} as const;
export type PluginPostInstallBrowser =
  (typeof PluginPostInstallBrowser)[keyof typeof PluginPostInstallBrowser];


export const PluginPostInstallActionType = {
  OPEN_URL: 1,
  OPEN_SETTINGS: 2,
} as const;
export type PluginPostInstallActionType =
  (typeof PluginPostInstallActionType)[keyof typeof PluginPostInstallActionType];


export interface ListEnabledPluginsResult {
  plugins: EnabledPluginSummary[];
}


export interface SearchMemoryTopicsResp {
  topics?: MemoryTopicEntry[];
}


export interface MemoryTopicEntry {
  name: string;
  description: string;
  sizeBytes: number;
  updatedAt: string;
}


export interface SearchMemoryTopicsReq {
  agentId: number;
  keyword: string;
  limit?: number;
  agentName?: string;
}


export interface SearchMemoryResp {
  results?: SearchResult[];
}


export interface SearchResult {
  lineNumber: number;
  line: string;
  context?: string[];
}


export interface SearchMemoryReq {
  agentId: number;
  query: string;
  sessionId?: string;
  agentName?: string;
}


export interface ListMemoryTopicsResp {
  topics?: MemoryTopicEntry[];
  maxTopics?: number;
}


export interface ListMemoryTopicsReq {
  agentId: number;
  agentName?: string;
}


export interface ListMemoryDailyResp {
  files?: MemoryDailyEntry[];
  total?: number;
}


export interface MemoryDailyEntry {
  date: string;
  sizeBytes: number;
  brief?: string;
  archived: boolean;
}


export interface ListMemoryDailyReq {
  agentId: number;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
  agentName?: string;
}


export interface ListMemoryArchiveResp {
  entries?: MemoryArchiveEntry[];
  total?: number;
}


export interface MemoryArchiveEntry {
  snapshotDate: string;
  fileName: string;
  sizeBytes: number;
}


export interface ListMemoryArchiveReq {
  agentId: number;
  limit?: number;
  offset?: number;
  agentName?: string;
}


export interface GetUnremindedMemoryResp {
  entries?: MemoryUnremindedEntry[];
}


export interface MemoryUnremindedEntry {
  sessionId: string;
  agentId: number;
  wroteMemory: boolean;
  reminded: boolean;
  checkedAt: string;
  lastReflectedAt?: string;
  agentName?: string;
}


export interface GetUnremindedMemoryReq {
  date: string;
  agentId?: number;
  agentName?: string;
}


export interface GetMemoryTopicResp {
  name?: string;
  description?: string;
  body?: string;
  sizeBytes?: number;
}


export interface GetMemoryTopicReq {
  agentId: number;
  topicName: string;
  agentName?: string;
}


export interface GetMemoryResp {
  content?: string;
  sizeBytes?: number;
  brief?: string;
  updatedAt?: string;
}


export interface GetMemoryReq {
  agentId: number;
  sessionId?: string;
  agentName?: string;
}


export interface GetMemoryDailyResp {
  content?: string;
  sizeBytes?: number;
  brief?: string;
}


export interface GetMemoryDailyReq {
  agentId: number;
  date: string;
  agentName?: string;
}


export interface GetMemoryArchiveResp {
  content?: string;
  sizeBytes?: number;
}


export interface GetMemoryArchiveReq {
  agentId: number;
  snapshotDate: string;
  fileName: string;
  agentName?: string;
}


export interface WriteMemoryTopicResp {
}


export interface WriteMemoryTopicReq {
  agentId: number;
  topicName: string;
  description: string;
  content: string;
  agentName?: string;
}


export interface WriteMemorySummaryResp {
}


export interface WriteMemorySummaryReq {
  agentId: number;
  content: string;
  agentName?: string;
}


export interface WriteMemoryResp {
  newSizeBytes?: number;
}


export interface WriteMemoryReq {
  agentId: number;
  content: string;
  sessionId?: string;
  agentName?: string;
}


export interface WriteMemoryDailyResp {
}


export interface WriteMemoryDailyReq {
  agentId: number;
  date: string;
  content: string;
  agentName?: string;
}


export interface TriggerMemoryCleanupResp {
  spawned?: boolean;
  reason?: string;
  sessionId?: string;
}


export interface TriggerMemoryCleanupReq {
  agentId: number;
  force?: boolean;
  agentName?: string;
}


export interface SnapshotForMemoryCleanupResp {
  snapshotDate?: string;
  fileCount?: number;
}


export interface SnapshotForMemoryCleanupReq {
  agentId: number;
  date?: string;
  agentName?: string;
}


export interface MarkMemorySessionResp {
}


export interface MarkMemorySessionReq {
  date: string;
  sessionId: string;
  agentId: number;
  wroteMemory: boolean;
  agentName?: string;
}


export interface MarkMemoryRemindedResp {
}


export interface MarkMemoryRemindedReq {
  date: string;
  sessionId: string;
}


export interface MarkMemoryReflectedResp {
}


export interface MarkMemoryReflectedReq {
  date: string;
  sessionId: string;
  agentId: number;
  reflectedAt: string;
  agentName?: string;
}


export interface GetMemoryReflectionTsResp {
  lastReflectedAt?: string;
}


export interface GetMemoryReflectionTsReq {
  sessionId: string;
}


export interface EditMemoryTopicResp {
  replacements?: number;
  newSizeBytes?: number;
}


export interface EditMemoryTopicReq {
  agentId: number;
  topicName: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  agentName?: string;
}


export interface EditMemoryResp {
  replacements?: number;
  newSizeBytes?: number;
}


export interface EditMemoryReq {
  agentId: number;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  agentName?: string;
}


export interface DeleteMemoryTopicResp {
  deleted?: boolean;
}


export interface DeleteMemoryTopicReq {
  agentId: number;
  topicName: string;
  agentName?: string;
}


export interface DeleteMemoryDailyResp {
  deleted?: boolean;
}


export interface DeleteMemoryDailyReq {
  agentId: number;
  date: string;
  agentName?: string;
}


export interface ArchiveOldMemoryDailyResp {
  archivedCount?: number;
}


export interface ArchiveOldMemoryDailyReq {
  agentId: number;
  ttlDays: number;
  agentName?: string;
}


export interface AppendMemoryTopicResp {
  newSizeBytes?: number;
}


export interface AppendMemoryTopicReq {
  agentId: number;
  topicName: string;
  content: string;
  agentName?: string;
}


export interface AppendMemoryResp {
  newSizeBytes?: number;
}


export interface AppendMemoryReq {
  agentId: number;
  content: string;
  sessionId?: string;
  agentName?: string;
}


export interface AppendMemoryDailyResp {
}


export interface AppendMemoryDailyReq {
  agentId: number;
  date: string;
  content: string;
  agentName?: string;
}


export interface BunnyAcpCommand {
  name: string;
  command: string;
  args: string[];
}


export interface ManageBunnyExternalAssistantResp {
  assistant?: BunnyExternalAssistant;
  qrPngBase64?: string;
  sessionId?: string;
  loginExecutable?: string;
  acpCandidates?: BunnyAcpCommand[];
  credentialCleanupFailed?: boolean;
  loginArgs?: string[];
  loginAsNode?: boolean;
}


export interface BunnyExternalAssistant {
  pluginId: string;
  harnessId: string;
  name: string;
  status: string;
  official: boolean;
  enabled: boolean;
  reason?: string;
  targets?: BunnyExternalTarget[];
  capabilities?: string[];
  detected?: boolean;
  customAcp?: boolean;
}


export interface BunnyExternalTarget {
  ref: string;
  name: string;
  configured: boolean;
}


export interface ManageBunnyExternalAssistantReq {
  pluginId: string;
  action: string;
  targetRef?: string;
  secret?: string;
  connectionId?: string;
  sessionId?: string;
  acpCommand?: BunnyAcpCommand;
}


export interface PinnedItemRef {
  itemType: PinnedItemType;
  id: string;
  type?: string;
}


export interface UpdateProjectReq {
  project: ProjectRef;
  displayName?: string;
  archived?: boolean;
  extraDataJson?: string;
  workspaceRoots?: string[];
}


export interface SetProjectHiddenReq {
  project: ProjectRef;
  hidden: boolean;
}


export interface PutProjectsOrderReq {
  projects?: ProjectRef[];
}


export interface PutPinnedItemsOrderResp {
  items?: PinnedItem[];
}


export interface PutPinnedItemsOrderReq {
  items?: PinnedItemRef[];
}


export interface ProjectMutationResp {
  success?: boolean;
  project?: ProjectDetail;
}


export interface CreateProjectReq {
  displayName: string;
  extraDataJson?: string;
  workspaceDir?: string;
  workspaceRoots?: string[];
}


export interface ExecuteAssignmentReq {
  sessionId: string;
  coordinator: AssignmentCoordinator;
  projectDir: string;
  runLocation?: string;
  title: string;
  content: string;
  reminder: AssignmentReminderSnapshot;
  agentName?: string;
  model?: ModelSelectionInput;
  permissionMode?: string;
  attachmentPaths?: string[];
  skills?: string[];
  reuseWorkspaceDir?: string;
}


export interface AssignmentReminderSnapshot {
  title: string;
  doneWhen: string[];
  userWords?: string;
  worklineName?: string;
  reviewOfTitle?: string;
  overallGoal?: string;
  conventions?: string;
  contextExcerpt?: string;
  globalConstraints?: string[];
}


export interface AssignmentCoordinator {
  coordinatorId: string;
  deviceName: string;
  sessionId: string;
  agentName: string;
  agentDisplayName: string;
}


export interface AssignmentExecutorEvent {
  seq: number;
  sessionId: string;
  turnId?: string;
  kind: string;
  atMs: number;
  payloadJson: string;
}


export interface AssignmentExecutionView {
  sessionId: string;
  sessionStatus: string;
  archived: boolean;
  title: string;
  workspaceDir: string;
  state: string;
  pendingPermissionCount: number;
  pendingQuestionCount: number;
  waitingDetail?: string;
  turnStartedAt?: number;
  turnEndedAt?: number;
  error?: string;
  runningBackgroundTask: boolean;
  closed: boolean;
  gitBranch?: string;
  gitAheadCount?: number;
  gitDirtyCount?: number;
}


export interface BackgroundTaskWaitView {
  turnId: string;
  turnSequence: number;
  revision: number;
  waiting: boolean;
}


export interface PreviewSkillResp {
  candidates?: PreviewCandidate[];
  repoInfo?: PreviewRepoInfo;
}


export interface PreviewRepoInfo {
  repoUrl?: string;
  sourceUrl?: string;
  branch?: string;
  sha?: string;
  hintSubPath?: string;
}


export interface PreviewCandidate {
  subPath: string;
  name?: string;
  description?: string;
  files?: string[];
  sizeBytes?: number;
}


export interface PreviewSkillReq {
  url: string;
  ref?: string;
}


export interface ListSkillsResp {
  skills?: SkillInfo[];
  hasMore?: boolean;
  nextCursor?: string;
}


export interface ListSkillsReq {
  agentName?: string;
  scope?: SkillScope;
  page?: ListPageParam;
  keyword?: string;
  sourceType?: SkillSourceType;
  excludeBuiltin?: boolean;
  includePluginSkills?: boolean;
}


export interface ListPageParam {
  cursor?: string;
  limit?: number;
}


export interface ListSkillHubResp {
  skillList?: SkillHubItem[];
  hasMore?: boolean;
  nextCursor?: string;
}


export interface ListSkillHubReq {
  page?: ListPageParam;
  sourceType?: SkillSourceType;
  keyword?: string;
  sortType?: SkillSortType;
  category?: MarketplaceCategory;
}


export interface ListSkillFilesResp {
  files?: SkillFileInfo[];
}


export interface ListSkillFilesReq {
  skillName: string;
  agentName?: string;
  locationUri?: string;
}


export interface InstallSkillResp {
  ok?: boolean;
  skill?: SkillInfo;
}


export interface InstallSkillReq {
  url: string;
  agentName?: string;
  isFromGit?: boolean;
  displayName?: string;
  creatorInfo?: CreatorInfo;
  publisherSourceType?: SkillSourceType;
  objectKey?: string;
}


export interface GetSkillResp {
  skill?: SkillInfo;
  content?: string;
}


export interface GetSkillReq {
  skillName: string;
  agentName?: string;
  locationUri?: string;
  includeBody?: boolean;
}


export interface GetSkillFileResp {
  content?: string;
}


export interface GetSkillFileReq {
  skillName: string;
  path: string;
  agentName?: string;
  locationUri?: string;
}


export interface DeleteSkillResp {
  ok?: boolean;
  name?: string;
}


export interface DeleteSkillReq {
  skillName: string;
  agentName?: string;
  locationUri?: string;
}


export interface CreateSkillResp {
  ok?: boolean;
  skill?: SkillInfo;
}


export interface CreateSkillReq {
  name: string;
  description: string;
  content: string;
  agentName?: string;
}


export interface PatchGoalResp {
  goal?: GoalState;
}


export interface GetGoalResp {
  goal?: GoalState;
}


export interface GetGoalReq {
  sessionId: string;
}


export interface DismissGoalResp {
  goal?: GoalState;
}


export interface DismissGoalReq {
  sessionId: string;
  goalId: string;
}


export interface DeleteGoalResp {
  success?: boolean;
}


export interface DeleteGoalReq {
  sessionId: string;
}


export interface CreateGoalResp {
  goal?: GoalState;
}


export interface DeleteBackgroundTaskResp {
  task: DesktopBackgroundTaskDetail;
  operationError?: DesktopBackgroundTaskError;
}


export interface DesktopBackgroundTaskError {
  code?: string;
  message: string;
}


export interface DesktopBackgroundTaskDetail {
  taskId: string;
  ownerSessionId: string;
  displayName: string;
  status: DesktopBackgroundTaskStatus;
  isDeleted: boolean;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  stopError?: DesktopBackgroundTaskError;
  command?: string;
  workingDirectory?: string;
  exitCode?: number;
  outputPersistence?: string;
  lastError?: DesktopBackgroundTaskError;
  outputFilePath?: string;
}


export const DesktopBackgroundTaskStatus = {
  Queued: 0,
  Running: 1,
  Stopping: 2,
  Succeeded: 3,
  Failed: 4,
  Canceled: 5,
  Lost: 6,
} as const;
export type DesktopBackgroundTaskStatus =
  (typeof DesktopBackgroundTaskStatus)[keyof typeof DesktopBackgroundTaskStatus];


export interface DeleteBackgroundTaskReq {
  sessionId: string;
  taskId: string;
}


export interface StopBackgroundTaskResp {
  task: DesktopBackgroundTaskDetail;
  operationError?: DesktopBackgroundTaskError;
}


export interface StopBackgroundTaskReq {
  sessionId: string;
  taskId: string;
}


export interface ReadBackgroundTaskOutputResp {
  content: string;
  nextOffset: number;
  truncated: boolean;
  status: DesktopBackgroundTaskStatus;
  timedOut?: boolean;
}


export interface ReadBackgroundTaskOutputReq {
  sessionId: string;
  taskId: string;
  offset: number;
  waitMs?: number;
}


export interface GetBackgroundTaskResp {
  task: DesktopBackgroundTaskDetail;
}


export interface GetBackgroundTaskReq {
  sessionId: string;
  taskId: string;
}


export interface ListBackgroundTasksResp {
  items: DesktopBackgroundTaskSummary[];
}


export interface DesktopBackgroundTaskSummary {
  taskId: string;
  ownerSessionId: string;
  displayName: string;
  status: DesktopBackgroundTaskStatus;
  isDeleted: boolean;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  stopError?: DesktopBackgroundTaskError;
}


export interface ListBackgroundTasksReq {
  sessionId: string;
}


export interface CloudAttachmentRef {
  uploadId?: string;
  driveNodeId?: string;
  url?: string;
  dataUrl?: string;
  objectKey?: string;
}


export interface ResetMemoryV2ScopeResp {
  resetEpoch?: number;
  filesDeleted?: boolean;
  error?: MemoryV2Error;
}


export interface MemoryV2Error {
  code: string;
}


export interface ResetMemoryV2ScopeReq {
  sessionId: string;
  confirmed: boolean;
}


export interface PrepareLegacyMemoryMigrationResp {
  previewId?: string;
  sourceFileCount?: number;
  documents?: LegacyMemoryMigrationDoc[];
  error?: MemoryV2Error;
}


export interface LegacyMemoryMigrationDoc {
  sourceFile: string;
  markdown: string;
}


export interface PrepareLegacyMemoryMigrationReq {
  agentName: string;
}


export interface ListMemoryV2SessionsResp {
  sessions?: MemoryV2SessionSummary[];
  nextCursor?: string;
  error?: MemoryV2Error;
}


export interface MemoryV2SessionSummary {
  sourceSessionId: string;
  title: string;
  byteSize: number;
  hasForgetRules: boolean;
  capturedAtMs: number;
  lastUsedAtMs?: number;
}


export interface ListMemoryV2SessionsReq {
  sessionId: string;
  cursor?: string;
  limit?: number;
}


export interface GetMemoryV2StatusResp {
  scopeLabel?: string;
  generateEnabled?: boolean;
  recallEnabled?: boolean;
  rebuildPending?: boolean;
  resetEpoch?: number;
  error?: MemoryV2Error;
}


export interface GetMemoryV2StatusReq {
  sessionId: string;
}


export interface GetMemoryV2SessionDocResp {
  markdown?: string;
  rulesMarkdown?: string;
  error?: MemoryV2Error;
}


export interface GetMemoryV2SessionDocReq {
  sessionId: string;
  sourceSessionId: string;
}


export interface GetMemoryV2OnboardingResp {
  record?: MemoryV2OnboardingRecord;
  error?: MemoryV2Error;
  needsOnboarding?: boolean;
}


export interface MemoryV2OnboardingRecord {
  completedAtMs: number;
  legacyChoice: string;
  backfillChoice: string;
}


export interface GetMemoryV2OnboardingReq {
}


export interface ForgetMemoryV2ContentResp {
  acceptedForRebuild?: boolean;
  error?: MemoryV2Error;
}


export interface ForgetMemoryV2ContentReq {
  sessionId: string;
  targetText: string;
  sourceSessionId?: string;
  forgetWholeSession?: boolean;
}


export interface DiscardLegacyMemoryMigrationResp {
  discarded?: boolean;
  error?: MemoryV2Error;
}


export interface DiscardLegacyMemoryMigrationReq {
  agentName: string;
  previewId: string;
}


export interface CompleteMemoryV2OnboardingResp {
  record?: MemoryV2OnboardingRecord;
  error?: MemoryV2Error;
}


export interface CompleteMemoryV2OnboardingReq {
  legacyChoice: string;
  backfillChoice: string;
}


export interface AcceptLegacyMemoryMigrationResp {
  documentCount?: number;
  error?: MemoryV2Error;
}


export interface AcceptLegacyMemoryMigrationReq {
  agentName: string;
  previewId: string;
}


export interface SendRemoteMessageResp {
  mode?: string;
  turnId?: string;
  queueItemId?: string;
}


export interface SendRemoteMessageReq {
  id: string;
  content: string;
  sender: RemoteMessageSender;
  delivery?: string;
  idempotencyKey?: string;
}


export interface RemoteMessageSender {
  sessionId: string;
  deviceName?: string;
  agentName?: string;
  title?: string;
}


export interface SetGenUiWidgetStateResp {
  updatedAt: number;
}


export interface SetGenUiWidgetStateReq {
  id: string;
  widgetId: string;
  modelContentJson?: string;
  privateContentJson?: string;
}


export interface ListGenUiWidgetStatesResp {
  states?: GenUiWidgetStateItem[];
}


export interface GenUiWidgetStateItem {
  widgetId: string;
  modelContentJson?: string;
  privateContentJson?: string;
  updatedAt: number;
}


export interface ListGenUiWidgetStatesReq {
  id: string;
}


export interface GenUiPublishInput {
  widgetId: string;
  title: string;
  contentSha256?: string;
}


export interface GenUiStateSnapshot {
  widgetId: string;
  title: string;
  stateJson: string;
}


export interface GoalEffectiveLimits {
  tokenLimit?: number;
  requestLimit?: number;
  activeSecondsLimit?: number;
}


export interface GoalTokenUsage {
  inputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
}


export interface DriveWebsiteInfo {
  displayName?: string;
  deploymentStatus?: number;
  isLegacyDeployment?: boolean;
  projectSourceRetained?: boolean;
  displayUrl?: string;
}


export const CloudCronScheduleKind = {
  Recurring: 0,
  Once: 1,
} as const;
export type CloudCronScheduleKind =
  (typeof CloudCronScheduleKind)[keyof typeof CloudCronScheduleKind];


export interface TurnDiffRewindFileOutcome {
  turnId: string;
  filePath: string;
  action: string;
  status: string;
  reason?: string;
}


export interface GithubPluginMiniAppPreview {
  declaredPermissions: string[];
  mcodeVersionRequirement?: string;
  readme?: GithubPluginReadmePreview;
}


export interface GoalWaitedTask {
  taskId?: string;
  name?: string;
  startedAt?: number;
}


export interface QuestionnairePluginPreparation {
  pluginName: string;
  reason: string;
  requiredApps?: string[];
  outcome?: string;
  origin?: string;
}


export interface QuestionnaireContextImage {
  contextId: string;
  annotationId: string;
  attachment: AttachmentInput;
}


export interface QuestionnaireStateView {
  requestId: string;
  status: QuestionnaireStatus;
  responseMode?: string;
  answeredAt?: number;
  injectedAt?: number;
  syncWaiting?: boolean;
}


export interface PluginShowcase {
  id: string;
  text: string;
  query: string;
  media?: PluginShowcaseMedia;
  referenceImages?: PluginShowcaseReferenceImage[];
  referenceFiles?: PluginShowcaseReferenceFile[];
}


export interface GithubPluginReadmePreview {
  markdown: string;
  relativePath: string;
}


export interface PluginShowcaseMedia {
  type: PluginShowcaseMediaType;
  url: string;
  posterUrl?: string;
  alt?: string;
  pageUrls?: string[];
  fileUrl?: string;
  fileName?: string;
}


export interface PluginShowcaseReferenceImage {
  url: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}


export interface PluginShowcaseReferenceFile {
  url: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}


export interface ListPendingPermissionsResp {
  requests?: PendingPermissionItem[];
}
export type ListPendingPermissionsResult = ListPendingPermissionsResp;


export const PluginShowcaseMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  PPT: 3,
  WORD: 4,
  EXCEL: 5,
  PDF: 6,
} as const;
export type PluginShowcaseMediaType =
  (typeof PluginShowcaseMediaType)[keyof typeof PluginShowcaseMediaType];

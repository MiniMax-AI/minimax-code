import type {
  CronDeliveryRequest as CronTurnDeliveryRequest,
  CronDeliveryResult as CronTurnDeliveryResult,
} from '@mavis/protocol/local';

export const CRON_SCHEDULER_HANDLER_KEY = 'cron.run';

export type CronSchedule =
  | {
      readonly kind: 'recurring';
      readonly expression: string;
      readonly timezone?: string;
      readonly maxRuns?: number;
    }
  | {
      readonly kind: 'once';
      readonly runAtMs: number;
    };

export type CronSessionTarget =
  | { readonly mode: 'new' }
  | { readonly mode: 'sessionId'; readonly sessionId?: string };

export type CronSessionTargetInput =
  | { readonly mode: 'new' }
  | { readonly mode: 'sessionId'; readonly sessionId?: string };

/** 面向公开契约的 Cron 定义。运行状态由 Scheduler 能力解析。 */
export interface CronDefinitionView {
  readonly cronId: string;
  readonly name: string;
  readonly agentName: string;
  readonly schedule: CronSchedule;
  readonly enabled: boolean;
  readonly prompt: string;
  readonly sessionTarget: CronSessionTarget;
  readonly project?: string | null;
  readonly model?: string | null;
  readonly nextRunAtMs?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly consumedAtMs?: number;
  readonly deletedAtMs?: number;
}

export type CronRunViewStatus = 'pending' | 'delivered' | 'failed';
export type CronRunViewTriggerSource = 'manual' | 'scheduled';

/** 面向公开契约的 Cron 运行。运行失败且会话尚未创建时，`sessionId` 可以缺省。 */
export interface CronRunView {
  readonly runId: string;
  readonly cronId: string;
  readonly triggerSource: CronRunViewTriggerSource;
  readonly sessionId?: string;
  readonly status: CronRunViewStatus;
  readonly createdAtMs: number;
  readonly deliveredAtMs?: number;
  readonly failedAtMs?: number;
  readonly errorCode?: string;
  readonly error?: string;
}

export interface CronPage<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface ListCronDefinitionsQuery {
  readonly cursor?: string;
  readonly limit?: number;
  readonly includeDeleted?: boolean;
  readonly agentName?: string;
}

export interface CreateCronDefinitionCommand {
  readonly name: string;
  readonly agentName: string;
  readonly schedule: CronSchedule;
  readonly prompt: string;
  readonly enabled?: boolean;
  readonly sessionTarget: CronSessionTargetInput;
  readonly project?: string | null;
  readonly model?: string | null;
}

export interface UpdateCronDefinitionCommand {
  readonly cronId: string;
  readonly name?: string;
  readonly schedule?: CronSchedule;
  readonly prompt?: string;
  readonly enabled?: boolean;
  readonly sessionTarget?: CronSessionTarget;
  readonly model?: string | null;
  readonly project?: string | null;
}

export interface DeleteCronDefinitionCommand {
  readonly cronId: string;
}

export type CronMutationMetricSource = 'ui' | 'agent_tool' | 'http_api' | 'system';
export type CronTriggerMetricSource = CronMutationMetricSource | 'schedule';
export type CronTriggerMetricOutcome = 'executed' | 'enqueued' | 'error' | 'skipped';
export type CronExecutionMetricResult = 'success' | 'skipped' | 'failure';

export interface CronMetricTask {
  readonly agentName: string;
  readonly schedule: CronSchedule;
  readonly sessionTarget: CronSessionTarget;
}

export interface CronMetricsClient {
  counter(name: string, delta?: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
}

export interface CronMetrics {
  engineStarted(): void;
  taskCreated(task: CronMetricTask, source: CronMutationMetricSource): void;
  taskUpdated(task: CronMetricTask, source: CronMutationMetricSource): void;
  taskDeleted(task: CronMetricTask, source: CronMutationMetricSource): void;
  taskTriggered(
    task: CronMetricTask,
    source: CronTriggerMetricSource,
    outcome: CronTriggerMetricOutcome,
  ): void;
  taskExecuted(agentName: string, result: CronExecutionMetricResult, durationMs: number): void;
  taskFailed(agentName: string, errorCode: string): void;
}

export interface CronMutationMetricContext {
  readonly mutationSource: CronMutationMetricSource;
}

type CronModelSelectionResolution =
  | { readonly kind: 'resolved'; readonly modelKey: string }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] }
  | { readonly kind: 'not_found' };

/** Resolves user-authored model text against the current Runtime model catalog. */
export interface CronModelSelectionPort {
  resolve(model: string): CronModelSelectionResolution;
}

export interface CronManualTriggerMetricContext {
  readonly triggerSource: Exclude<CronTriggerMetricSource, 'schedule'>;
  /** 调用方在重试间复用的稳定请求身份，收敛到同一条手动 Run。 */
  readonly requestId?: string;
}

export interface ListCronRunsQuery {
  readonly cronId: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface SetSelfReminderCommand {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly agentName: string;
  readonly prompt: string;
  readonly delaySeconds: number;
  readonly model?: string;
  readonly project?: string;
}

export interface PendingSelfReminderView {
  readonly cronId: string;
  readonly nextFireAtMs: number;
  readonly summary?: string;
}

export interface SelfReminderFailureEvent {
  readonly sessionId: string;
  readonly cronId: string;
  readonly nextFireAtMs?: number;
  readonly errorCode: string;
  readonly reason: string;
}

export interface CronSelfReminderService {
  set(command: SetSelfReminderCommand): Promise<Record<string, unknown>>;
  cancel(sessionId: string, options?: { readonly createdBeforeMs?: number }): Promise<Record<string, unknown>>;
  listPending?(sessionId: string): readonly PendingSelfReminderView[];
}

/**
 * Address of the IM chat a main-conversation schedule was created from. Only routing
 * fields: credentials such as the WeChat context token are never stored.
 */
export interface CronReplyChannel {
  readonly platform: string;
  readonly clientName: string;
  readonly chatId: string;
  readonly chatType: string;
  readonly senderId?: string;
  readonly threadId?: string;
}

/** Where each main-conversation schedule's IM chat address is kept, keyed by cron ID. */
export interface CronScheduleOriginStore {
  record(cronId: string, originChannel: CronReplyChannel): boolean;
  get(cronId: string): CronReplyChannel | undefined;
}

export interface RecordCronScheduleOriginCommand {
  readonly cronId: string;
  /** The Agent that created the schedule; must own the definition. */
  readonly agentName: string;
  readonly originChannel: CronReplyChannel;
}

/** HTTP、Agent 清理和其他调用方共享的 Cron 业务入口。 */
export interface CronService {
  readonly selfReminders?: CronSelfReminderService;
  /**
   * Whether this Agent's schedules wake its main conversation, from the trusted built-in
   * coordinator capability the Cron domain was composed with.
   */
  targetsMainConversation?(agentName: string): boolean;
  /**
   * Remembers the IM chat a main-conversation Agent created this schedule from, so its
   * runs reply there. False (nothing stored) unless the definition exists, belongs to
   * that Agent, and the Agent's schedules wake its main conversation.
   */
  recordScheduleOrigin?(command: RecordCronScheduleOriginCommand): boolean;
  listDefinitions(query: ListCronDefinitionsQuery): CronPage<CronDefinitionView>;
  getDefinition(cronId: string): CronDefinitionView | undefined;
  createDefinition(
    command: CreateCronDefinitionCommand,
    context?: CronMutationMetricContext,
  ): Promise<CronDefinitionView>;
  updateDefinition(
    command: UpdateCronDefinitionCommand,
    context?: CronMutationMetricContext,
  ): Promise<CronDefinitionView>;
  deleteDefinition(
    command: DeleteCronDefinitionCommand,
    context?: CronMutationMetricContext,
  ): void | Promise<void>;
  deleteDefinitionsByAgent(agentName: string): void;
  triggerManualRun(cronId: string, context?: CronManualTriggerMetricContext): Promise<CronRunView>;
  listRuns(query: ListCronRunsQuery): CronPage<CronRunView>;
  /**
   * Cron work that can still wake an existing session without user input: admitted Runs not
   * yet delivered, and active schedules (self reminders and session-targeted Crons) with a
   * future trigger. Read-only; soft-deleted definitions are ignored.
   */
  listSessionWakes(sessionId: string): readonly CronSessionWake[];
  /**
   * Delivers a run a {@link CronDeliveryHandoff} took, once, with the checks and the retry budget
   * of a run delivered directly (schedule deleted or paused, 30 minutes late, 8 retries).
   */
  deliverHandedOffRun?(runId: string): Promise<CronHandedOffDelivery>;
}

export interface CronSessionWake {
  readonly cronId: string;
  readonly kind: 'run' | 'schedule';
  readonly nextRunAtMs?: number;
}

export interface CronSessionCreationRequest {
  readonly agentName: string;
  readonly cronId: string;
  readonly cronName: string;
  readonly runId: string;
  readonly runCreatedAtMs: number;
  readonly sessionTarget: CronSessionTarget;
  /** Definition-scoped overrides apply only when a fresh session is created. */
  readonly project?: string | null;
  readonly model?: string | null;
}

export interface CronSessionCreationResult {
  readonly sessionId: string;
}

export interface CronSessionCreationPort {
  create(request: CronSessionCreationRequest): Promise<CronSessionCreationResult>;
  /** Whether a fixed target conversation is archived; a missing one is left to `create`. */
  isTargetArchived?(sessionId: string): Promise<boolean>;
  /** 仅为空标题的固定会话填入任务名，保留已有名称及并发改名。 */
  rename?(sessionId: string, title: string, signal?: AbortSignal): Promise<void>;
  discard?(sessionId: string): Promise<void>;
  /** Preserve execution conversations while removing their scheduled-task ownership. */
  detach?(cronId: string, targetSessionId?: string, signal?: AbortSignal): Promise<void>;
  /**
   * An enabled definition stopped owning this Session (disabled, retargeted or
   * deleted). Best-effort: lets work that waited on the owner start now.
   */
  ownerReleased?(sessionId: string): Promise<void>;
}

export interface CronDeliveryRequest {
  readonly model?: string | null;
  /** Rechecked by the Turn owner immediately before admission. */
  readonly beforeDelivery?: () => Promise<void>;
  /**
   * The run was handed off (see {@link CronDeliveryHandoff}) and its taker delivers it now: the
   * session ports deliver it directly and never hand it off again.
   */
  readonly handedOff?: true;
  /** The moment a scheduled firing was planned for; absent on a manual run. */
  readonly scheduledForMs?: number;
  readonly cronId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly agentName: string;
  readonly cronName: string;
  readonly text: string;
}

export type CronDeliveryResult =
  | { readonly delivered: true }
  | {
      readonly delivered: false;
      readonly errorCode: string;
      readonly error?: string;
      readonly retryable?: true;
      /**
       * True when the rejection is caused by an active Turn or compaction/context reset on the
       * target Session and will clear when that Turn or compaction settles.
       */
      readonly awaitIdle?: true;
      /**
       * A {@link CronDeliveryHandoff} took the run: it stays pending without a retry until its
       * taker calls `CronService.deliverHandedOffRun`.
       */
      readonly handedOff?: true;
    };

/** `errorCode` of a delivery a {@link CronDeliveryHandoff} took; never a run's failure. */
export const CRON_DELIVERY_HANDED_OFF = 'CRON_DELIVERY_HANDED_OFF';

/**
 * Where the runs into some Sessions go instead of a direct delivery: an owner of those Sessions
 * (a coordinator Agent's inbox) records the run and later delivers it through
 * `CronService.deliverHandedOffRun` when the Session may take it. Unbound, or not accepting a
 * Session, every run is delivered directly as before. A hand-off that throws is delivered
 * directly too.
 */
export interface CronDeliveryHandoff {
  accepts(sessionId: string): boolean;
  handOff(run: CronHandedOffRun): void;
}

interface CronHandedOffRun {
  readonly cronId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly agentName: string;
  /** The moment the firing was planned for; absent on a manual run. */
  readonly scheduledForMs?: number;
  readonly selfReminder: boolean;
}

/**
 * What became of a handed-off run when its taker delivered it:
 * - `delivered`: a Turn took it;
 * - `awaiting_idle`: the Session is running an active Turn or compaction; wait for its idle signal
 *   (with `expiresAtMs` marking when a scheduled run expires if no idle signal arrives first);
 * - `later`: a non-idle transient gate rejected it; deferred as the run's next retry at `retryAtMs`;
 * - `expired`: its planned moment is 30 minutes (or more) past; settled, not delivered;
 * - `exhausted`: its retries ran out; settled as failed;
 * - `withdrawn`: the schedule was deleted or paused, or the run cancelled, while it waited;
 * - `failed`: the delivery was refused for good;
 * - `settled`: the run had already ended.
 */
export type CronHandedOffDelivery =
  | {
      readonly result: 'delivered' | 'expired' | 'exhausted' | 'withdrawn' | 'failed' | 'settled';
    }
  | { readonly result: 'awaiting_idle'; readonly expiresAtMs?: number }
  | { readonly result: 'later'; readonly retryAtMs: number };

export interface CronSessionDeliveryPort {
  deliver(request: CronDeliveryRequest): Promise<CronDeliveryResult>;
}

export interface CronSessionPorts {
  readonly sessionCreation: CronSessionCreationPort;
  readonly delivery: CronSessionDeliveryPort;
}

/**
 * Agents whose schedules always wake their current main conversation instead
 * of a fixed or new session. Built from trusted built-in Agents declaring
 * `x-mavis.coordination.scheduleTarget: main-conversation`.
 */
export type CronMainConversationAgents = (agentName: string | null | undefined) => boolean;

/** Without a declared policy every Agent schedules like an ordinary Agent. */
export const NO_MAIN_CONVERSATION_AGENTS: CronMainConversationAgents = () => false;

/** 生成版 DeliverCron RPC 使用的窄投递能力。 */
export interface CronTurnDeliveryPort {
  deliver(request: CronTurnDeliveryRequest): Promise<CronTurnDeliveryResult>;
}

export interface CronDefinitionRecord {
  readonly cronId: string;
  readonly schedulerId: string;
  readonly agentName: string;
  readonly name: string;
  readonly prompt: string;
  readonly sessionTarget: CronSessionTarget;
  readonly project?: string | null;
  readonly model?: string | null;
  readonly revision: number;
  readonly deletedAtMs?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** executor 从当前 Definition 解析出的执行输入。 */
export interface CronExecutionInput {
  readonly agentName: string;
  readonly cronName: string;
  readonly prompt: string;
  readonly sessionTarget: CronSessionTarget;
  readonly project?: string | null;
  readonly model?: string | null;
}

export interface NewCronDefinitionRecord {
  readonly cronId?: string;
  readonly schedulerId: string;
  readonly agentName: string;
  readonly name: string;
  readonly prompt: string;
  readonly sessionTarget: CronSessionTarget;
  readonly project?: string | null;
  readonly model?: string | null;
  readonly createdAtMs: number;
}

export interface CronDefinitionPatch {
  readonly name?: string;
  readonly prompt?: string;
  readonly sessionTarget?: CronSessionTarget;
  readonly model?: string | null;
  readonly project?: string | null;
}

export interface CronDefinitionRepository {
  insert(input: NewCronDefinitionRecord): CronDefinitionRecord;
  get(cronId: string, includeDeleted?: boolean): CronDefinitionRecord | undefined;
  getBySchedulerId(schedulerId: string, includeDeleted?: boolean): CronDefinitionRecord | undefined;
  listPage(query: CronDefinitionPageQuery): CronDefinitionRecord[];
  update(
    cronId: string,
    expectedRevision: number,
    patch: CronDefinitionPatch,
    nowMs: number,
  ): CronDefinitionRecord;
  /** Bind the first created Session; concurrent callers converge on the stored winner. */
  bindPendingTargetSession(cronId: string, sessionId: string, nowMs: number): CronDefinitionRecord;
  tombstone(cronId: string, expectedRevision: number, nowMs: number): CronDefinitionRecord;
  hardDelete(cronId: string): boolean;
}

export interface CronDefinitionPageQuery {
  readonly agentName?: string;
  readonly sessionId?: string;
  readonly includeDeleted?: boolean;
  readonly before?: { readonly createdAtMs: number; readonly cronId: string };
  readonly take: number;
}

type CronRunStatus = 'pending' | 'delivered' | 'failed';
export type CronRunTriggerSource = 'manual' | 'scheduled';

export interface CronRun {
  readonly runId: string;
  readonly cronId: string;
  readonly schedulerTriggerId?: string;
  readonly requestId?: string;
  readonly triggerSource: CronRunTriggerSource;
  readonly sessionId?: string;
  readonly status: CronRunStatus;
  readonly createdAtMs: number;
  /**
   * The moment a scheduled firing was planned for. Absent on manual Runs and on rows
   * written before the column existed; expiry then falls back to createdAtMs.
   */
  readonly scheduledForMs?: number;
  readonly executionClaimedAtMs?: number;
  /** Frozen before the first delivery; retries reuse both payload and identity. */
  readonly deliveryInput?: CronExecutionInput;
  readonly retryAtMs?: number;
  readonly retryAttempt?: number;
  readonly deliveredAtMs?: number;
  readonly failedAtMs?: number;
  readonly errorCode?: string;
  readonly error?: string;
}

export interface CronRunRepository {
  insertPendingManualForDefinition(
    cronId: string,
    createdAtMs: number,
    requestId?: string,
  ): CronRun;
  insertPendingScheduled(
    cronId: string,
    schedulerTriggerId: string,
    createdAtMs: number,
    scheduledForMs: number,
  ): CronRun;
  get(runId: string): CronRun | undefined;
  getByManualRequestId(requestId: string): CronRun | undefined;
  getBySchedulerTriggerId(schedulerTriggerId: string): CronRun | undefined;
  listPage(query: CronRunPageQuery): CronRun[];
  listPending(): CronRun[];
  hasPendingForCronId(cronId: string): boolean;
  claimExecution(runId: string, claimedAtMs: number): CronRun | undefined;
  /** `replaceSession` lets a main-conversation run follow a re-created main session. */
  attachSession(
    runId: string,
    sessionId: string,
    deliveryInput?: CronExecutionInput,
    options?: { readonly replaceSession?: boolean },
  ): boolean;
  deferDelivery(runId: string, retryAtMs: number): boolean;
  markDelivered(runId: string, deliveredAtMs: number): boolean;
  markFailed(input: MarkCronRunFailedInput): boolean;
  /**
   * Settles the queued (unclaimed) and retry-deferred Runs of a definition as failed.
   * Used when the definition is withdrawn so nothing is delivered later; a first
   * attempt already in flight is left to finish and is fenced by beforeDelivery.
   */
  failPendingForCronId(input: FailPendingCronRunsInput): number;
  deleteByCronId(cronId: string): number;
}

export interface FailPendingCronRunsInput {
  readonly cronId: string;
  readonly failedAtMs: number;
  readonly errorCode: string;
  readonly error?: string;
}

export interface CronRunPageQuery {
  readonly cronId: string;
  readonly before?: { readonly createdAtMs: number; readonly runId: string };
  readonly take: number;
}

export interface MarkCronRunFailedInput {
  readonly runId: string;
  readonly failedAtMs: number;
  readonly errorCode: string;
  readonly error?: string;
}

export interface CreateCronDefinitionInput {
  readonly cronId?: string;
  readonly schedulerId?: string;
  readonly agentName: string;
  readonly name: string;
  readonly prompt: string;
  readonly sessionTarget: CronSessionTarget;
  readonly project?: string | null;
  readonly model?: string | null;
  readonly schedule: CronSchedule;
  readonly active?: boolean;
  readonly nowMs: number;
}

export interface UpdateCronDefinitionInput {
  readonly cronId: string;
  readonly name?: string;
  readonly prompt?: string;
  readonly sessionTarget?: CronSessionTarget;
  readonly schedule?: CronSchedule;
  readonly active?: boolean;
  readonly model?: string | null;
  readonly project?: string | null;
  readonly nowMs: number;
}

export interface DeleteCronDefinitionInput {
  readonly cronId: string;
  readonly nowMs: number;
  readonly deleteRuns?: boolean;
}

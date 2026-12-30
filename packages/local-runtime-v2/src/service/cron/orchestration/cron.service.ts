import { publishBestEffort, type GlobalEventPublisher } from '@mavis/shared/global-events';
import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import { decodeCronModel, encodeCronModel } from '@mavis/shared/cron-model';
import type {
  CreateCronDefinitionCommand,
  CronDefinitionView,
  CronHandedOffDelivery,
  CronManualTriggerMetricContext,
  CronMetricTask,
  CronMetrics,
  CronModelSelectionPort,
  CronMutationMetricContext,
  CronPage,
  CronRunView,
  CronRunViewStatus,
  CronRunViewTriggerSource,
  CronService,
  CronSessionWake,
  CronDefinitionRecord,
  CronDefinitionRepository,
  CronRun,
  CronRunRepository,
  CronScheduleOriginStore,
  CronSessionCreationPort,
  DeleteCronDefinitionCommand,
  RecordCronScheduleOriginCommand,
  ListCronDefinitionsQuery,
  ListCronRunsQuery,
  UpdateCronDefinitionCommand,
} from '../contracts.js';
import type { ScheduledJob, SchedulerClient } from '../../../infra/scheduler/index.js';
import { CronRepositoryError } from '../errors.js';
import type { CronExecutor } from './executor.js';
import type { CronDataLifecycle } from './lifecycle.js';
import { createSelfReminderService } from './self-reminder.js';
import { assertCronContentSafe } from './content-safety.js';
import type { ContentSafetyReviewPort } from '@mavis/shared/local-runtime-safety';
import { toCronSchedule } from './schedule.js';

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const RECONCILIATION_DRAIN_TIMEOUT_MS = 5_000;

async function settleBestEffort(operation: () => Promise<unknown> | undefined): Promise<void> {
  try {
    await operation();
  } catch {
    // A detached reconciliation must never alter the already-committed Cron result.
  }
}

export interface CronServiceDependencies {
  readonly publishGlobalEvent?: GlobalEventPublisher;
  readonly reviewContent?: ContentSafetyReviewPort;
  readonly lifecycle: CronDataLifecycle;
  readonly scheduler: SchedulerClient;
  readonly definitions: CronDefinitionRepository;
  readonly runs: CronRunRepository;
  readonly executor: Pick<CronExecutor, 'prepareManual' | 'isTargetArchived' | 'deliverHandedOff'>;
  readonly sessionCreation: CronSessionCreationPort;
  readonly nowMs: () => number;
  readonly metrics: CronMetrics;
  readonly modelSelection: CronModelSelectionPort;
  /** IM chat addresses of main-conversation schedules; without it none is recorded. */
  readonly scheduleOrigins?: CronScheduleOriginStore;
  readonly onSelfReminderCancelled?: (event: {
    readonly sessionId: string;
    readonly reminderIds: readonly string[];
  }) => void;
}

/**
 * Cron 的公开业务实现。它组合数据生命周期、仓储和通用 Scheduler 能力，
 * 只暴露不含 CAS 细节的稳定契约。
 */
export function createCronService(
  deps: CronServiceDependencies,
): CronService & { close(): Promise<void> } {
  return new SchedulerBackedCronService(deps);
}

class SchedulerBackedCronService implements CronService {
  private readonly detachedReconciliations = new Set<Promise<void>>();
  private readonly closeController = new AbortController();
  private closePromise: Promise<void> | undefined;

  readonly selfReminders: NonNullable<CronService['selfReminders']>;

  constructor(private readonly deps: CronServiceDependencies) {
    this.selfReminders = createSelfReminderService({
      ...deps,
      resolveModel: (model) => resolveDefinitionModel(model, deps.modelSelection),
    });
  }

  listDefinitions(query: ListCronDefinitionsQuery): CronPage<CronDefinitionView> {
    const limit = clampLimit(query.limit);
    const cursor = decodeDefinitionCursor(query.cursor, query);
    const rows = this.queryDefinitionPage(query, cursor, limit + 1);
    const page = paginate(rows, limit, (row) => encodeDefinitionCursor(row, query));
    const items = page.items.map((definition) => this.toDefinitionView(definition));
    return {
      items,
      hasMore: page.hasMore,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    };
  }

  targetsMainConversation(agentName: string): boolean {
    return this.deps.lifecycle.targetsMainConversation(agentName);
  }

  deliverHandedOffRun(runId: string): Promise<CronHandedOffDelivery> {
    return this.deps.executor.deliverHandedOff(runId);
  }

  recordScheduleOrigin(command: RecordCronScheduleOriginCommand): boolean {
    const store = this.deps.scheduleOrigins;
    if (!store) return false;
    const definition = this.deps.definitions.get(command.cronId);
    if (!definition || definition.agentName !== command.agentName) return false;
    if (!this.deps.lifecycle.targetsMainConversation(command.agentName)) return false;
    return store.record(command.cronId, command.originChannel);
  }

  getDefinition(cronId: string): CronDefinitionView | undefined {
    const definition = this.deps.definitions.get(cronId, true);
    if (!definition) return undefined;
    return this.toDefinitionView(definition);
  }

  private notifyDefinitionChange(
    type: 'cron.created' | 'cron.updated' | 'cron.deleted',
    { cronId, agentName }: CronDefinitionRecord,
  ): void {
    if (!this.deps.publishGlobalEvent || isSelfReminderId(cronId)) return;
    publishBestEffort(this.deps.publishGlobalEvent, { type, payload: { cronId, agentName } });
  }

  async createDefinition(
    command: CreateCronDefinitionCommand,
    context: CronMutationMetricContext = { mutationSource: 'http_api' },
  ): Promise<CronDefinitionView> {
    this.assertOpen();
    const nowMs = this.deps.nowMs();
    const model = resolveDefinitionModel(command.model, this.deps.modelSelection);
    await assertCronContentSafe(this.deps.reviewContent, command);
    this.assertOpen();
    const created = this.deps.lifecycle.create({
      agentName: command.agentName,
      name: command.name,
      prompt: command.prompt,
      schedule: command.schedule,
      active: command.enabled ?? true,
      sessionTarget: command.sessionTarget,
      project: command.project,
      model,
      nowMs,
    });
    if (created.sessionTarget.mode === 'sessionId' && created.sessionTarget.sessionId) {
      this.trackDetached((signal) =>
        syncSingleSessionTitle(this.deps.sessionCreation, created, signal),
      );
    }
    this.notifyDefinitionChange('cron.created', created);
    const view = this.toDefinitionView(created);
    this.deps.metrics.taskCreated(view, context.mutationSource);
    return view;
  }

  async updateDefinition(
    command: UpdateCronDefinitionCommand,
    context: CronMutationMetricContext = { mutationSource: 'http_api' },
  ): Promise<CronDefinitionView> {
    this.assertOpen();
    const nowMs = this.deps.nowMs();
    const model = resolveDefinitionModel(command.model, this.deps.modelSelection);
    await assertCronContentSafe(this.deps.reviewContent, command);
    this.assertOpen();
    const ownedBefore = this.ownedSessionId(this.deps.definitions.get(command.cronId));
    const updated = this.deps.lifecycle.update({
      cronId: command.cronId,
      ...(command.name === undefined ? {} : { name: command.name }),
      ...(command.schedule === undefined ? {} : { schedule: command.schedule }),
      ...(command.prompt === undefined ? {} : { prompt: command.prompt }),
      ...(command.sessionTarget === undefined ? {} : { sessionTarget: command.sessionTarget }),
      ...(command.enabled === undefined ? {} : { active: command.enabled }),
      ...(command.model === undefined ? {} : { model }),
      ...(command.project === undefined ? {} : { project: command.project }),
      nowMs,
    });
    if (command.name !== undefined || command.sessionTarget !== undefined) {
      this.trackDetached((signal) =>
        syncSingleSessionTitle(this.deps.sessionCreation, updated, signal),
      );
    }
    this.releaseOwner(ownedBefore, this.ownedSessionId(updated));
    this.notifyDefinitionChange('cron.updated', updated);
    const view = this.toDefinitionView(updated);
    this.deps.metrics.taskUpdated(view, context.mutationSource);
    return view;
  }

  deleteDefinition(
    command: DeleteCronDefinitionCommand,
    context: CronMutationMetricContext = { mutationSource: 'http_api' },
  ): Promise<void> {
    this.assertOpen();
    const definition = this.deps.definitions.get(command.cronId);
    const metricTask = definition ? this.toMetricTask(definition) : undefined;
    const ownedBefore = this.ownedSessionId(definition);
    // Product deletion is retention-safe: tombstone the definition, cancel its
    // Scheduler job, and keep every Cron Run and conversation for history.
    this.deps.lifecycle.delete({
      cronId: command.cronId,
      nowMs: this.deps.nowMs(),
      deleteRuns: false,
    });
    this.releaseOwner(ownedBefore, undefined);
    if (
      definition &&
      isSelfReminderId(definition.cronId) &&
      definition.sessionTarget.mode === 'sessionId' &&
      definition.sessionTarget.sessionId
    ) {
      try {
        this.deps.onSelfReminderCancelled?.({
          sessionId: definition.sessionTarget.sessionId,
          reminderIds: [definition.cronId],
        });
      } catch {
        // Best-effort observer notification.
      }
    }
    if (definition) this.notifyDefinitionChange('cron.deleted', definition);
    if (metricTask) this.deps.metrics.taskDeleted(metricTask, context.mutationSource);
    return this.trackReconciliation(
      (signal) =>
        this.deps.sessionCreation.detach?.(
          command.cronId,
          definition?.sessionTarget.mode === 'sessionId'
            ? definition.sessionTarget.sessionId
            : undefined,
          signal,
        ) ?? Promise.resolve(),
    );
  }

  deleteDefinitionsByAgent(agentName: string): void {
    this.assertOpen();
    const definitions: CronDefinitionRecord[] = [];
    let before: { createdAtMs: number; cronId: string } | undefined;
    do {
      const page = this.deps.definitions.listPage({
        agentName,
        take: MAX_PAGE_LIMIT,
        ...(before ? { before } : {}),
      });
      definitions.push(...page);
      const last = page.at(-1);
      before =
        page.length === MAX_PAGE_LIMIT && last
          ? { createdAtMs: last.createdAtMs, cronId: last.cronId }
          : undefined;
    } while (before);

    for (const definition of definitions) {
      const metricTask = this.toMetricTask(definition);
      const ownedBefore = this.ownedSessionId(definition);
      this.deps.lifecycle.delete({
        cronId: definition.cronId,
        nowMs: this.deps.nowMs(),
        deleteRuns: false,
      });
      this.releaseOwner(ownedBefore, undefined);
      this.trackDetached((signal) =>
        this.deps.sessionCreation.detach?.(
          definition.cronId,
          definition.sessionTarget.mode === 'sessionId'
            ? definition.sessionTarget.sessionId
            : undefined,
          signal,
        ),
      );
      this.notifyDefinitionChange('cron.deleted', definition);
      if (metricTask) this.deps.metrics.taskDeleted(metricTask, 'system');
    }
  }

  async triggerManualRun(
    cronId: string,
    context: CronManualTriggerMetricContext = { triggerSource: 'http_api' },
  ): Promise<CronRunView> {
    this.assertOpen();
    const requestId = context.requestId;
    if (requestId !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)) {
      throw new CronRepositoryError(
        'CRON_INVALID',
        'requestId must be 1-128 ASCII identifier characters',
      );
    }
    const definition = this.deps.definitions.get(cronId);
    if (!definition) {
      throw new CronRepositoryError('CRON_NOT_FOUND', 'Cron definition not found');
    }
    if (await this.deps.executor.isTargetArchived(definition)) {
      throw new CronRepositoryError(
        'CRON_SESSION_TARGET_ARCHIVED',
        'Cron target session is archived',
      );
    }
    const metricTask = this.toMetricTask(definition);
    const prepared = await this.deps.executor.prepareManual({
      cronId,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      ...(metricTask ? { triggerMetric: { source: context.triggerSource, task: metricTask } } : {}),
    });
    return toRunView(prepared);
  }

  listRuns(query: ListCronRunsQuery): CronPage<CronRunView> {
    const limit = clampLimit(query.limit);
    const cursor = decodeRunCursor(query.cursor, query.cronId);
    const rows = this.queryRunPage(query.cronId, cursor, limit + 1);
    const page = paginate(rows, limit, (run) => encodeRunCursor(run, query.cronId));
    return {
      items: page.items.map(toRunView),
      hasMore: page.hasMore,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    };
  }

  listSessionWakes(sessionId: string): readonly CronSessionWake[] {
    const wakes: CronSessionWake[] = [];
    let before: { createdAtMs: number; cronId: string } | undefined;
    do {
      const page = this.deps.definitions.listPage({ sessionId, before, take: 100 });
      for (const definition of page) {
        // Scheduler triggers persist their pending Run synchronously (acceptScheduledTrigger),
        // so a pending Run row is the complete "owed delivery" fact.
        if (this.deps.runs.hasPendingForCronId(definition.cronId)) {
          wakes.push({ cronId: definition.cronId, kind: 'run' });
        }
        const job = this.deps.scheduler.inspect(definition.schedulerId);
        if (job?.state === 'active' && job.nextRunAtMs !== undefined) {
          wakes.push({ cronId: definition.cronId, kind: 'schedule', nextRunAtMs: job.nextRunAtMs });
        }
      }
      const last = page.at(-1);
      before =
        page.length === 100 && last
          ? { createdAtMs: last.createdAtMs, cronId: last.cronId }
          : undefined;
    } while (before);
    return wakes;
  }

  private toDefinitionView(definition: CronDefinitionRecord): CronDefinitionView {
    const job = requireSchedulerJob(this.deps.scheduler.inspect(definition.schedulerId));
    return this.composeView(definition, job);
  }

  private composeView(definition: CronDefinitionRecord, job: ScheduledJob): CronDefinitionView {
    return {
      cronId: definition.cronId,
      name: definition.name,
      agentName: definition.agentName,
      schedule: toCronSchedule(job.schedule),
      enabled: job.state === 'active',
      prompt: definition.prompt,
      sessionTarget: definition.sessionTarget,
      project: definition.project,
      model: definition.model,
      createdAtMs: definition.createdAtMs,
      updatedAtMs: definition.updatedAtMs,
      ...(job.nextRunAtMs === undefined ? {} : { nextRunAtMs: job.nextRunAtMs }),
      ...(definition.deletedAtMs === undefined ? {} : { deletedAtMs: definition.deletedAtMs }),
    };
  }

  /**
   * The Session an enabled definition owns as its automation owner — the same
   * rule as `hasActiveCronSessionOwner`, which gates Goal continuations.
   */
  private ownedSessionId(definition: CronDefinitionRecord | undefined): string | undefined {
    if (!definition || isSelfReminderId(definition.cronId)) return undefined;
    if (definition.sessionTarget.mode !== 'sessionId') return undefined;
    try {
      return this.deps.scheduler.inspect(definition.schedulerId)?.state === 'active'
        ? definition.sessionTarget.sessionId
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** A blocked Goal starts once its owner conflict clears (spec §6), not on the next unrelated wake. */
  private releaseOwner(before: string | undefined, after: string | undefined): void {
    if (!before || before === after) return;
    // Best-effort: the committed Cron mutation stands; a later wake re-checks.
    this.trackDetached(() => this.deps.sessionCreation.ownerReleased?.(before));
  }

  private toMetricTask(definition: CronDefinitionRecord): CronMetricTask | undefined {
    try {
      const job = this.deps.scheduler.inspect(definition.schedulerId);
      if (!job) return undefined;
      return {
        agentName: definition.agentName,
        schedule: toCronSchedule(job.schedule),
        sessionTarget: definition.sessionTarget,
      };
    } catch {
      return undefined;
    }
  }

  private queryDefinitionPage(
    query: ListCronDefinitionsQuery,
    cursor: DefinitionCursor | undefined,
    take: number,
  ): CronDefinitionRecord[] {
    return this.deps.definitions.listPage({
      ...(query.agentName === undefined ? {} : { agentName: query.agentName }),
      includeDeleted: query.includeDeleted === true,
      ...(cursor ? { before: { createdAtMs: cursor.createdAtMs, cronId: cursor.id } } : {}),
      take,
    });
  }

  private queryRunPage(cronId: string, cursor: RunCursor | undefined, take: number): CronRun[] {
    return this.deps.runs.listPage({
      cronId,
      ...(cursor ? { before: { createdAtMs: cursor.createdAtMs, runId: cursor.id } } : {}),
      take,
    });
  }

  private trackDetached(operation: (signal: AbortSignal) => Promise<unknown> | undefined): void {
    if (this.closeController.signal.aborted) return;
    this.trackSettlement(this.startReconciliation(operation));
  }

  private trackReconciliation<T>(operation: (signal: AbortSignal) => Promise<T> | T): Promise<T> {
    const pending = this.startReconciliation(operation);
    this.trackSettlement(pending);
    return pending;
  }

  private async startReconciliation<T>(
    operation: (signal: AbortSignal) => Promise<T> | T,
  ): Promise<T> {
    await Promise.resolve();
    this.closeController.signal.throwIfAborted();
    return operation(this.closeController.signal);
  }

  private trackSettlement(pending: Promise<unknown>): void {
    // Observe failures for shutdown without hiding a required detach failure
    // from its request caller. Only unsettled work stays retained by the owner.
    const observe = async (): Promise<void> => {
      await settleBestEffort(() => pending);
      this.detachedReconciliations.delete(observed);
    };
    const observed = observe();
    this.detachedReconciliations.add(observed);
  }

  private assertOpen(): void {
    if (this.closeController.signal.aborted)
      throw new CronRepositoryError('CRON_INVALID_STATE', 'Cron service is closed');
  }

  close(): Promise<void> {
    this.closeController.abort();
    this.closePromise ??= this.drainReconciliations();
    return this.closePromise;
  }

  private async drainReconciliations(): Promise<void> {
    if (this.detachedReconciliations.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...this.detachedReconciliations]),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('Cron reconciliation drain timed out')),
            RECONCILIATION_DRAIN_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function resolveDefinitionModel(
  model: string | null | undefined,
  selection: CronModelSelectionPort,
): string | null | undefined {
  if (model === undefined || model === null) return model;
  if (!model.trim()) return null;
  let decoded: ReturnType<typeof decodeCronModel>;
  try {
    decoded = decodeCronModel(model);
  } catch {
    throw new CronRepositoryError('CRON_INVALID', 'Invalid scheduled task model configuration');
  }
  const resolution = selection.resolve(decoded.modelKey);
  if (resolution.kind === 'resolved') {
    if (!decoded.selection) return resolution.modelKey;
    const separator = resolution.modelKey.indexOf('/');
    return encodeCronModel({
      ...decoded.selection,
      providerID: resolution.modelKey.slice(0, separator),
      modelID: resolution.modelKey.slice(separator + 1),
    });
  }
  if (resolution.kind === 'ambiguous') {
    throw new CronRepositoryError(
      'CRON_INVALID',
      `Model ${JSON.stringify(model)} matches multiple available models: ${resolution.candidates.join(', ')}. Ask the user to choose one.`,
    );
  }
  throw new CronRepositoryError(
    'CRON_INVALID',
    `Model ${JSON.stringify(model)} does not match an available model. Ask the user to choose one.`,
  );
}

function syncSingleSessionTitle(
  sessionCreation: CronSessionCreationPort,
  definition: CronDefinitionRecord,
  signal: AbortSignal,
): Promise<void> {
  if (isSelfReminderId(definition.cronId) || definition.sessionTarget.mode !== 'sessionId') {
    return Promise.resolve();
  }
  const sessionId = definition.sessionTarget.sessionId;
  if (!sessionId) return Promise.resolve();
  // The task definition is already durable. Session metadata is a separate
  // boundary, so title convergence follows the same best-effort rule as
  // task-owned session cleanup.
  return settleBestEffort(() => sessionCreation.rename?.(sessionId, definition.name, signal));
}

interface DefinitionCursorRow {
  readonly cronId: string;
  readonly createdAtMs: number;
}

interface DefinitionCursor {
  readonly createdAtMs: number;
  readonly id: string;
}

interface RunCursor {
  readonly createdAtMs: number;
  readonly id: string;
}

interface Paginated<T> {
  readonly items: T[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

function paginate<T extends { createdAtMs: number }>(
  rows: T[],
  limit: number,
  toCursor: (row: T) => string,
): Paginated<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items.at(-1);
  return {
    items,
    hasMore,
    ...(hasMore && last ? { nextCursor: toCursor(last) } : {}),
  };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new CronRepositoryError('CRON_INVALID', 'limit must be a positive integer');
  }
  return Math.min(limit, MAX_PAGE_LIMIT);
}

function encodeDefinitionCursor(row: DefinitionCursorRow, query: ListCronDefinitionsQuery): string {
  return encodeCursor({
    version: 1,
    kind: 'definitions',
    scope: {
      agentName: query.agentName ?? null,
      includeDeleted: query.includeDeleted === true,
    },
    createdAtMs: row.createdAtMs,
    id: row.cronId,
  });
}

function decodeDefinitionCursor(
  cursor: string | undefined,
  query: ListCronDefinitionsQuery,
): DefinitionCursor | undefined {
  const decoded = decodeCursor(cursor);
  if (decoded === undefined) return undefined;
  if (
    decoded.kind !== 'definitions' ||
    decoded.scope.agentName !== (query.agentName ?? null) ||
    decoded.scope.includeDeleted !== (query.includeDeleted === true)
  ) {
    throw new CronRepositoryError('CRON_INVALID', 'cursor does not match this definition query');
  }
  return { createdAtMs: decoded.createdAtMs, id: decoded.id };
}

function encodeRunCursor(run: CronRun, cronId: string): string {
  return encodeCursor({
    version: 1,
    kind: 'runs',
    scope: { cronId },
    createdAtMs: run.createdAtMs,
    id: run.runId,
  });
}

function decodeRunCursor(cursor: string | undefined, cronId: string): RunCursor | undefined {
  const decoded = decodeCursor(cursor);
  if (decoded === undefined) return undefined;
  if (decoded.kind !== 'runs' || decoded.scope.cronId !== cronId) {
    throw new CronRepositoryError('CRON_INVALID', 'cursor does not match this run query');
  }
  return { createdAtMs: decoded.createdAtMs, id: decoded.id };
}

type CursorPayload =
  | {
      readonly version: 1;
      readonly kind: 'definitions';
      readonly scope: { readonly agentName: string | null; readonly includeDeleted: boolean };
      readonly createdAtMs: number;
      readonly id: string;
    }
  | {
      readonly version: 1;
      readonly kind: 'runs';
      readonly scope: { readonly cronId: string };
      readonly createdAtMs: number;
      readonly id: string;
    };

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): CursorPayload | undefined {
  if (cursor === undefined || cursor.trim() === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new CronRepositoryError('CRON_INVALID', 'cursor is malformed');
  }
  if (!isCursorPayload(value)) {
    throw new CronRepositoryError('CRON_INVALID', 'cursor is malformed');
  }
  return value;
}

function isCursorPayload(value: unknown): value is CursorPayload {
  if (!isCursorBase(value)) return false;
  const payload = value;
  const scope = payload.scope as Record<string, unknown>;
  if (payload.kind === 'definitions') return isDefinitionCursorScope(scope);
  return payload.kind === 'runs' && isRunCursorScope(scope);
}

function isCursorBase(value: unknown): value is Record<string, unknown> & {
  createdAtMs: number;
  id: string;
  scope: Record<string, unknown>;
} {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Record<string, unknown>;
  const validTimestamp =
    Number.isSafeInteger(payload.createdAtMs) && (payload.createdAtMs as number) >= 0;
  const validId = typeof payload.id === 'string' && payload.id.length > 0;
  const validScope = typeof payload.scope === 'object' && payload.scope !== null;
  return payload.version === 1 && validTimestamp && validId && validScope;
}

function isDefinitionCursorScope(scope: Record<string, unknown>): boolean {
  const validAgentName = scope.agentName === null || typeof scope.agentName === 'string';
  return validAgentName && typeof scope.includeDeleted === 'boolean';
}

function isRunCursorScope(scope: Record<string, unknown>): boolean {
  return typeof scope.cronId === 'string' && scope.cronId.length > 0;
}

const RUN_VIEW_STATUS: Record<CronRun['status'], CronRunViewStatus> = {
  pending: 'pending',
  delivered: 'delivered',
  failed: 'failed',
};

const RUN_VIEW_SOURCE: Record<CronRun['triggerSource'], CronRunViewTriggerSource> = {
  manual: 'manual',
  scheduled: 'scheduled',
};

function toRunView(run: CronRun): CronRunView {
  return {
    runId: run.runId,
    cronId: run.cronId,
    triggerSource: RUN_VIEW_SOURCE[run.triggerSource],
    status: RUN_VIEW_STATUS[run.status],
    createdAtMs: run.createdAtMs,
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    ...(run.deliveredAtMs === undefined ? {} : { deliveredAtMs: run.deliveredAtMs }),
    ...(run.failedAtMs === undefined ? {} : { failedAtMs: run.failedAtMs }),
    ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
    ...(run.error === undefined ? {} : { error: run.error }),
  };
}

function requireSchedulerJob(job: ScheduledJob | undefined): ScheduledJob {
  if (!job) {
    throw new CronRepositoryError('CRON_NOT_FOUND', 'Cron definition has no Scheduler job');
  }
  return job;
}

import { eq, sql } from 'drizzle-orm';
import {
  readBunnyProactiveBriefState,
  updateBunnyProactiveBriefState,
  type BunnyDb,
  type BunnyProactiveBriefState,
} from '../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../infra/db/client.js';
import {
  bunnyProactiveSuggestions,
  bunnySpaceLedger,
  bunnySpaceSessions,
  type BunnyProactiveSuggestionCategory,
  type BunnyProactiveSuggestionStatus,
} from '../../../infra/db/schema/bunny-store.js';
import { messageRows } from '../../../infra/db/schema/messages.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import {
  SESSION_STATUSES,
  type AssignmentTaskDevFixtures,
  type AssignmentTaskDevPatch,
  type AssignmentTaskDevSeed,
} from '../../session-system/index.js';
import {
  deleteDevWorkingStateEntries,
  rewindDevWorkingStateTimestamps,
  seedDevWorkingStateEntries,
  type DevWorkingStateEntrySeed,
} from '../../working-state/index.js';
import type { ProactiveTieredBudgetMetrics } from './brief/brief-payload.js';
import type { ProactiveViewportSessionTelemetry } from './proactive-brief.service.js';

export interface ProactiveDevQuotaOverride {
  readonly status: 'available';
  readonly fiveHour: number;
  readonly weekly: number;
}

interface ProactiveDevImDeliveryRecord {
  readonly sessionId: string;
  readonly channelContext: Readonly<Record<string, unknown>>;
  readonly messageCount: number;
  readonly atMs: number;
}

type ProactiveDevWorkingStateSeed = DevWorkingStateEntrySeed;
type ProactiveDevAssignmentTaskSeed = AssignmentTaskDevSeed;
type ProactiveDevAssignmentTaskPatch = AssignmentTaskDevPatch;

interface ProactiveDevSuggestionSeed {
  readonly id: string;
  readonly fingerprint: string;
  readonly category: BunnyProactiveSuggestionCategory;
  readonly status: BunnyProactiveSuggestionStatus;
  readonly payloadJson: string;
  readonly confidence: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

interface ProactiveDevSessionPatch {
  readonly sessionId: string;
  readonly status?: string;
  readonly title?: string;
  readonly updatedAtMs?: number;
}

export interface ProactiveDevApplyControlsInput {
  readonly rewindMs?: number;
  readonly patchBriefState?: Readonly<Record<string, number | null | undefined>>;
  readonly quotaOverride?: ProactiveDevQuotaOverride | null;
  readonly resetImDeliveries?: boolean;
  readonly deleteWorkingStateIds?: readonly string[];
  readonly upsertWorkingStateEntries?: readonly ProactiveDevWorkingStateSeed[];
  readonly upsertAssignmentTasks?: readonly ProactiveDevAssignmentTaskSeed[];
  readonly patchAssignmentTasks?: readonly ProactiveDevAssignmentTaskPatch[];
  readonly upsertProactiveSuggestions?: readonly ProactiveDevSuggestionSeed[];
  readonly patchSessions?: readonly ProactiveDevSessionPatch[];
}

/** A call the dev controls refuse before writing anything; the route answers with `status`. */
export class ProactiveDevControlsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = 'ProactiveDevControlsError';
  }
}

export interface BunnyProactiveDevControls {
  isEnabled(): boolean;
  getState(sessionId?: string): {
    readonly briefState: BunnyProactiveBriefState;
    readonly viewportTelemetry?: ProactiveViewportSessionTelemetry;
    readonly lastBudgetMetrics?: ProactiveTieredBudgetMetrics;
    readonly quotaOverride: ProactiveDevQuotaOverride | null;
    readonly imDeliveries: readonly ProactiveDevImDeliveryRecord[];
  };
  applyControls(input: ProactiveDevApplyControlsInput): {
    readonly briefState: BunnyProactiveBriefState;
    readonly quotaOverride: ProactiveDevQuotaOverride | null;
    readonly imDeliveriesCount: number;
  };
  sendImTurn(input: {
    readonly sessionId: string;
    readonly content: string;
    readonly chatId?: string;
    readonly senderId?: string;
  }): Promise<{ readonly accepted: boolean; readonly turnId?: string }>;
  runReportBackstop(): Promise<void>;
  recordImDelivery(record: ProactiveDevImDeliveryRecord): void;
}

function rewindPositive(value: number | undefined, deltaMs: number): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return value;
  return Math.max(1, Math.trunc(value - deltaMs));
}

function rewindNullableField(value: number | undefined, deltaMs: number): number | null | undefined {
  return value !== undefined ? (rewindPositive(value, deltaMs) ?? null) : undefined;
}

function rewindBriefStateTimestamps(bunnyDb: BunnyDb, delta: number): void {
  const cur = readBunnyProactiveBriefState(bunnyDb);
  const patch: Record<string, number | null> = {};
  if (cur.lastUserActiveAtMs > 0) patch['lastUserActiveAtMs'] = Math.max(1, cur.lastUserActiveAtMs - delta);
  if (cur.lastBriefAtMs > 0) patch['lastBriefAtMs'] = Math.max(1, cur.lastBriefAtMs - delta);
  const daily = rewindNullableField(cur.lastDailyBriefAtMs, delta);
  if (daily !== undefined) patch['lastDailyBriefAtMs'] = daily;
  const retry = rewindNullableField(cur.dailyBriefRetryNotBeforeMs, delta);
  if (retry !== undefined) patch['dailyBriefRetryNotBeforeMs'] = retry;
  const left = rewindNullableField(cur.leftAtMs, delta);
  if (left !== undefined) patch['leftAtMs'] = left;
  const lastReturn = rewindNullableField(cur.lastViewportReturnAtMs, delta);
  if (lastReturn !== undefined) patch['lastViewportReturnAtMs'] = lastReturn;
  const scan = rewindNullableField(cur.lastIdleScanAtMs, delta);
  if (scan !== undefined) patch['lastIdleScanAtMs'] = scan;
  const shown = rewindNullableField(cur.lastSuggestionShownAtMs, delta);
  if (shown !== undefined) patch['lastSuggestionShownAtMs'] = shown;
  updateBunnyProactiveBriefState(bunnyDb, patch);
}

function applyClockRewind(
  deps: {
    readonly db: AppDb;
    readonly bunnyDb: BunnyDb;
    readonly taskDevFixtures?: AssignmentTaskDevFixtures;
  },
  delta: number,
): void {
  rewindBriefStateTimestamps(deps.bunnyDb, delta);

  deps.bunnyDb
    .update(bunnyProactiveSuggestions)
    .set({
      createdAtMs: sql`MAX(1, ${bunnyProactiveSuggestions.createdAtMs} - ${delta})`,
      updatedAtMs: sql`MAX(1, ${bunnyProactiveSuggestions.updatedAtMs} - ${delta})`,
      shownAtMs: sql`CASE WHEN ${bunnyProactiveSuggestions.shownAtMs} IS NOT NULL THEN MAX(1, ${bunnyProactiveSuggestions.shownAtMs} - ${delta}) ELSE NULL END`,
      cooldownUntilMs: sql`CASE WHEN ${bunnyProactiveSuggestions.cooldownUntilMs} IS NOT NULL THEN MAX(1, ${bunnyProactiveSuggestions.cooldownUntilMs} - ${delta}) ELSE NULL END`,
    })
    .run();

  deps.taskDevFixtures?.rewindTimestamps(delta);

  deps.bunnyDb
    .update(bunnySpaceSessions)
    .set({
      createdAtMs: sql`MAX(1, ${bunnySpaceSessions.createdAtMs} - ${delta})`,
    })
    .run();

  deps.bunnyDb
    .update(bunnySpaceLedger)
    .set({
      createdAtMs: sql`MAX(1, ${bunnySpaceLedger.createdAtMs} - ${delta})`,
    })
    .run();

  rewindDevWorkingStateTimestamps(deps.bunnyDb, delta);

  // Never rewind `sessions.createdAtMs` because canonicalHistory checks it against `manifest.json`.
  deps.db
    .update(messageRows)
    .set({
      createdAtMs: sql`MAX(1, ${messageRows.createdAtMs} - ${delta})`,
    })
    .run();
}

function applySuggestionSeeds(
  bunnyDb: BunnyDb,
  seeds: readonly ProactiveDevSuggestionSeed[] | undefined,
): void {
  if (!seeds) return;
  for (const item of seeds) {
    bunnyDb
      .insert(bunnyProactiveSuggestions)
      .values({
        id: item.id,
        fingerprint: item.fingerprint,
        category: item.category,
        status: item.status,
        payloadJson: item.payloadJson,
        confidence: item.confidence,
        createdAtMs: item.createdAtMs,
        updatedAtMs: item.updatedAtMs,
      })
      .onConflictDoUpdate({
        target: bunnyProactiveSuggestions.id,
        set: {
          fingerprint: item.fingerprint,
          category: item.category,
          status: item.status,
          payloadJson: item.payloadJson,
          confidence: item.confidence,
          updatedAtMs: item.updatedAtMs,
        },
      })
      .run();
  }
}

// A status outside the session enum makes the row unreadable: every later read or Turn of that
// session fails, so it is refused before anything is written.
function assertSessionPatchStatuses(
  patches: readonly ProactiveDevSessionPatch[] | undefined,
): void {
  for (const patch of patches ?? []) {
    if (
      patch.status !== undefined &&
      !(SESSION_STATUSES as readonly unknown[]).includes(patch.status)
    ) {
      throw new ProactiveDevControlsError(
        `patchSessions status must be one of: ${SESSION_STATUSES.join(', ')}`,
        400,
      );
    }
  }
}

function applySessionPatches(
  db: AppDb,
  patches: readonly ProactiveDevSessionPatch[] | undefined,
): void {
  if (!patches) return;
  for (const patch of patches) {
    const setObj: Record<string, unknown> = {};
    if (patch.status !== undefined) setObj['status'] = patch.status;
    if (patch.title !== undefined) setObj['title'] = patch.title;
    if (patch.updatedAtMs !== undefined) setObj['updatedAtMs'] = patch.updatedAtMs;
    if (Object.keys(setObj).length > 0) {
      db.update(sessions).set(setObj).where(eq(sessions.sessionId, patch.sessionId)).run();
    }
  }
}

function applyBriefStatePatch(
  bunnyDb: BunnyDb,
  rawPatch: Readonly<Record<string, number | null | undefined>> | undefined,
): void {
  if (!rawPatch || typeof rawPatch !== 'object') return;
  const patch: Record<string, number | null> = {};
  for (const key of [
    'lastUserActiveAtMs',
    'lastDailyBriefAtMs',
    'dailyBriefRetryNotBeforeMs',
    'lastBriefAtMs',
    'leftAtMs',
    'lastViewportReturnAtMs',
    'lastIdleScanAtMs',
    'lastSuggestionShownAtMs',
  ] as const) {
    const val = rawPatch[key];
    if (val === null) patch[key] = null;
    else if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      patch[key] = Math.trunc(val);
    }
  }
  if (Object.keys(patch).length > 0) {
    updateBunnyProactiveBriefState(bunnyDb, patch);
  }
}

function applyTaskFixtures(
  taskDevFixtures: AssignmentTaskDevFixtures | undefined,
  input: ProactiveDevApplyControlsInput,
): void {
  if (!taskDevFixtures) return;
  for (const item of input.upsertAssignmentTasks ?? []) taskDevFixtures.upsertTask(item);
  for (const patch of input.patchAssignmentTasks ?? []) taskDevFixtures.patchTask(patch);
}

function applyDevMutations(
  deps: {
    readonly db: AppDb;
    readonly bunnyDb: BunnyDb;
    readonly taskDevFixtures?: AssignmentTaskDevFixtures;
  },
  input: ProactiveDevApplyControlsInput,
): void {
  if (typeof input.rewindMs === 'number' && Number.isFinite(input.rewindMs) && input.rewindMs > 0) {
    applyClockRewind(deps, Math.trunc(input.rewindMs));
  }
  if (input.deleteWorkingStateIds?.length) {
    deleteDevWorkingStateEntries(deps.bunnyDb, input.deleteWorkingStateIds);
  }
  if (input.upsertWorkingStateEntries) {
    seedDevWorkingStateEntries(deps.bunnyDb, input.upsertWorkingStateEntries);
  }
  applyTaskFixtures(deps.taskDevFixtures, input);
  applySuggestionSeeds(deps.bunnyDb, input.upsertProactiveSuggestions);
  applySessionPatches(deps.db, input.patchSessions);
  applyBriefStatePatch(deps.bunnyDb, input.patchBriefState);
}

/**
 * Verification controller for deterministic clock rewind, dual-quota simulation, typed fixture
 * seeding, and IM delivery spy. Only a verification host turns it on (`isEnabled`); every call
 * checks that again, so a caller that skips the route gate still cannot write.
 */
export function createBunnyProactiveDevControls(deps: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly isEnabled: () => boolean;
  readonly taskDevFixtures?: AssignmentTaskDevFixtures;
  readonly getMainSessionId: () => string | undefined;
  readonly getViewportTelemetry: (sessionId: string) => ProactiveViewportSessionTelemetry | undefined;
  readonly getBudgetMetrics?: (sessionId: string) => ProactiveTieredBudgetMetrics | undefined;
  readonly armDailyTimer: () => void;
  readonly armIdleTimer?: () => void;
  readonly getQuotaOverride: () => ProactiveDevQuotaOverride | null;
  readonly setQuotaOverride: (override: ProactiveDevQuotaOverride | null) => void;
  readonly submitImTurn: (input: {
    readonly sessionId: string;
    readonly content: string;
    readonly chatId: string;
    readonly senderId: string;
  }) => Promise<{ readonly accepted: boolean; readonly turnId?: string }>;
  readonly runReportBackstop?: () => Promise<void>;
}): BunnyProactiveDevControls {
  const imDeliveries: ProactiveDevImDeliveryRecord[] = [];
  const assertEnabled = (): void => {
    if (!deps.isEnabled()) {
      throw new ProactiveDevControlsError('Bunny proactive dev controls are disabled', 404);
    }
  };

  return {
    isEnabled: deps.isEnabled,
    async runReportBackstop() {
      assertEnabled();
      await deps.runReportBackstop?.();
    },

    getState(sessionId?: string) {
      assertEnabled();
      const targetSessionId = sessionId?.trim() || deps.getMainSessionId();
      return {
        briefState: readBunnyProactiveBriefState(deps.bunnyDb),
        ...(targetSessionId
          ? { viewportTelemetry: deps.getViewportTelemetry(targetSessionId) }
          : {}),
        ...(targetSessionId ? { lastBudgetMetrics: deps.getBudgetMetrics?.(targetSessionId) } : {}),
        quotaOverride: deps.getQuotaOverride(),
        imDeliveries: [...imDeliveries],
      };
    },

    applyControls(input) {
      assertEnabled();
      assertSessionPatchStatuses(input.patchSessions);
      if (input.resetImDeliveries === true) imDeliveries.length = 0;
      if (input.quotaOverride !== undefined) deps.setQuotaOverride(input.quotaOverride);
      applyDevMutations(deps, input);
      deps.armDailyTimer();
      deps.armIdleTimer?.();
      return {
        briefState: readBunnyProactiveBriefState(deps.bunnyDb),
        quotaOverride: deps.getQuotaOverride(),
        imDeliveriesCount: imDeliveries.length,
      };
    },

    async sendImTurn(input) {
      assertEnabled();
      return deps.submitImTurn({
        sessionId: input.sessionId,
        content: input.content,
        chatId: input.chatId?.trim() || 'tg_verify_s03',
        senderId: input.senderId?.trim() || 'u_verify_s03',
      });
    },

    recordImDelivery(record) {
      if (!deps.isEnabled()) return;
      imDeliveries.push(record);
    },
  };
}

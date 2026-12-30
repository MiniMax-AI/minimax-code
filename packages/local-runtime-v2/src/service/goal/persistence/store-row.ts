import {
  THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON,
  THREAD_GOAL_STATUSES,
  THREAD_GOAL_STATUS_REASONS,
  THREAD_GOAL_WAIT_REASONS,
  type LastVerificationV1,
  type LastWorkerProposalV1,
  type ThreadGoalAttachment,
  type ThreadGoalExecutionWait,
  type ThreadGoalKickoffState,
  type ThreadGoalState,
  type ThreadGoalStatus,
  type ThreadGoalStatusReason,
  type ThreadGoalWaitReason,
} from '@mavis/goal';

import type { SQL } from 'drizzle-orm';

import { readGoalRequestAccounting } from '../accounting/request-projection.js';
import type { AppDb } from '../../../infra/db/client.js';
import {
  FULL_USAGE_TOKEN_ACCOUNTING,
  localRuntimeV2Goals,
  type GoalRow,
} from '../../../infra/db/schema/goal.js';
import { logger } from '../../../infra/logging/index.js';
import { THREAD_GOAL_WORKER_PROPOSAL_SUMMARY_MAX_CHARS } from './store-worker-proposal.js';

/** One persisted Goal row as Drizzle reads it. */
export type ThreadGoalDbRow = GoalRow;

/** Read the single Goal row matching `where` and decode it. */
export function readGoalRow(db: AppDb, where: SQL | undefined): ThreadGoalState | undefined {
  return withGoalAccounting(db, rowToThreadGoalState(readRawGoalRow(db, where)));
}

/**
 * Attach the request-accounting projection. Every Goal state the store hands
 * out carries it, so a published event, an API answer and a budget gate all
 * read the same occupancy.
 */
export function withGoalAccounting(db: AppDb, state: ThreadGoalState): ThreadGoalState;
export function withGoalAccounting(
  db: AppDb,
  state: ThreadGoalState | undefined,
): ThreadGoalState | undefined;
export function withGoalAccounting(
  db: AppDb,
  state: ThreadGoalState | undefined,
): ThreadGoalState | undefined {
  return state
    ? { ...state, accounting: readGoalRequestAccounting(db, state.goalId, state.turnsUsed) }
    : undefined;
}

/** Read the raw Goal row matching `where`, for writers that inspect persisted columns. */
export function readRawGoalRow(db: AppDb, where: SQL | undefined): ThreadGoalDbRow | undefined {
  return db.select().from(localRuntimeV2Goals).where(where).get();
}

/** Decode listed rows with their accounting, dropping any row that is not a readable Goal. */
export function rowsToThreadGoalStates(
  db: AppDb,
  rows: readonly ThreadGoalDbRow[],
): ThreadGoalState[] {
  return rows.flatMap((row) => {
    const state = rowToThreadGoalState(row);
    return state ? [withGoalAccounting(db, state)] : [];
  });
}

const STATUS_SET = new Set<string>(THREAD_GOAL_STATUSES);
const STATUS_REASON_SET = new Set<string>(THREAD_GOAL_STATUS_REASONS);
const WAIT_REASON_SET = new Set<string>(THREAD_GOAL_WAIT_REASONS);

export function rowToThreadGoalState(
  row: ThreadGoalDbRow | undefined,
): ThreadGoalState | undefined {
  if (!row || !row.goalId || !row.sessionId || !row.objective || !row.status) return undefined;
  const status = readStatus(row.status, row.goalId);
  const statusReason = readStatusReason(row.statusReason, row.goalId);
  return {
    goalId: row.goalId,
    sessionId: row.sessionId,
    objective: row.objective,
    objectiveResources: readKickoffAttachments(row.objectiveResourcesJson),
    status,
    createdAt: row.createdAtMs ?? 0,
    updatedAt: row.updatedAtMs,
    // Counters are NOT NULL DEFAULT 0; a negative or non-finite value from a
    // damaged row still surfaces as 0 so the banner never shows NaN.
    tokensUsed: numericOrZero(row.tokensUsed),
    ...readTokenUsage(row),
    turnsUsed: numericOrZero(row.turnsUsed),
    timeUsedSeconds: numericOrZero(row.timeUsedSeconds),
    // NULL or any non-positive budget collapses to `null` (= "no cap") so
    // the banner never displays an absurd `0 / 0` denominator.
    tokenBudget: positiveOrNull(row.tokenBudget),
    ...ownLimitFields(positiveOrNull(row.requestLimit), positiveOrNull(row.activeSecondsLimit)),
    replyFingerprint: typeof row.replyFingerprint === 'string' ? row.replyFingerprint : null,
    noProgressStreak: numericOrZero(row.noProgressStreak),
    noToolStreak: numericOrZero(row.noToolStreak),
    lastVerification: readLastVerification(row.lastVerification, row.goalId),
    lastWorkerProposal: readLastWorkerProposal(row.lastWorkerProposal, row.goalId),
    statusReason,
    kickoffAttachments: readKickoffAttachments(row.kickoffAttachmentsJson),
    kickoffState: readKickoffState(row.kickoffState),
    // A wait is only meaningful for an `active` Goal, and only for the exact
    // admission epoch it was decided against. Guarding on both here is what
    // lets every other writer ignore these columns: advancing `updated_at_ms`
    // retires the wait automatically, so a paused -> active transition (or any
    // future epoch writer) can never revive a previous epoch's reason.
    executionWait:
      status === 'active' && row.executionWaitEpoch === row.updatedAtMs
        ? readExecutionWait(row.executionWaitReason, row.executionWaitSinceMs, row.goalId)
        : null,
    // An account-quota recovery schedule only describes a Goal that is still
    // parked on that exact quota. Forcing `null` for every other state is what
    // makes the column safe to leave behind: a Goal that was paused, cleared,
    // replaced, completed or stopped for a different reason reads as "not
    // auto-recoverable" even if an older row still carries a timestamp.
    usageRecoveryAtMs: readUsageRecoveryAtMs(status, statusReason, row.usageRecoveryAtMs),
    ...readDismissedAt(row.dismissedAtMs),
  };
}

function readDismissedAt(value: number | null | undefined): { dismissedAt?: number } {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? { dismissedAt: value }
    : {};
}

function readUsageRecoveryAtMs(
  status: ThreadGoalStatus,
  statusReason: ThreadGoalStatusReason | null,
  value: number | null | undefined,
): number | null {
  if (status !== 'usage_limited') return null;
  if (statusReason !== THREAD_GOAL_AUTO_RECOVERABLE_USAGE_REASON) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

export function isKnownThreadGoalStatus(value: string | null | undefined): boolean {
  return value != null && STATUS_SET.has(value);
}

function readStatus(value: string, goalId: string): ThreadGoalStatus {
  if (STATUS_SET.has(value)) return value as ThreadGoalStatus;
  logger.warn(
    { goalId, persistedStatus: value },
    'Unknown thread Goal status read fail-closed as paused',
  );
  return 'paused';
}

function readStatusReason(
  value: string | null | undefined,
  goalId: string,
): ThreadGoalStatusReason | null {
  if (value == null) return null;
  if (STATUS_REASON_SET.has(value)) return value as ThreadGoalStatusReason;
  logger.warn(
    { goalId, persistedStatusReason: value },
    'Unknown thread Goal status reason ignored',
  );
  return null;
}

/**
 * Read the persisted wait projection. An unrecognized reason is dropped rather
 * than surfaced, matching `readStatusReason`: an older client seeing a reason
 * minted by a newer runtime degrades to today's behaviour instead of rendering
 * a raw enum string.
 */
function readExecutionWait(
  reason: string | null | undefined,
  sinceMs: number | null | undefined,
  goalId: string,
): ThreadGoalExecutionWait | null {
  if (reason == null) return null;
  if (!WAIT_REASON_SET.has(reason)) {
    logger.warn({ goalId, persistedWaitReason: reason }, 'Unknown thread Goal wait reason ignored');
    return null;
  }
  if (typeof sinceMs !== 'number' || !Number.isSafeInteger(sinceMs) || sinceMs < 0) {
    logger.warn({ goalId, persistedWaitSinceMs: sinceMs }, 'Invalid thread Goal wait time ignored');
    return null;
  }
  return { reason: reason as ThreadGoalWaitReason, sinceMs };
}

function readLastVerification(
  value: string | null | undefined,
  goalId: string,
): LastVerificationV1 | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isLastVerificationV1(parsed)) return undefined;
    return {
      v: 1,
      backend: parsed.backend,
      verdict: parsed.verdict,
      reason: parsed.reason,
      missing: [...parsed.missing],
      ...(parsed.missingFingerprint ? { missingFingerprint: parsed.missingFingerprint } : {}),
      notMetStreak: parsed.notMetStreak,
      turnId: parsed.turnId,
      objectiveDigest: parsed.objectiveDigest,
      at: parsed.at,
    };
  } catch (error) {
    logger.warn({ goalId, error }, 'Invalid thread Goal verification JSON ignored');
    return undefined;
  }
}

const VERIFICATION_BACKENDS: ReadonlySet<unknown> = new Set(['evaluator', 'subagent']);
const VERIFICATION_VERDICTS: ReadonlySet<unknown> = new Set([
  'met',
  'not_met',
  'impossible',
  'inconclusive',
]);
const WORKER_PROPOSAL_TYPES: ReadonlySet<unknown> = new Set(['complete', 'blocked']);
const KICKOFF_ATTACHMENT_TYPES: ReadonlySet<unknown> = new Set(['file', 'image', 'folder']);

function isLastVerificationV1(value: unknown): value is LastVerificationV1 {
  const item = readPlainRecord(value);
  return (
    item !== undefined &&
    item.v === 1 &&
    VERIFICATION_BACKENDS.has(item.backend) &&
    VERIFICATION_VERDICTS.has(item.verdict) &&
    typeof item.reason === 'string' &&
    isStringArray(item.missing) &&
    optionalString(item.missingFingerprint) &&
    isNonNegativeInteger(item.notMetStreak) &&
    hasVerificationBinding(item)
  );
}

function hasVerificationBinding(item: Record<string, unknown>): boolean {
  return (
    typeof item.turnId === 'string' &&
    typeof item.objectiveDigest === 'string' &&
    isNonNegativeInteger(item.at)
  );
}

function readLastWorkerProposal(
  value: string | null | undefined,
  goalId: string,
): LastWorkerProposalV1 | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isLastWorkerProposalV1(parsed)) return undefined;
    return {
      v: 1,
      source: 'worker',
      type: parsed.type,
      turnId: parsed.turnId,
      ...(parsed.summary ? { summary: parsed.summary } : {}),
      at: parsed.at,
    };
  } catch (error) {
    logger.warn({ goalId, error }, 'Invalid thread Goal worker proposal JSON ignored');
    return undefined;
  }
}

function isLastWorkerProposalV1(value: unknown): value is LastWorkerProposalV1 {
  const item = readPlainRecord(value);
  return (
    item !== undefined &&
    item.v === 1 &&
    item.source === 'worker' &&
    WORKER_PROPOSAL_TYPES.has(item.type) &&
    typeof item.turnId === 'string' &&
    isBoundedSummary(item.summary) &&
    isNonNegativeInteger(item.at)
  );
}

function isBoundedSummary(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && value.length <= THREAD_GOAL_WORKER_PROPOSAL_SUMMARY_MAX_CHARS)
  );
}

function readKickoffState(value: string | null | undefined): ThreadGoalKickoffState {
  if (value === 'pending' || value === 'enqueued' || value === 'consumed') return value;
  return 'consumed';
}

function readKickoffAttachments(value: string | null | undefined): ThreadGoalAttachment[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((candidate) => {
      if (!isKickoffAttachment(candidate)) return [];
      return [{ ...candidate }];
    });
  } catch {
    return [];
  }
}

function isKickoffAttachment(value: unknown): value is ThreadGoalAttachment {
  const item = readPlainRecord(value);
  return (
    item !== undefined &&
    KICKOFF_ATTACHMENT_TYPES.has(item.type) &&
    typeof item.filePath === 'string' &&
    typeof item.fileName === 'string' &&
    typeof item.mimeType === 'string' &&
    optionalString(item.dataUrl) &&
    optionalString(item.assetId) &&
    optionalString(item.error) &&
    hasValidAssetReferenceFields(item)
  );
}

function hasValidAssetReferenceFields(item: Record<string, unknown>): boolean {
  return (
    optionalString(item.driveNodeId) &&
    optionalString(item.drivePath) &&
    (item.sizeBytes === undefined || isNonNegativeInteger(item.sizeBytes)) &&
    // A folder exists only as an asset library reference.
    (item.type !== 'folder' || (typeof item.driveNodeId === 'string' && item.driveNodeId !== ''))
  );
}

function readPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

export function numericOrZero(value: number | undefined | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * The Goal's own request and time caps (migration 52), present only when set:
 * an absent one means the Goal has none and the global default applies, so a
 * Goal without own caps reads exactly as it did before the migration.
 */
export function ownLimitFields(
  requestLimit: number | null,
  activeSecondsLimit: number | null,
): Pick<ThreadGoalState, 'requestLimit' | 'activeSecondsLimit'> {
  return {
    ...(requestLimit !== null ? { requestLimit } : {}),
    ...(activeSecondsLimit !== null ? { activeSecondsLimit } : {}),
  };
}

/** Coerce an invalid or absent token budget to the canonical uncapped value. */
export function positiveOrNull(value: number | undefined | null): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

/** Generate the short opaque id used by local Thread Goals. */
export function newThreadGoalId(): string {
  return `tg_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`;
}

/**
 * The four token parts of a full-usage Goal. A legacy Goal (version 1, every
 * Goal created before migration 48) has none: its usage was never split.
 */
function readTokenUsage(row: ThreadGoalDbRow): Pick<ThreadGoalState, 'tokenUsage'> {
  if (row.tokenAccountingVersion !== FULL_USAGE_TOKEN_ACCOUNTING) return {};
  return {
    tokenUsage: {
      input: numericOrZero(row.inputTokens),
      cacheWrite: numericOrZero(row.cacheWriteTokens),
      cacheRead: numericOrZero(row.cacheReadTokens),
      output: numericOrZero(row.outputTokens),
      ...(row.cacheWriteUnreported ? { cacheWriteUnreported: true } : {}),
    },
  };
}

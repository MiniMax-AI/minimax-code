import type { TurnAssemblyCtx } from '@mavis/agent-runtime';
import { createDefaultTokenEstimator, type TokenEstimator } from '@mavis/context-manager';
import { isUserAuthoredTurnSource } from '@mavis/harness';
import type { GlobalEvent } from '@mavis/shared/global-events';
import {
  QUESTIONNAIRE_TTL_MS,
  type AskQuestionnaireReplyAnswer,
  type AskQuestionnaireReplyPayload,
} from '@mavis/shared/questionnaire';
import { and, asc, desc, eq, gte, inArray, isNotNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  isChannelQueueSource,
  type LocalQueuedMessageSource,
} from '../../../../infra/conversation/queue-source.js';
import type { BunnyDb, readBunnyProactiveBriefState } from '../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../infra/db/client.js';
import { bunnyInbox, bunnyOutbox } from '../../../../infra/db/schema/bunny-store.js';
import { messageRows } from '../../../../infra/db/schema/messages.js';
import { questionnaireRequests } from '../../../../infra/db/schema/questionnaire.js';
import { sessions } from '../../../../infra/db/schema/sessions.js';
import { turnIngress } from '../../../../infra/db/schema/turn.js';
import { sqliteTableExists } from '../../../../infra/db/sqlite-table-exists.js';
import type { BunnyInboxEvent } from '../../../bunny-inbox/index.js';
import { currentMainSessionId } from '../../../session-system/index.js';
import { BUNNY_AGENT_NAME } from '../../contracts.js';
import type { ProactiveModelWindowLimits } from '../budget.js';
import {
  applyProactiveQuestionnaireSettlement,
  type ProactiveAdoptionCheck,
} from '../suggestion-ledger.js';
import {
  extractBunnyEntityRefs,
  sanitizeProactiveBriefMessageText,
  type ProactiveBriefKind,
  type ProactiveDailyWindowMessage,
  type ProactiveIdleUnreadMessage,
} from './brief-payload.js';

export interface BriefConfluenceRollbackSnapshot {
  readonly dedupeKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly hasDaily: boolean;
  readonly previousLastBriefAtMs: number;
  readonly previousLastDailyBriefAtMs: number | null;
}

export function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

export function finiteNonNegativeMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function isUserMessageSource(source: string | null | undefined): boolean {
  if (!source) return false;
  return (
    isUserAuthoredTurnSource(source) ||
    source === 'miniapp' ||
    source === 'questionnaire' ||
    source === 'im'
  );
}

function extractRawMessageText(dataJson: string): string {
  try {
    const data = JSON.parse(dataJson) as Record<string, unknown>;
    const raw = data['msg_content'] ?? data['msgContent'] ?? data['content'] ?? data['text'] ?? '';
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
      return raw
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : '',
        )
        .join('\n');
    }
    return '';
  } catch {
    return '';
  }
}

function addDiscardedIdsFromObject(
  obj: Readonly<Record<string, unknown>>,
  discarded: Set<string>,
): void {
  const kind = obj['eventType'] ?? obj['type'];
  if (kind !== 'assistant.response_discarded') return;
  if (typeof obj['messageId'] === 'string' && obj['messageId']) {
    discarded.add(obj['messageId']);
  }
  const ids = obj['messageIds'];
  if (!Array.isArray(ids)) return;
  for (const id of ids) {
    if (typeof id === 'string' && id) discarded.add(id);
  }
}

function addInnerMsgContentDiscardedIds(
  parsed: Readonly<Record<string, unknown>>,
  discarded: Set<string>,
): void {
  const rawMsgContent = parsed['msg_content'] ?? parsed['msgContent'];
  if (typeof rawMsgContent !== 'string' || !rawMsgContent.includes('response_discarded')) return;
  const inner = JSON.parse(rawMsgContent) as Record<string, unknown>;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    addDiscardedIdsFromObject(inner, discarded);
  }
}

function collectDiscardedMessageIds(
  rows: readonly (typeof messageRows.$inferSelect)[],
): Set<string> {
  const discarded = new Set<string>();
  for (const row of rows) {
    if (!row.dataJson.includes('discarded') && !row.dataJson.includes('retracted')) {
      continue;
    }
    try {
      const parsed = JSON.parse(row.dataJson) as Record<string, unknown>;
      if (parsed['discarded'] === true || parsed['retracted'] === true) {
        discarded.add(row.messageId);
      }
      addDiscardedIdsFromObject(parsed, discarded);
      addInnerMsgContentDiscardedIds(parsed, discarded);
    } catch {
      // ignore malformed JSON
    }
  }
  return discarded;
}

function isHiddenOrInternalRowData(data: Record<string, unknown>): boolean {
  if (
    data['discarded'] === true ||
    data['retracted'] === true ||
    data['display'] === false ||
    data['hidden'] === true
  ) {
    return true;
  }
  const customType = data['customType'] ?? data['custom_type'] ?? data['kind'];
  return (
    customType === 'bunny_state_delta' ||
    customType === 'llm_call_preempted' ||
    customType === 'wake_reasons'
  );
}

function isVisibleAssistantData(data: Record<string, unknown>): boolean {
  const contentSource = data['msg_content_source'] ?? data['msgContentSource'];
  if (contentSource === 'system_error') return false;
  const stopReason = data['finish_reason'] ?? data['finishReason'] ?? data['stopReason'];
  if (stopReason === 'aborted' || stopReason === 'preempted') return false;
  return contentSource === undefined || contentSource === 'send_to_user';
}

function classifyVisibleMainConversationRow(
  row: typeof messageRows.$inferSelect,
): { readonly role: 'user' | 'assistant'; readonly text: string } | undefined {
  if (row.role !== 'user' && row.role !== 'assistant') return undefined;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(row.dataJson) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (isHiddenOrInternalRowData(data)) return undefined;

  if (row.role === 'user') {
    if (!isUserMessageSource(row.source)) return undefined;
    const cleaned = sanitizeProactiveBriefMessageText(extractRawMessageText(row.dataJson));
    return cleaned ? { role: 'user', text: cleaned } : undefined;
  }

  if (!isVisibleAssistantData(data)) return undefined;
  const cleaned = sanitizeProactiveBriefMessageText(extractRawMessageText(row.dataJson));
  return cleaned ? { role: 'assistant', text: cleaned } : undefined;
}

/**
 * Identifies turnIds of standalone `'brief'` turns that never took user input, so their own
 * generated replies never count as new business activity or re-feed into the next daily brief.
 */
function collectBriefCandidateTurnsFromStores(
  db: AppDb,
  bunnyDb: BunnyDb,
  mainSessionId: string,
): Set<string> {
  const candidateBriefTurns = new Set<string>();
  for (const row of db
    .selectDistinct({ turnId: turnIngress.turnId })
    .from(turnIngress)
    .where(
      and(
        eq(turnIngress.sessionId, mainSessionId),
        or(
          sql`instr(${turnIngress.inputJson}, '"proactiveBrief"') > 0`,
          sql`instr(${turnIngress.inputJson}, '<proactive-brief ') > 0`,
        ),
      ),
    )
    .all()) {
    candidateBriefTurns.add(row.turnId);
  }
  for (const row of bunnyDb
    .select()
    .from(bunnyInbox)
    .where(
      and(eq(bunnyInbox.targetSessionId, mainSessionId), eq(bunnyInbox.type, 'proactive_brief')),
    )
    .all()) {
    const deliveredTurnId = row.payload['deliveredToTurnId'];
    if (typeof deliveredTurnId === 'string' && deliveredTurnId.trim()) {
      candidateBriefTurns.add(deliveredTurnId.trim());
    }
  }
  return candidateBriefTurns;
}

const BRIEF_TURN_QUERY_CHUNK = 200;

function findPureBriefTurnIds(db: AppDb, bunnyDb: BunnyDb, mainSessionId: string): Set<string> {
  const candidateBriefTurns = collectBriefCandidateTurnsFromStores(db, bunnyDb, mainSessionId);
  const markedRows = db
    .selectDistinct({ turnId: messageRows.turnId })
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, mainSessionId),
        isNotNull(messageRows.turnId),
        or(
          eq(messageRows.source, 'proactive_brief'),
          sql`instr(coalesce(${messageRows.sourceContextJson}, ''), '"proactiveBrief"') > 0`,
          sql`instr(${messageRows.dataJson}, '<proactive-brief ') > 0`,
        ),
      ),
    )
    .all();
  for (const row of markedRows) {
    if (row.turnId) candidateBriefTurns.add(row.turnId);
  }
  if (candidateBriefTurns.size === 0) return candidateBriefTurns;

  const candidateIds = [...candidateBriefTurns];
  for (let offset = 0; offset < candidateIds.length; offset += BRIEF_TURN_QUERY_CHUNK) {
    const chunk = candidateIds.slice(offset, offset + BRIEF_TURN_QUERY_CHUNK);
    const userRows = db
      .selectDistinct({ turnId: messageRows.turnId, source: messageRows.source })
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, mainSessionId),
          eq(messageRows.role, 'user'),
          inArray(messageRows.turnId, chunk),
          sql`instr(${messageRows.dataJson}, '<proactive-brief ') = 0`,
        ),
      )
      .all();
    for (const row of userRows) {
      if (row.turnId && isUserMessageSource(row.source)) {
        candidateBriefTurns.delete(row.turnId);
      }
    }
  }
  return candidateBriefTurns;
}

export function collectDailyWindowMessages(
  db: AppDb,
  bunnyDb: BunnyDb,
  mainSessionId: string,
  windowRange: { readonly startMs: number; readonly endMs: number },
): ProactiveDailyWindowMessage[] {
  const pureBriefTurnIds = findPureBriefTurnIds(db, bunnyDb, mainSessionId);
  const rows = db
    .select()
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, mainSessionId),
        gte(messageRows.createdAtMs, windowRange.startMs),
        lte(messageRows.createdAtMs, windowRange.endMs),
      ),
    )
    .orderBy(asc(messageRows.createdAtMs), asc(messageRows.id))
    .all();

  const discardedIds = collectDiscardedMessageIds(rows);
  const out: ProactiveDailyWindowMessage[] = [];
  for (const row of rows) {
    if (row.turnId && pureBriefTurnIds.has(row.turnId)) continue;
    if (discardedIds.has(row.messageId)) continue;
    const classified = classifyVisibleMainConversationRow(row);
    if (!classified) continue;
    out.push({
      messageId: row.messageId,
      role: classified.role,
      atMs: row.createdAtMs,
      text: classified.text,
    });
  }
  return out;
}

function readOutboxMessageId(payload: Record<string, unknown>): string | undefined {
  if (typeof payload['messageId'] === 'string') return payload['messageId'];
  return typeof payload['msgId'] === 'string' ? payload['msgId'] : undefined;
}

function readOutboxMessageContent(payload: Record<string, unknown>): string {
  if (typeof payload['content'] === 'string') return payload['content'];
  return typeof payload['text'] === 'string' ? payload['text'] : '';
}

function locateMainMessages(
  db: AppDb,
  bunnyDb: BunnyDb,
  mainSessionId: string,
  ids: readonly string[],
): Map<string, { readonly turnId: string | null; readonly atMs: number }> {
  const located = new Map<string, { readonly turnId: string | null; readonly atMs: number }>();
  for (const row of db
    .select({
      messageId: messageRows.messageId,
      turnId: messageRows.turnId,
      createdAtMs: messageRows.createdAtMs,
    })
    .from(messageRows)
    .where(and(eq(messageRows.sessionId, mainSessionId), inArray(messageRows.messageId, [...ids])))
    .all()) {
    located.set(row.messageId, { turnId: row.turnId, atMs: row.createdAtMs });
  }
  if (located.size === ids.length) return located;
  for (const ob of bunnyDb
    .select()
    .from(bunnyOutbox)
    .where(and(eq(bunnyOutbox.sessionId, mainSessionId), eq(bunnyOutbox.kind, 'message')))
    .all()) {
    const msgId = readOutboxMessageId(ob.payload);
    if (msgId && ids.includes(msgId) && !located.has(msgId)) {
      located.set(msgId, { turnId: ob.turnId, atMs: ob.createdAtMs });
    }
  }
  return located;
}

/**
 * Splits a return snapshot's unread IDs into what a return brief still reports and what an earlier
 * brief already covered: replies of a pure brief Turn, and messages from before `sinceMs`. IDs found
 * in neither store stay, so the client's count is only lowered by what is known to be covered.
 */
export function partitionIdleUnreadMessageIds(
  db: AppDb,
  bunnyDb: BunnyDb,
  input: {
    readonly mainSessionId: string;
    readonly unreadMessageIds: readonly string[];
    readonly sinceMs: number;
  },
): { readonly kept: readonly string[]; readonly coveredCount: number } {
  const uniqueIds = [...new Set(input.unreadMessageIds)];
  if (uniqueIds.length === 0) return { kept: [], coveredCount: 0 };
  const located = locateMainMessages(db, bunnyDb, input.mainSessionId, uniqueIds);
  const pureBriefTurnIds = findPureBriefTurnIds(db, bunnyDb, input.mainSessionId);
  const isCovered = (id: string): boolean => {
    const found = located.get(id);
    if (!found) return false;
    return (
      found.atMs < input.sinceMs || (found.turnId !== null && pureBriefTurnIds.has(found.turnId))
    );
  };
  const kept = uniqueIds.filter((id) => !isCovered(id));
  return { kept, coveredCount: uniqueIds.length - kept.length };
}

export function collectIdleUnreadMessages(
  db: AppDb,
  bunnyDb: BunnyDb,
  mainSessionId: string,
  unreadMessageIds: readonly string[],
): ProactiveIdleUnreadMessage[] {
  if (unreadMessageIds.length === 0) return [];
  const uniqueIds = [...new Set(unreadMessageIds)];
  const rows = db
    .select()
    .from(messageRows)
    .where(and(eq(messageRows.sessionId, mainSessionId), inArray(messageRows.messageId, uniqueIds)))
    .orderBy(asc(messageRows.createdAtMs), asc(messageRows.id))
    .all();

  const byMessageId = new Map<string, ProactiveIdleUnreadMessage>();
  for (const row of rows) {
    const rawText = extractRawMessageText(row.dataJson);
    const cleaned = sanitizeProactiveBriefMessageText(rawText);
    if (!cleaned) continue;
    const refs = extractBunnyEntityRefs(rawText);
    byMessageId.set(row.messageId, {
      messageId: row.messageId,
      atMs: row.createdAtMs,
      text: cleaned,
      taskIds: refs.taskIds,
      spaceIds: refs.spaceIds,
    });
  }

  const missingSet = new Set(uniqueIds.filter((id) => !byMessageId.has(id)));
  if (missingSet.size > 0) {
    const outboxRows = bunnyDb
      .select()
      .from(bunnyOutbox)
      .where(and(eq(bunnyOutbox.sessionId, mainSessionId), eq(bunnyOutbox.kind, 'message')))
      .orderBy(asc(bunnyOutbox.seq))
      .all();
    for (const ob of outboxRows) {
      const msgId = readOutboxMessageId(ob.payload);
      if (!msgId || !missingSet.has(msgId) || byMessageId.has(msgId)) continue;
      const rawContent = readOutboxMessageContent(ob.payload);
      const cleaned = sanitizeProactiveBriefMessageText(rawContent);
      if (!cleaned) continue;
      const refs = extractBunnyEntityRefs(rawContent);
      byMessageId.set(msgId, {
        messageId: msgId,
        atMs: ob.createdAtMs,
        text: cleaned,
        taskIds: refs.taskIds,
        spaceIds: refs.spaceIds,
      });
    }
  }

  return [...byMessageId.values()].sort((a, b) => a.atMs - b.atMs);
}

const LATEST_USER_BATCH_SIZE = 20;
const FALLBACK_TOKEN_BATCH_SIZE = 100;
const MAX_FALLBACK_ESTIMATE_ROWS = 500;
const MAX_FALLBACK_ESTIMATE_TOKENS = 2_000_000;

export function latestMainUserMessageAtMs(db: AppDb, sessionId: string | undefined): number {
  if (!sessionId) return 0;
  let upperId: number | undefined;
  for (;;) {
    const batch = db
      .select({
        id: messageRows.id,
        source: messageRows.source,
        createdAtMs: messageRows.createdAtMs,
      })
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          eq(messageRows.role, 'user'),
          upperId === undefined ? undefined : lt(messageRows.id, upperId),
        ),
      )
      .orderBy(desc(messageRows.id))
      .limit(LATEST_USER_BATCH_SIZE)
      .all();
    if (batch.length === 0) return 0;
    for (const row of batch) {
      if (isUserMessageSource(row.source)) return row.createdAtMs;
    }
    const last = batch[batch.length - 1];
    if (!last || batch.length < LATEST_USER_BATCH_SIZE) return 0;
    upperId = last.id;
  }
}

type TokenEstimatorMessages = Parameters<TokenEstimator['estimateContextTokens']>[0];
type TokenEstimatorMessage = TokenEstimatorMessages[number];

function estimateFallbackMessageRowsTokens(
  db: AppDb,
  sessionId: string,
  estimator: TokenEstimator,
): number {
  let total = 0;
  let scanned = 0;
  let upperId: number | undefined;
  while (scanned < MAX_FALLBACK_ESTIMATE_ROWS && total < MAX_FALLBACK_ESTIMATE_TOKENS) {
    const batchLimit = Math.min(FALLBACK_TOKEN_BATCH_SIZE, MAX_FALLBACK_ESTIMATE_ROWS - scanned);
    const batch = db
      .select({ id: messageRows.id, dataJson: messageRows.dataJson })
      .from(messageRows)
      .where(
        and(
          eq(messageRows.sessionId, sessionId),
          upperId === undefined ? undefined : lt(messageRows.id, upperId),
        ),
      )
      .orderBy(desc(messageRows.id))
      .limit(batchLimit)
      .all();
    if (batch.length === 0) break;
    for (const row of batch) {
      scanned += 1;
      total += estimator.estimateTextTokens(extractRawMessageText(row.dataJson));
      if (total >= MAX_FALLBACK_ESTIMATE_TOKENS) break;
    }
    const oldest = batch[batch.length - 1];
    if (!oldest || batch.length < batchLimit) break;
    upperId = oldest.id;
  }
  return total;
}

function findBunnySegmentHandoffCutoff(history: readonly unknown[]): {
  readonly latestSegmentHandoffTs: number | undefined;
  readonly sawUntimestampedHandoff: boolean;
} {
  let latestSegmentHandoffTs: number | undefined;
  let sawUntimestampedHandoff = false;
  for (const item of history) {
    if (!item || typeof item !== 'object') continue;
    const customType = Reflect.get(item, 'customType');
    if (customType !== 'bunny_segment_note' && customType !== 'bunny_segment_summary') continue;
    const ts = Reflect.get(item, 'timestamp');
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      latestSegmentHandoffTs = Math.max(latestSegmentHandoffTs ?? 0, ts);
    } else {
      sawUntimestampedHandoff = true;
    }
  }
  return { latestSegmentHandoffTs, sawUntimestampedHandoff };
}

function normalizeHistoryForSharedEstimator(history: readonly unknown[]): TokenEstimatorMessages {
  const { latestSegmentHandoffTs, sawUntimestampedHandoff } =
    findBunnySegmentHandoffCutoff(history);
  if (!sawUntimestampedHandoff && latestSegmentHandoffTs === undefined) {
    return history as TokenEstimatorMessages;
  }
  return history.map((item) => {
    if (!item || typeof item !== 'object' || Reflect.get(item, 'role') !== 'assistant') {
      return item as TokenEstimatorMessage;
    }
    const ts = Reflect.get(item, 'timestamp');
    const isFreshPostHandoff =
      !sawUntimestampedHandoff &&
      latestSegmentHandoffTs !== undefined &&
      typeof ts === 'number' &&
      Number.isFinite(ts) &&
      ts > latestSegmentHandoffTs;
    if (isFreshPostHandoff) return item as TokenEstimatorMessage;
    const copy: Partial<Extract<TokenEstimatorMessage, { role: 'assistant' }>> = {
      ...(item as Extract<TokenEstimatorMessage, { role: 'assistant' }>),
    };
    delete copy.usage;
    return copy as TokenEstimatorMessage;
  });
}

export function estimateSessionUsedTokens(db: AppDb, ctx: TurnAssemblyCtx): number {
  const estimator = createDefaultTokenEstimator();
  const sysPrompt = ctx.agentConfig?.['system_prompt'];
  const sysTokens = typeof sysPrompt === 'string' ? estimator.estimateTextTokens(sysPrompt) : 0;
  const history = ctx.history ?? [];
  const contextEstimate = estimator.estimateContextTokens(
    normalizeHistoryForSharedEstimator(history),
  );
  const userTokens = ctx.userInput?.text ? estimator.estimateTextTokens(ctx.userInput.text) : 0;
  const fromHistory =
    contextEstimate.lastUsageIndex !== null
      ? contextEstimate.tokens + userTokens
      : sysTokens + contextEstimate.tokens + userTokens;
  const fromRows =
    history.length === 0 ? estimateFallbackMessageRowsTokens(db, ctx.sessionId, estimator) : 0;
  return Math.max(fromHistory, fromRows);
}

function readPositiveIntField(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const val = record?.[key];
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : undefined;
}

function readSessionStoredLimits(
  db: AppDb,
  sessionId: string,
): Partial<ProactiveModelWindowLimits> {
  const sessionRow = db
    .select({ recordJson: sessions.recordJson })
    .from(sessions)
    .where(eq(sessions.sessionId, sessionId))
    .get();
  if (!sessionRow?.recordJson) return {};
  try {
    const parsed = JSON.parse(sessionRow.recordJson) as Record<string, unknown>;
    const contextWindow = readPositiveIntField(parsed, 'effectiveModelContextWindow');
    const maxOutputTokens = readPositiveIntField(parsed, 'effectiveModelMaxOutputTokens');
    return {
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
    };
  } catch {
    return {};
  }
}

async function safeResolveFallbackLimits(
  sessionId: string,
  resolveFallback?: (sessionId: string) => Promise<Partial<ProactiveModelWindowLimits>>,
): Promise<Partial<ProactiveModelWindowLimits>> {
  if (!resolveFallback) return {};
  try {
    return await resolveFallback(sessionId);
  } catch {
    return {};
  }
}

export async function resolveEffectiveTurnModelLimits(
  db: AppDb,
  ctx: TurnAssemblyCtx,
  resolveFallback?: (sessionId: string) => Promise<Partial<ProactiveModelWindowLimits>>,
): Promise<Partial<ProactiveModelWindowLimits>> {
  const modelObj = ctx.model as Record<string, unknown> | undefined;
  const ctxWin = readPositiveIntField(modelObj, 'contextWindow');
  const ctxMaxOut =
    readPositiveIntField(modelObj, 'maxTokens') ??
    readPositiveIntField(modelObj, 'maxOutputTokens');
  const stored = readSessionStoredLimits(db, ctx.sessionId);
  const fallback = await safeResolveFallbackLimits(ctx.sessionId, resolveFallback);
  const contextWindow = stored.contextWindow ?? ctxWin ?? fallback.contextWindow;
  const maxOutputTokens = stored.maxOutputTokens ?? ctxMaxOut ?? fallback.maxOutputTokens;
  return {
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}

export function extractQuestionnaireRequestIdFromToolResult(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const direct = Reflect.get(result, 'requestId');
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const details = Reflect.get(result, 'details');
  if (details && typeof details === 'object') {
    const detailId =
      Reflect.get(details, 'requestId') ?? Reflect.get(details, 'questionnaireRequestId');
    if (typeof detailId === 'string' && detailId.trim()) return detailId.trim();
  }
  return undefined;
}

export function findLatestPendingQuestionnaireRequestId(
  db: AppDb,
  sessionId: string,
  nowMs = Date.now(),
): string | undefined {
  if (!sqliteTableExists(db, 'questionnaire_requests')) return undefined;
  const rows = db
    .select({ requestId: questionnaireRequests.requestId })
    .from(questionnaireRequests)
    .where(
      and(
        eq(questionnaireRequests.sessionId, sessionId),
        eq(questionnaireRequests.status, 'pending'),
        gte(questionnaireRequests.createdAt, nowMs - QUESTIONNAIRE_TTL_MS),
      ),
    )
    .orderBy(asc(questionnaireRequests.createdAt))
    .all();
  return rows.at(-1)?.requestId;
}

function collectOptionLabelsById(requestJson: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const req = JSON.parse(requestJson) as {
      steps?: Array<{ options?: Array<{ id?: string; label?: string }> }>;
    };
    const options = (req.steps ?? []).flatMap((step) => step.options ?? []);
    for (const opt of options) {
      const label = typeof opt.label === 'string' ? opt.label.trim() : '';
      if (!label) continue;
      if (typeof opt.id === 'string' && opt.id.trim()) map.set(opt.id.trim(), label);
      map.set(label, label);
    }
  } catch {
    // ignore malformed request_json
  }
  return map;
}

function parseReplyAnswerList(
  answers: ReadonlyArray<Partial<AskQuestionnaireReplyAnswer>>,
  optionLabelsById: ReadonlyMap<string, string>,
): { readonly selectedLabels: string[]; readonly customTexts: string[] } {
  const activeAnswers = answers.filter((ans) => !ans.skipped);
  const selectedLabels = activeAnswers
    .flatMap((ans) => ans.selectedOptionIds ?? [])
    .map((id) => optionLabelsById.get(id.trim()) ?? id.trim())
    .filter(Boolean);
  const customTexts = activeAnswers
    .map((ans) =>
      ans.selectedOther && typeof ans.otherText === 'string' ? ans.otherText.trim() : '',
    )
    .filter(Boolean);
  return { selectedLabels, customTexts };
}

function parseQuestionnaireReplyPayload(
  replyPayload: string | null,
  optionLabelsById: ReadonlyMap<string, string>,
): { readonly selectedLabels: string[]; readonly customTexts: string[] } {
  if (!replyPayload?.trim()) return { selectedLabels: [], customTexts: [] };
  try {
    const reply = JSON.parse(replyPayload) as Partial<AskQuestionnaireReplyPayload>;
    return Array.isArray(reply.answers)
      ? parseReplyAnswerList(reply.answers, optionLabelsById)
      : { selectedLabels: [], customTexts: [] };
  } catch {
    return { selectedLabels: [], customTexts: [] };
  }
}

export function readPersistedQuestionnaireAnswer(
  db: AppDb,
  requestId: string,
):
  | {
      readonly status?: string;
      readonly dismissedAt?: number;
      readonly selectedLabels: readonly string[];
      readonly customText?: string;
    }
  | undefined {
  if (!sqliteTableExists(db, 'questionnaire_requests')) return undefined;
  let row:
    | {
        status: string;
        requestJson: string;
        replyPayload: string | null;
        dismissedAt: number | null;
      }
    | undefined;
  try {
    row = db
      .select({
        status: questionnaireRequests.status,
        requestJson: questionnaireRequests.requestJson,
        replyPayload: questionnaireRequests.replyPayload,
        dismissedAt: questionnaireRequests.dismissedAt,
      })
      .from(questionnaireRequests)
      .where(eq(questionnaireRequests.requestId, requestId))
      .get();
  } catch {
    return undefined;
  }
  if (!row) return undefined;
  const optionLabelsById = collectOptionLabelsById(row.requestJson);
  const { selectedLabels, customTexts } = parseQuestionnaireReplyPayload(
    row.replyPayload,
    optionLabelsById,
  );
  return {
    ...(typeof row.status === 'string' ? { status: row.status } : {}),
    ...(typeof row.dismissedAt === 'number' ? { dismissedAt: row.dismissedAt } : {}),
    selectedLabels,
    ...(customTexts.length > 0 ? { customText: customTexts.join('\n') } : {}),
  };
}

function hasChannelContextObject(record: unknown): boolean {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const ctx = Reflect.get(record, 'channelContext');
  return Boolean(ctx && typeof ctx === 'object' && !Array.isArray(ctx));
}

export function isExternalChannelUserTurn(input: {
  readonly source?: string;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
  readonly channelAnchored?: boolean;
}): boolean {
  if (input.channelAnchored === true) return true;
  if (
    typeof input.source === 'string' &&
    isChannelQueueSource(input.source as LocalQueuedMessageSource)
  ) {
    return true;
  }
  return hasChannelContextObject(input.sourceContext);
}

export function resolveInitialBriefNotBeforeFloorMs(row: BunnyInboxEvent, deferMs: number): number {
  const explicitFloor = finiteNonNegativeMs(row.payload['initialNotBeforeMs']);
  if (explicitFloor !== undefined) return explicitFloor;
  const enqueuedAt =
    finiteNonNegativeMs(row.payload['enqueuedAtMs']) ?? finiteNonNegativeMs(row.createdAtMs);
  if (enqueuedAt !== undefined && row.payload['kind'] === 'idle_task') {
    return enqueuedAt + deferMs;
  }
  return 0;
}

export function resolveDailyPayloadWithDeliveryEnd(
  payload: Readonly<Record<string, unknown>>,
  kind: ProactiveBriefKind,
  nowMs: number,
): { readonly payload: Readonly<Record<string, unknown>>; readonly dailyEndMs?: number } {
  if (kind !== 'daily') return { payload };
  const rawEnd = payload['windowEndMs'];
  const prevEnd = typeof rawEnd === 'number' && Number.isFinite(rawEnd) ? rawEnd : nowMs;
  const dailyEndMs = Math.max(prevEnd, nowMs);
  return {
    payload: { ...payload, windowEndMs: dailyEndMs },
    dailyEndMs,
  };
}

export function extractProactiveBriefOrigin(
  origin: unknown,
): { readonly kind?: string; readonly inboxSeq?: number } | undefined {
  if (!origin || typeof origin !== 'object') return undefined;
  const nested = Reflect.get(origin, 'proactiveBrief');
  if (!nested || typeof nested !== 'object') return undefined;
  const kind = Reflect.get(nested, 'kind');
  const inboxSeq = Reflect.get(nested, 'inboxSeq');
  return {
    ...(typeof kind === 'string' ? { kind } : {}),
    ...(typeof inboxSeq === 'number' ? { inboxSeq } : {}),
  };
}

function resolveNonNegativeCursor(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  return fallback;
}

function resolveNullablePositiveCursor(raw: unknown, fallback: number | null): number | null {
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  return fallback;
}

export function buildConfluenceRollbackSnapshot(
  consumed: {
    readonly heldRows: readonly BunnyInboxEvent[];
    readonly newestHeld: BunnyInboxEvent;
    readonly hasDaily: boolean;
  },
  resolvedPayload: Readonly<Record<string, unknown>>,
  preMergeState: ReturnType<typeof readBunnyProactiveBriefState>,
): BriefConfluenceRollbackSnapshot {
  const oldestRow = consumed.heldRows[0] ?? consumed.newestHeld;
  const oldestDaily = consumed.heldRows.find((r) => r.payload['kind'] === 'daily') ?? oldestRow;
  return {
    dedupeKey: consumed.newestHeld.dedupeKey,
    payload: resolvedPayload,
    hasDaily: consumed.hasDaily,
    previousLastBriefAtMs: resolveNonNegativeCursor(
      oldestRow.payload['previousLastBriefAtMs'],
      preMergeState.lastBriefAtMs,
    ),
    previousLastDailyBriefAtMs: resolveNullablePositiveCursor(
      oldestDaily.payload['previousLastDailyBriefAtMs'],
      preMergeState.lastDailyBriefAtMs ?? null,
    ),
  };
}

export function parseQuestionnaireStatePayload(
  event: Extract<GlobalEvent, { type: 'questionnaire.state' }>,
) {
  const payload = event.payload as {
    readonly requestId?: unknown;
    readonly sessionId?: unknown;
    readonly state?: { readonly status?: unknown; readonly dismissedAt?: unknown };
  };
  return {
    requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : '',
    status: typeof payload.state?.status === 'string' ? payload.state.status : '',
    dismissedAt:
      typeof payload.state?.dismissedAt === 'number' ? payload.state.dismissedAt : undefined,
  };
}

export function isPendingUnansweredQuestionnaireState(
  parsed: ReturnType<typeof parseQuestionnaireStatePayload>,
): boolean {
  return Boolean(
    parsed.requestId &&
    parsed.sessionId &&
    parsed.status === 'pending' &&
    parsed.dismissedAt === undefined,
  );
}

export function findInboxRowBySeq(
  bunnyDb: BunnyDb,
  sessionId: string,
  seq: number,
): BunnyInboxEvent | undefined {
  const row = bunnyDb
    .select()
    .from(bunnyInbox)
    .where(and(eq(bunnyInbox.seq, seq), eq(bunnyInbox.targetSessionId, sessionId)))
    .get();
  return row
    ? {
        seq: row.seq,
        type: row.type,
        producer: row.producer,
        targetSessionId: row.targetSessionId,
        ...(row.taskSessionId ? { taskSessionId: row.taskSessionId } : {}),
        payload: row.payload,
        dedupeKey: row.dedupeKey,
        notBeforeMs: row.notBeforeMs,
        status: row.status,
        awaitingIdle: row.awaitingIdle,
        attempts: row.attempts,
        createdAtMs: row.createdAtMs,
        updatedAtMs: row.updatedAtMs,
      }
    : undefined;
}

function verifyUnarchivedBunnyMainSessionId(
  db: AppDb,
  candidateId: string | undefined,
): string | undefined {
  if (!candidateId) return undefined;
  const row = db
    .select({
      sessionId: sessions.sessionId,
      archived: sessions.archived,
      agentName: sessions.agentName,
    })
    .from(sessions)
    .where(eq(sessions.sessionId, candidateId))
    .get();
  if (!row || Boolean(row.archived) || row.agentName !== BUNNY_AGENT_NAME) return undefined;
  return row.sessionId;
}

export function resolveUnarchivedBunnyMainSessionIdSync(
  db: AppDb,
  getActiveMainSessionId: () => string | undefined | Promise<string | undefined>,
): string | undefined {
  const configured = getActiveMainSessionId();
  const syncConfigured = typeof configured === 'string' ? configured : undefined;
  return verifyUnarchivedBunnyMainSessionId(db, syncConfigured ?? currentMainSessionId(db));
}

export async function resolveUnarchivedBunnyMainSessionId(
  db: AppDb,
  getActiveMainSessionId: () => string | undefined | Promise<string | undefined>,
): Promise<string | undefined> {
  const configured = await getActiveMainSessionId();
  return verifyUnarchivedBunnyMainSessionId(db, configured ?? currentMainSessionId(db));
}

export function settleProactiveQuestionnaireById(input: {
  readonly db: AppDb;
  readonly bunnyDb: BunnyDb;
  readonly requestId: string;
  readonly questionnaireStatus: string;
  readonly dismissedAt?: number;
  readonly isAdoptionStillValid?: ProactiveAdoptionCheck;
  readonly nowMs: number;
}): void {
  const details = readPersistedQuestionnaireAnswer(input.db, input.requestId);
  const resolvedDismissedAt = input.dismissedAt ?? details?.dismissedAt;
  applyProactiveQuestionnaireSettlement(input.bunnyDb, {
    requestId: input.requestId,
    questionnaireStatus: details?.status || input.questionnaireStatus,
    ...(resolvedDismissedAt !== undefined ? { dismissedAt: resolvedDismissedAt } : {}),
    ...(details?.selectedLabels ? { selectedLabels: details.selectedLabels } : {}),
    ...(details?.customText ? { customText: details.customText } : {}),
    ...(input.isAdoptionStillValid ? { isAdoptionStillValid: input.isAdoptionStillValid } : {}),
    nowMs: input.nowMs,
  });
}

export function precheckSessionReadyForStandaloneBrief(
  db: AppDb,
  mainSessionId: string,
):
  | { readonly kind: 'skipped'; readonly reason: 'session-gone' }
  | { readonly kind: 'wait' }
  | undefined {
  const sessionRow = db
    .select({ status: sessions.status, archived: sessions.archived })
    .from(sessions)
    .where(eq(sessions.sessionId, mainSessionId))
    .get();
  if (!sessionRow || Boolean(sessionRow.archived)) {
    return { kind: 'skipped', reason: 'session-gone' };
  }
  return sessionRow.status === 'started' ? { kind: 'wait' } : undefined;
}

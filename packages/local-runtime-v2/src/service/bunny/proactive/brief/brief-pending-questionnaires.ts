import { EXTERNAL_PERMISSION_PREFIX, QUESTIONNAIRE_TTL_MS } from '@mavis/shared/questionnaire';
import { and, asc, eq, gte } from 'drizzle-orm';
import type { BunnyDb } from '../../../../infra/db/bunny-store.js';
import type { AppDb } from '../../../../infra/db/client.js';
import { messageRows } from '../../../../infra/db/schema/messages.js';
import { questionnaireRequests } from '../../../../infra/db/schema/questionnaire.js';
import { sqliteTableExists } from '../../../../infra/db/sqlite-table-exists.js';
import {
  readProactiveSuggestionByRequestId,
  type ProactiveSuggestionRecord,
} from '../suggestion-ledger.js';
import { extractQuestionnaireAnswerRequestId } from './brief-suggestion-runtime.js';

export function extractQuestionTextFromRequestJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      requester?: { toolCallId?: string };
      title?: string;
      steps?: Array<{ question?: string; header?: string }>;
    };
    if (parsed.requester?.toolCallId?.startsWith(EXTERNAL_PERMISSION_PREFIX)) return '';
    const first = parsed.steps?.[0];
    return (first?.question ?? first?.header ?? parsed.title ?? '').trim();
  } catch {
    return '';
  }
}

function isExpiredQuestionnaireJson(requestJson: string, nowMs: number): boolean {
  try {
    const parsed = JSON.parse(requestJson) as { expiresAt?: unknown };
    return typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
      ? parsed.expiresAt <= nowMs
      : false;
  } catch {
    return false;
  }
}

export function queryLivePendingQuestionnaireRows(
  db: AppDb,
  nowMs: number,
): Array<{
  requestId: string;
  sessionId: string;
  requestJson: string;
  dismissedAt: number | null;
}> {
  if (!sqliteTableExists(db, 'questionnaire_requests')) return [];
  try {
    return db
      .select({
        requestId: questionnaireRequests.requestId,
        sessionId: questionnaireRequests.sessionId,
        requestJson: questionnaireRequests.requestJson,
        dismissedAt: questionnaireRequests.dismissedAt,
      })
      .from(questionnaireRequests)
      .where(
        and(
          eq(questionnaireRequests.status, 'pending'),
          gte(questionnaireRequests.createdAt, nowMs - QUESTIONNAIRE_TTL_MS),
        ),
      )
      .orderBy(asc(questionnaireRequests.createdAt))
      .all()
      .filter(
        (row) =>
          Boolean(row.requestId) &&
          row.dismissedAt === null &&
          !isExpiredQuestionnaireJson(row.requestJson, nowMs),
      );
  } catch {
    return [];
  }
}

function suggestionSpaceIds(payload: ProactiveSuggestionRecord['payload']): string[] {
  return [
    payload.spaceId,
    payload.targetSpaceId,
    payload.fromSpaceId,
    payload.toSpaceId,
    ...(payload.sourceSpaceIds ?? []),
  ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
}

function readRequesterTurnId(requestJson: string): string | undefined {
  try {
    const parsed = JSON.parse(requestJson) as { requester?: { runId?: unknown } };
    const turnId = parsed.requester?.runId;
    return typeof turnId === 'string' && turnId.trim() ? turnId.trim() : undefined;
  } catch {
    return undefined;
  }
}

function parseSourceContext(raw: string | null): Readonly<Record<string, unknown>> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The questionnaire answer that woke a Turn, read from the committed provenance of its user rows. */
function readTurnAnswerRequestId(db: AppDb, sessionId: string, turnId: string): string | undefined {
  const rows = db
    .select({ sourceContextJson: messageRows.sourceContextJson })
    .from(messageRows)
    .where(
      and(
        eq(messageRows.sessionId, sessionId),
        eq(messageRows.turnId, turnId),
        eq(messageRows.role, 'user'),
      ),
    )
    .all();
  for (const row of rows) {
    const sourceContext = parseSourceContext(row.sourceContextJson);
    const requestId = sourceContext
      ? extractQuestionnaireAnswerRequestId({ sourceContext })
      : undefined;
    if (requestId) return requestId;
  }
  return undefined;
}

/**
 * A main-conversation questionnaire belongs to a proactive suggestion when it is the suggestion's
 * own card, or when the model asked it in the Turn the card's answer woke (`requester.runId`).
 * Once a space that suggestion names is archived, the question has lost its subject: it stays
 * answerable in the questionnaire list, but it is no longer a live blocker for the brief.
 * Questionnaires tied to no suggestion carry no space and are always kept.
 */
export function isMainQuestionnaireOutlivedBySpace(
  ctx: { readonly db: AppDb; readonly bunnyDb: BunnyDb },
  row: { readonly requestId: string; readonly sessionId: string; readonly requestJson: string },
  deletedSpaces: ReadonlySet<string>,
): boolean {
  if (deletedSpaces.size === 0) return false;
  try {
    let suggestion = readProactiveSuggestionByRequestId(ctx.bunnyDb, row.requestId);
    if (!suggestion) {
      const turnId = readRequesterTurnId(row.requestJson);
      const answerRequestId = turnId
        ? readTurnAnswerRequestId(ctx.db, row.sessionId, turnId)
        : undefined;
      suggestion = answerRequestId
        ? readProactiveSuggestionByRequestId(ctx.bunnyDb, answerRequestId)
        : undefined;
    }
    return suggestion
      ? suggestionSpaceIds(suggestion.payload).some((id) => deletedSpaces.has(id))
      : false;
  } catch {
    return false;
  }
}

import { withLocalRuntimeDb } from './db.js';
import { type DataDirInput, type DatabaseLike } from './database-contracts.js';
import {
  isOwnedActionRequest,
  QUALIFIED_QUESTIONNAIRE_ROW_SELECT,
  QUESTIONNAIRE_ROW_SELECT,
  type QuestionnaireRequestRow,
  toCompatibleQuestionnaireRequestRecord,
} from './questionnaire-row-codec.js';
import type {
  QuestionnaireReplyTarget,
  QuestionnaireRequestRecord,
} from './questionnaire-contracts.js';

/**
 * Row-level match for Plugin preparation cards over unqualified
 * `questionnaire_requests` columns (valid inside single-table or innermost
 * subquery scopes). Malformed request JSON never matches.
 */
export const PLUGIN_PREPARATION_ROW_SQL =
  "(CASE WHEN json_valid(request_json) = 1 THEN COALESCE(json_extract(request_json, '$.mode'), 'questionnaire') = 'plugin-preparation' ELSE 0 END)";

// Plugin preparation cards are inline suggestions: they never gate the session.
export const SESSION_GATING_PENDING_SQL = `(response_mode IS NULL AND NOT ${PLUGIN_PREPARATION_ROW_SQL})`;

/**
 * Ordinary questionnaires only: Plan cards, feature-enable consent prompts and
 * Plugin preparation cards are not what an IM answer entry is about.
 *
 * Rows written before `mode` existed count as ordinary unless their legacy
 * `purpose` says otherwise — the same two facts
 * `normalizePersistedQuestionnaireRequest` in `questionnaire-row-codec.ts` reads
 * when it normalizes an old row on the way out. Malformed request JSON never
 * matches, exactly like `PLUGIN_PREPARATION_ROW_SQL`.
 */
const ORDINARY_QUESTIONNAIRE_ROW_SQL = `(CASE WHEN json_valid(request_json) = 1 THEN
  COALESCE(json_extract(request_json, '$.mode'), 'questionnaire') = 'questionnaire'
  AND COALESCE(json_extract(request_json, '$.purpose'), '')
    NOT IN ('plan_enter_confirmation', 'plan_exit_review')
  ELSE 0 END)`;

/**
 * Exact match of one IM reply target inside `origin_channel_context_json`, with
 * four bound parameters: platform, clientName, chatId and the normalized thread
 * id ('' for a target in the parent chat).
 *
 * The outer `CASE` keeps `json_extract` away from malformed JSON. The thread is
 * one normalized value on each side, compared once: a stored thread that is
 * absent, blank or not a string all normalize to '' — the parent chat — so a
 * parent-chat row can never match a thread target, and a thread row can never
 * match the parent chat. `TRIM` on both sides makes surrounding whitespace
 * irrelevant. This is exactly the rule of `normalizedThreadId` in
 * `service/questionnaire/channel-origin.ts` (and of the channel layer's
 * `questionnaireReplyTargetKey`), plus the string-only rule the row codec
 * applies on read.
 */
const ORIGIN_CHANNEL_TARGET_MATCH_SQL = `(CASE WHEN json_valid(origin_channel_context_json) = 1 THEN
  json_extract(origin_channel_context_json, '$.platform') = ?
  AND json_extract(origin_channel_context_json, '$.clientName') = ?
  AND json_extract(origin_channel_context_json, '$.chatId') = ?
  AND COALESCE(
    CASE WHEN json_type(origin_channel_context_json, '$.threadId') = 'text'
         THEN TRIM(json_extract(origin_channel_context_json, '$.threadId'))
    END,
    ''
  ) = ?
  ELSE 0 END)`;

export class SqliteQuestionnaireRequestQueries {
  constructor(private readonly dataDir: DataDirInput) {}

  async get(requestId: string): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `SELECT ${QUESTIONNAIRE_ROW_SELECT} FROM questionnaire_requests WHERE request_id = ?`,
        )
        .get(requestId) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async getAll(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            ORDER BY qr.created_at ASC, qr.rowid ASC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  async findAllPending(createdAtCutoff: number): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status = 'pending'
              AND qr.created_at >= ?
              AND COALESCE(s.archived, 0) = 0
              AND NOT (CASE WHEN json_valid(qr.request_json) = 1 THEN COALESCE(json_extract(qr.request_json, '$.mode'), 'questionnaire') = 'plugin-preparation' ELSE 0 END)
              AND (qr.response_mode IS NULL OR qr.dismissed_at IS NULL)
            ORDER BY qr.created_at DESC, qr.rowid DESC
          `,
          )
          .all(createdAtCutoff) as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  async findAllPendingForRecovery(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status = 'pending'
            ORDER BY qr.created_at DESC, qr.rowid DESC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  async findAnsweredPendingInject(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status = 'answered'
              AND qr.answered_at IS NOT NULL
              AND qr.injected_at IS NULL
              AND json_valid(qr.request_json) = 1
            ORDER BY qr.answered_at ASC, qr.rowid ASC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      )
        .map(toCompatibleQuestionnaireRequestRecord)
        .filter((record) => !isOwnedActionRequest(record.request)),
    );
  }

  async findOwnedActionsPendingCompletion(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status IN ('answered', 'dismissed')
              AND qr.injected_at IS NULL
              AND json_valid(qr.request_json) = 1
            ORDER BY COALESCE(qr.answered_at, qr.dismissed_at, qr.created_at) ASC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      )
        .map(toCompatibleQuestionnaireRequestRecord)
        .filter((record) => isOwnedActionRequest(record.request)),
    );
  }

  async findLatestPendingBySession(
    sessionId: string,
    createdAtCutoff = Number.MIN_SAFE_INTEGER,
    options: { readonly legacyOnly?: boolean; readonly excludeSkipped?: boolean } = {},
  ): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests
          WHERE session_id = ?
            AND status = 'pending'
            AND created_at >= ?
            AND ${options.legacyOnly ? SESSION_GATING_PENDING_SQL : `NOT ${PLUGIN_PREPARATION_ROW_SQL}`}
            ${options.excludeSkipped ? 'AND (response_mode IS NULL OR dismissed_at IS NULL)' : ''}
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `,
        )
        .get(sessionId, createdAtCutoff) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async findUnansweredV2BySession(
    sessionId: string,
    createdAtCutoff: number,
  ): Promise<QuestionnaireRequestRecord[]> {
    // Same 24h cutoff as the single `request`: an older pending row is about to
    // be expired and can no longer be answered.
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests
            WHERE session_id = ?
              AND status = 'pending'
              AND created_at >= ?
              AND (response_mode IS NOT NULL OR ${PLUGIN_PREPARATION_ROW_SQL})
            ORDER BY created_at DESC, rowid DESC
          `,
          )
          .all(sessionId, createdAtCutoff) as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  async findLatestOrdinaryByOriginChannelTarget(
    sessionId: string,
    target: QuestionnaireReplyTarget,
  ): Promise<QuestionnaireRequestRecord | null> {
    // No status filter: a settled newest row must still win, so an older
    // pending row can never inherit the IM answer entry. Newest first on the
    // stored order, so "latest" never depends on which async send finished
    // first and two rows created in the same millisecond resolve by which was
    // written last.
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests
          WHERE session_id = ?
            AND ${ORDINARY_QUESTIONNAIRE_ROW_SQL}
            AND ${ORIGIN_CHANNEL_TARGET_MATCH_SQL}
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `,
        )
        .get(
          sessionId,
          target.platform,
          target.clientName,
          target.chatId,
          (target.threadId ?? '').trim(),
        ) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async findLatestBySession(sessionId: string): Promise<QuestionnaireRequestRecord | null> {
    // Goal guards only: v2 rows never carry Goal ownership and never replace a
    // legacy row, so they must not stand in for "the latest questionnaire";
    // neither do inline Plugin preparation cards.
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests
          WHERE session_id = ?
            AND ${SESSION_GATING_PENDING_SQL}
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `,
        )
        .get(sessionId) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async findLatestPlanReviewBySession(
    sessionId: string,
    createdAtCutoff = Number.MIN_SAFE_INTEGER,
  ): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests qr
          WHERE qr.session_id = ?
            AND (qr.status != 'pending' OR qr.created_at >= ?)
            AND CASE
              WHEN json_valid(qr.request_json) = 1 THEN
                json_extract(qr.request_json, '$.mode') = 'plan'
                  AND json_type(qr.request_json, '$.modePayload.planReview.markdown') = 'text'
                  AND json_type(qr.request_json, '$.modePayload.planReview.path') = 'text'
              ELSE 0
            END
          ORDER BY qr.created_at DESC, qr.request_id DESC
          LIMIT 1
        `,
        )
        .get(sessionId, createdAtCutoff) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async hasUnresolvedBySession(sessionId: string): Promise<boolean> {
    return this.withDb((db) =>
      Boolean(
        db
          .prepare(
            `
            SELECT 1 AS present
            FROM questionnaire_requests
            WHERE session_id = ?
              AND ${SESSION_GATING_PENDING_SQL}
              AND (
                status = 'pending'
                OR (status = 'answered' AND injected_at IS NULL)
              )
            LIMIT 1
          `,
          )
          .get(sessionId),
      ),
    );
  }

  async listByMode(
    sessionId: string,
    mode: string,
    syncTurnId?: string,
  ): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests
            WHERE session_id = ?
              AND (? IS NULL OR response_mode = 'sync')
              AND CASE
                WHEN json_valid(request_json) = 1
                  THEN json_extract(request_json, '$.mode') = ?
                    AND (? IS NULL OR json_extract(request_json, '$.requester.runId') = ?)
                ELSE 0
              END
            ORDER BY created_at ASC, rowid ASC
          `,
          )
          .all(
            sessionId,
            syncTurnId ?? null,
            mode,
            syncTurnId ?? null,
            syncTurnId ?? null,
          ) as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  private withDb<T>(fn: (db: DatabaseLike) => T): T {
    return withLocalRuntimeDb(this.dataDir, fn);
  }
}

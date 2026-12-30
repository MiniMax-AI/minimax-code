import { sql } from 'drizzle-orm';

import type { AppDb } from '../../../../../infra/db/client.js';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
import type { DisplayMessageRecord } from '../contract.js';
import {
  classifyBoundaryConversationRow,
  collectChronologicalUnresolvedTurns,
} from './shared-row-fields.js';
import {
  earlierSettledAssistantIdQuery,
  earlierTurnAssistantIdsQuery,
  lightweightRowsByIds,
  needsEarlierCompactionAnchor,
  projectedActionSelectColumns,
  type ProjectedActionRow,
  readFromTurnStart,
  toActionDisplayRecord,
  turnStartRowIdQuery,
} from './turn-start.js';

const POST_PAGE_BOUNDARY_BATCH = 32;

interface PostPageScanState {
  readonly db: AppDb;
  readonly sessionId: string;
  readonly startId: number;
  readonly turnsWithAssistant: Set<string>;
  readonly checkedEarlierTurns: Map<string, number | null>;
  readonly neededEarlierAssistantIds: number[];
}

function seedBatchEarlierTurns(state: PostPageScanState, turnIds: readonly string[]): void {
  const unchecked = [...new Set(turnIds)].filter(
    (turnId) => !state.turnsWithAssistant.has(turnId) && !state.checkedEarlierTurns.has(turnId),
  );
  if (unchecked.length === 0) return;
  const rows = state.db.all<{ id: number | null }>(
    earlierTurnAssistantIdsQuery(state.sessionId, unchecked, state.startId),
  );
  unchecked.forEach((turnId, index) => {
    const id = rows[index]?.id ?? null;
    state.checkedEarlierTurns.set(turnId, id);
    if (id !== null) {
      state.neededEarlierAssistantIds.push(id);
      state.turnsWithAssistant.add(turnId);
    }
  });
}

function checkEarlierAssistantForActionScan(state: PostPageScanState, turnId: string): boolean {
  if (!state.checkedEarlierTurns.has(turnId)) {
    seedBatchEarlierTurns(state, [turnId]);
  }
  return (state.checkedEarlierTurns.get(turnId) ?? null) !== null;
}

function isPostPageBoundaryStopRow(
  state: PostPageScanState,
  message: DisplayMessageRecord,
): boolean {
  const kind = classifyBoundaryConversationRow(message, state.turnsWithAssistant, (turnId) =>
    checkEarlierAssistantForActionScan(state, turnId),
  );
  return kind === 'assistant' || kind === 'boundary-user';
}

function appendBoundedPostPageRows(
  state: PostPageScanState,
  pageEnd: number,
  decoded: DisplayMessageRecord[],
): void {
  let afterId = pageEnd;
  for (;;) {
    const batch = lightweightRowsAfterLimit(
      state.db,
      state.sessionId,
      afterId,
      POST_PAGE_BOUNDARY_BATCH,
    );
    if (batch.length === 0) return;
    const records = batch.map(toActionDisplayRecord);
    seedBatchEarlierTurns(
      state,
      collectChronologicalUnresolvedTurns(records, {
        turnsWithAssistant: state.turnsWithAssistant,
        stopMode: 'first-boundary',
      }),
    );
    for (let i = 0; i < records.length; i += 1) {
      const raw = batch[i];
      const message = records[i];
      if (!raw || !message) continue;
      afterId = raw.id;
      decoded.push(message);
      if (isPostPageBoundaryStopRow(state, message)) return;
    }
    if (batch.length < POST_PAGE_BOUNDARY_BATCH) return;
  }
}

/**
 * Bounded projection read for `ConversationActionProjectionService`: scans `[startId..pageEnd]`
 * chronologically from an empty assistant-turn set (so later in-page assistants never mask needed
 * pre-page assistants for mid-Turn background notices) plus only the post-page suffix needed to
 * hit the first conversation row that fixes `nextBoundary`.
 */
export function readForActionProjection(
  db: AppDb,
  sessionId: string,
  fromId?: number,
  throughId?: number,
): DisplayMessageRecord[] {
  if (fromId === undefined || throughId === undefined || throughId < fromId) {
    return readFromTurnStart(db, sessionId, fromId, throughId);
  }
  const firstTurnRowId = db.get<{ id: number | null } | undefined>(
    turnStartRowIdQuery(sessionId, fromId, throughId),
  )?.id;
  const startId = firstTurnRowId == null ? fromId : Math.min(fromId, firstTurnRowId);
  const decoded = lightweightRowsRange(db, sessionId, startId, throughId).map(
    toActionDisplayRecord,
  );
  const scanState: PostPageScanState = {
    db,
    sessionId,
    startId,
    turnsWithAssistant: new Set(),
    checkedEarlierTurns: new Map(),
    neededEarlierAssistantIds: [],
  };
  seedBatchEarlierTurns(
    scanState,
    collectChronologicalUnresolvedTurns(decoded, {
      turnsWithAssistant: scanState.turnsWithAssistant,
    }),
  );
  for (const inPageMsg of decoded) {
    classifyBoundaryConversationRow(inPageMsg, scanState.turnsWithAssistant, (turnId) =>
      checkEarlierAssistantForActionScan(scanState, turnId),
    );
  }
  appendBoundedPostPageRows(scanState, throughId, decoded);

  const priorAssistantId = needsEarlierCompactionAnchor(decoded)
    ? db.get<{ id: number | null } | undefined>(earlierSettledAssistantIdQuery(sessionId, startId))
        ?.id
    : undefined;
  const earlierIds = [
    ...new Set([
      ...(priorAssistantId == null ? [] : [priorAssistantId]),
      ...scanState.neededEarlierAssistantIds,
    ]),
  ];
  if (earlierIds.length === 0) return decoded;
  const earlier = lightweightRowsByIds(db, sessionId, earlierIds).map(toActionDisplayRecord);
  return [...earlier, ...decoded];
}

function lightweightRowsRange(
  db: AppDb,
  sessionId: string,
  startId: number,
  endId: number,
): ProjectedActionRow[] {
  return db.all<ProjectedActionRow>(sql`
    SELECT ${projectedActionSelectColumns()}
    FROM ${messageRows} INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE session_id = ${sessionId} AND id >= ${startId} AND id <= ${endId}
    ORDER BY id ASC
  `);
}

function lightweightRowsAfterLimit(
  db: AppDb,
  sessionId: string,
  afterId: number,
  limit: number,
): ProjectedActionRow[] {
  return db.all<ProjectedActionRow>(sql`
    SELECT ${projectedActionSelectColumns()}
    FROM ${messageRows} INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE session_id = ${sessionId} AND id > ${afterId}
    ORDER BY id ASC
    LIMIT ${limit}
  `);
}

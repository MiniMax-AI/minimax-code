import { eq, inArray, or } from 'drizzle-orm';

import type { AppDb } from '../../infra/db/client.js';
import { questionnaireRequests } from '../../infra/db/schema/questionnaire.js';
import { sqliteTableExists } from '../../infra/db/sqlite-table-exists.js';

const QUESTIONNAIRE_TABLE = 'questionnaire_requests';

/**
 * The Questionnaire owner's part of resetting one Agent's work: the questionnaires the Agent
 * asked, or that one of `sessionIds` asked; every other Session keeps its own. The table is
 * v1-owned DDL, so both return null where it does not exist.
 */
export interface AgentQuestionnaires {
  count(db: AppDb, sessionIds: readonly string[]): number | null;
  /** Deletes them inside `tx`; returns how many went. */
  clear(tx: AppDb, sessionIds: readonly string[]): number | null;
}

export function createAgentQuestionnaires(agentName: string): AgentQuestionnaires {
  const targets = (db: AppDb, sessionIds: readonly string[]) => {
    const owners = [...new Set(sessionIds)];
    const byAgent = eq(questionnaireRequests.agentName, agentName);
    return db
      .select({ id: questionnaireRequests.requestId })
      .from(questionnaireRequests)
      .where(
        owners.length ? or(byAgent, inArray(questionnaireRequests.sessionId, owners)) : byAgent,
      )
      .all()
      .map((row) => row.id);
  };
  return {
    count: (db, sessionIds) =>
      sqliteTableExists(db, QUESTIONNAIRE_TABLE) ? targets(db, sessionIds).length : null,
    clear: (tx, sessionIds) => {
      if (!sqliteTableExists(tx, QUESTIONNAIRE_TABLE)) return null;
      let deleted = 0;
      for (const id of targets(tx, sessionIds))
        deleted += tx
          .delete(questionnaireRequests)
          .where(eq(questionnaireRequests.requestId, id))
          .run().changes;
      return deleted;
    },
  };
}

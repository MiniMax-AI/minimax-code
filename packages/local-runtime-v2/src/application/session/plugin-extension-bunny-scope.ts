import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import type { SessionFacts } from '../../service/plugin-extension/index.js';
import { readExistingCoordinatorRootId } from './bunny-root-participant.js';

export { readExistingCoordinatorRootId };

export interface ScopeRow {
  readonly agentName: string;
  readonly archived?: boolean;
  readonly sessionType?: string;
  readonly sessionKind?: string;
}

interface TaskOrigin {
  readonly assignerAgentName: string;
  readonly assignerWasRoot?: boolean;
}

export function isRootTask(task: TaskOrigin | undefined) {
  return task?.assignerAgentName === BUNNY_AGENT_NAME && task.assignerWasRoot === true;
}

export interface ScopeSessionSystem {
  readonly sessions: {
    readonly repository: {
      list?(query: {
        readonly agentName: string;
        readonly runtime: 'pi-agent';
        readonly sessionType: 'root';
        readonly includeSessionKinds: readonly ['conversation'];
        readonly archived: false;
        readonly includeHidden: true;
      }): Promise<readonly { readonly sessionId: string }[]>;
      get(sessionId: string): Promise<ScopeRow | null | undefined>;
    };
  };
  readonly coordinatorOwnership?: {
    standing(session: {
      readonly sessionId: string;
      readonly agentName: string;
    }): 'coordinator' | 'task' | undefined;
  };
  readonly repositories?: {
    readonly assignmentTasks?: {
      get(sessionId: string): Promise<TaskOrigin | undefined>;
    };
  };
  readonly artifactCatalog?: {
    readonly library: {
      sessionSpace(sessionId: string): string | null | undefined;
    };
  };
}

function isRootConversation(row: ScopeRow) {
  return (
    row.agentName === BUNNY_AGENT_NAME &&
    row.sessionType === 'root' &&
    (row.sessionKind === undefined || row.sessionKind === 'conversation')
  );
}

export async function resolveBunnyScopeForRow(
  sessionSystem: ScopeSessionSystem,
  sessionId: string,
  row: ScopeRow,
): Promise<SessionFacts['bunnyScope']> {
  if (row.archived) return undefined;
  const standing = sessionSystem.coordinatorOwnership?.standing({
    sessionId,
    agentName: row.agentName,
  });
  const repository = sessionSystem.sessions.repository;
  if (standing === 'coordinator') {
    if (!isRootConversation(row)) return undefined;
    const root = await readExistingCoordinatorRootId(repository, row.agentName);
    return root === sessionId ? { role: 'coordinator' } : undefined;
  }
  if (
    standing !== 'task' ||
    !isRootTask(await sessionSystem.repositories?.assignmentTasks?.get(sessionId))
  )
    return undefined;
  const coordinatorSessionId = await readExistingCoordinatorRootId(repository, BUNNY_AGENT_NAME);
  if (!coordinatorSessionId) return undefined;
  const spaceId = sessionSystem.artifactCatalog?.library.sessionSpace(sessionId);
  return { role: 'assignment', coordinatorSessionId, ...(spaceId ? { spaceId } : {}) };
}

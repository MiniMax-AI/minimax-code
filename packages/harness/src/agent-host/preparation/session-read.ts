import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { LIGHTWEIGHT_SESSION_PURPOSE } from '@mavis/shared/mcode-context-mode';

import type { SessionContext } from '../../contracts/session.js';

import { captureSemanticSnapshot } from '../history/semantic-identity.js';

export class AgentHostSessionReadError extends Error {
  override readonly name = 'AgentHostSessionReadError';

  constructor(
    readonly sessionId: string,
    readonly reason: 'not-found' | 'identity' | 'agent-name' | 'workspace-dir' | 'session-type',
  ) {
    super(`AgentHost Session read failed for "${sessionId}": ${reason}.`);
  }
}

export function captureAgentHostSession(
  expectedSessionId: string,
  session: SessionContext | undefined,
): SessionContext {
  if (!session) throw new AgentHostSessionReadError(expectedSessionId, 'not-found');
  const snapshot = captureSemanticSnapshot(session).value;
  if (snapshot.sessionId !== expectedSessionId) {
    throw new AgentHostSessionReadError(expectedSessionId, 'identity');
  }
  if (!isNonEmptyString(snapshot.agentName)) {
    throw new AgentHostSessionReadError(expectedSessionId, 'agent-name');
  }
  if (!isNonEmptyString(snapshot.workspaceDir)) {
    throw new AgentHostSessionReadError(expectedSessionId, 'workspace-dir');
  }
  if (snapshot.sessionType !== 'root' && snapshot.sessionType !== 'branch') {
    throw new AgentHostSessionReadError(expectedSessionId, 'session-type');
  }
  return snapshot;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

export function readBunnyAssignmentOwner(session: SessionContext): string | undefined {
  try {
    if (session.sessionKind !== 'conversation' || session.parentSessionId) return undefined;
    return parseBunnyAssignmentPurpose(session.purpose);
  } catch {
    // An unreadable owner must not enable assignment preemption or block the Turn.
    return undefined;
  }
}

export function isLightweightRootSession(session: SessionContext): boolean {
  // An unreadable Session record keeps the standard provider context; Turn
  // execution stays fail-open for SessionContext projection failures.
  try {
    return (
      session.purpose === LIGHTWEIGHT_SESSION_PURPOSE &&
      session.sessionKind === 'conversation' &&
      !session.parentSessionId
    );
  } catch {
    return false;
  }
}

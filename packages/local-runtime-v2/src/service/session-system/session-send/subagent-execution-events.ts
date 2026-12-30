import { MsgType } from '@mavis/agent-core/protocol/agent-message';
import {
  formatSourceQualifiedModel,
  sourceQualifiedModel,
} from '@mavis/shared/subagent-model-rules';
import { logger } from '../../../infra/logging/logger.js';

import type { DisplayMessageRecord, MessageRepository } from '../messages/repo/contract.js';
import type { SessionRepository } from '../sessions/repo/contract.js';
import type { SessionStreamWriter } from '../stream/session-frame.js';
import { isSubagentExecutionChild } from '../conversation/session-policy.js';
import {
  parseSubagentExecutionFact,
  type SubagentExecutionFact as ExecutionFact,
  type SubagentExecutionStatus,
} from '../stream/subagent-execution-fact.js';

export type { SubagentExecutionStatus };
export interface SubagentExecutionCommittedFact extends ExecutionFact {
  sessionId: string;
  msgId: string;
  timestamp: number;
}
export interface SubagentExecutionEvents {
  project(input: {
    sessionId: string;
    turnId: string;
    status: SubagentExecutionStatus;
    /** Where the child Turn came from, when the caller knows it. */
    origin?: { readonly source: string };
  }): Promise<void>;
  recover(sessionId: string): Promise<void>;
}

/** Only delegated workers record executions; see isSubagentExecutionChild. */
function isDispatchedChild<T extends Parameters<typeof isSubagentExecutionChild>[0]>(
  session: T | undefined,
  sessionId: string,
): session is T & { parentSessionId: string } {
  if (!session?.parentSessionId || session.parentSessionId === sessionId) return false;
  return isSubagentExecutionChild(session);
}

/**
 * A Turn the user started from the child's own composer (or by editing a message there)
 * is not a parent dispatch: the parent never waits on it, so it records no execution.
 */
function isUserInitiatedChildTurnSource(source: string): boolean {
  return (
    source === 'api' ||
    source === 'conversation-mutation' ||
    source === 'channel' ||
    source.startsWith('channel:')
  );
}

/** Display-only durable facts; never append these records to canonical model history. */
export function createSubagentExecutionEvents(options: {
  sessions: Pick<SessionRepository, 'get'> &
    Partial<Pick<SessionRepository, 'getSessionAgentDefinition'>>;
  messages: Pick<MessageRepository, 'get' | 'upsert' | 'list'>;
  stream?: Pick<SessionStreamWriter, 'write'>;
  onCommitted?: (fact: SubagentExecutionCommittedFact) => void;
}): SubagentExecutionEvents {
  const write = async (fact: ExecutionFact) => {
    const phase = fact.status === 'started' ? 'started' : 'terminal';
    const identity = `subagent-execution:${fact.child_session_id}:${fact.turn_id}:${phase}`;
    // The child copy is a recovery marker, deliberately not the public event:
    // parsing a child's own timeline must not look like a self-dispatch.
    const markerId = `${identity}:recovery`;
    const existing = await options.messages.get(fact.child_session_id, markerId);
    let marker = existing ?? {
      msg_id: markerId,
      msg_type: MsgType.SystemEvent,
      msg_content: JSON.stringify({ eventType: 'subagent.execution.recovery', fact }),
    };
    if (!existing) {
      const persistedMarker = await options.messages.upsert({
        sessionId: fact.child_session_id,
        message: marker,
        source: 'subagent-lifecycle',
      });
      marker = JSON.parse(persistedMarker.dataJson);
    }
    const authoritative = markerFact(marker);
    if (!authoritative) throw new Error('Invalid persisted subagent execution fact');
    // The frozen parent may have been deleted while the child ran: keep only the child
    // marker instead of leaving orphan rows, notifications or frames for that Session.
    if (!(await options.sessions.get(authoritative.parent_session_id))) {
      logger.info(
        {
          sessionId: authoritative.child_session_id,
          parentSessionId: authoritative.parent_session_id,
        },
        'Subagent execution parent no longer exists; skipping parent fact',
      );
      return;
    }
    // First terminal fact wins, including on replay after a process restart.
    if (await options.messages.get(authoritative.parent_session_id, identity)) return;
    const persisted = await options.messages.upsert({
      sessionId: authoritative.parent_session_id,
      source: 'subagent-lifecycle',
      message: {
        msg_id: identity,
        msg_type: MsgType.SystemEvent,
        msg_content: JSON.stringify(authoritative),
        ...(typeof marker.timestamp === 'number' ? { timestamp: marker.timestamp } : {}),
      },
    });
    // Product notification follows the durable message. Its failure cannot
    // change the child Turn outcome; a reload reads the same stable message.
    try {
      options.onCommitted?.({
        ...authoritative,
        sessionId: authoritative.parent_session_id,
        msgId: persisted.msgId,
        timestamp: persisted.createdAtMs,
      });
    } catch (error) {
      logger.warn(
        {
          error: error instanceof Error ? error.message : String(error),
          sessionId: authoritative.parent_session_id,
          turnId: authoritative.turn_id,
        },
        'Subagent execution notification failed after persistence',
      );
    }
    options.stream?.write({
      sessionEventType: 'subagent.execution',
      identity,
      sessionId: authoritative.parent_session_id,
      kind: 'message-committed',
      data: { messages: [JSON.parse(persisted.dataJson)] },
    });
  };
  return {
    project: async ({ sessionId, turnId, status, origin }) => {
      if (origin && isUserInitiatedChildTurnSource(origin.source)) return;
      const startedMarker = await options.messages.get(
        sessionId,
        `subagent-execution:${sessionId}:${turnId}:started:recovery`,
      );
      const started = startedMarker ? markerFact(startedMarker) : undefined;
      if (started?.child_session_id === sessionId && started.turn_id === turnId) {
        await write({ ...started, status });
        return;
      }
      // Callers pass the origin wherever they still hold the Turn request. A terminal
      // without one (a forced stop) belongs to a running Turn, so it is recorded only
      // when that Turn's start was: no in-memory state, and a restart keeps the answer.
      if (status !== 'started' && !origin) return;
      const session = await options.sessions.get(sessionId);
      if (!isDispatchedChild(session, sessionId)) return;
      const childFields = await resolveChildExecutionFactFields(
        options.sessions,
        sessionId,
        session,
      );
      await write({
        eventType: 'subagent.execution',
        parent_session_id: session.parentSessionId,
        child_session_id: sessionId,
        turn_id: turnId,
        status,
        ...childFields,
      });
    },
    recover: async (sessionId) => {
      const facts: ExecutionFact[] = [];
      let before: string | undefined;
      do {
        const page = await options.messages.list(sessionId, {
          systemEventsOnly: true,
          ...(before ? { before } : {}),
        });
        for (const message of page.messages) {
          const fact = markerFact(message);
          if (fact?.child_session_id === sessionId) facts.push(fact);
        }
        before = page.hasMore ? page.nextCursor : undefined;
      } while (before);
      // Replay public writes that a crash may have interrupted before Session
      // state was committed; only a precise unclosed started marker is interrupted.
      for (const fact of facts) {
        if (fact.status !== 'started') await write(fact);
      }
      for (const fact of facts) {
        if (fact.status !== 'started') continue;
        await write(fact);
        await write({ ...fact, status: 'interrupted' });
      }
    },
  };
}

function definitionModelKey(
  def: Awaited<ReturnType<SessionRepository['getSessionAgentDefinition']>>,
): { readonly modelKey?: string; readonly modelSource?: 'subagent_model_rule' } {
  const model = def?.definition.definitionVersion === 2 ? def.definition.model : undefined;
  const modelKey = formatSourceQualifiedModel(model?.providerId, model?.modelId);
  const modelSource =
    model?.modelSource === 'subagent_model_rule' ? ('subagent_model_rule' as const) : undefined;
  return { ...(modelKey ? { modelKey } : {}), ...(modelSource ? { modelSource } : {}) };
}

function fallbackSessionModelKey(effectiveModel: string | null | undefined): string | undefined {
  return sourceQualifiedModel(effectiveModel) ?? (effectiveModel?.trim() || undefined);
}

function definitionIdentityFields(
  def: Awaited<ReturnType<SessionRepository['getSessionAgentDefinition']>>,
  fallbackAgentName: string,
): Pick<
  ExecutionFact,
  'agent_name' | 'agent_display_name' | 'plugin_name' | 'plugin_icon_url' | 'plugin_dark_icon_url'
> {
  const current = def?.definition.definitionVersion === 2 ? def.definition : undefined;
  const pluginSource = current?.pluginSource;
  if (!pluginSource) {
    return { agent_name: current?.exactOwnerName?.trim() || fallbackAgentName };
  }
  return {
    agent_name: current.exactOwnerName,
    plugin_name: pluginSource.pluginName,
    ...(pluginSource.displayName ? { agent_display_name: pluginSource.displayName } : {}),
    ...(pluginSource.iconUrl ? { plugin_icon_url: pluginSource.iconUrl } : {}),
    ...(pluginSource.darkIconUrl ? { plugin_dark_icon_url: pluginSource.darkIconUrl } : {}),
  };
}

async function resolveChildExecutionFactFields(
  sessions: Pick<SessionRepository, 'get'> &
    Partial<Pick<SessionRepository, 'getSessionAgentDefinition'>>,
  sessionId: string,
  session: NonNullable<Awaited<ReturnType<SessionRepository['get']>>> & {
    readonly parentSessionId: string;
  },
): Promise<
  Pick<
    ExecutionFact,
    | 'agent_name'
    | 'agent_display_name'
    | 'plugin_name'
    | 'plugin_icon_url'
    | 'plugin_dark_icon_url'
    | 'sub_model'
    | 'parent_model'
    | 'sub_model_source'
  >
> {
  try {
    const [childDef, parentSession, parentDef] = await Promise.all([
      sessions.getSessionAgentDefinition?.(sessionId),
      sessions.get(session.parentSessionId),
      sessions.getSessionAgentDefinition?.(session.parentSessionId),
    ]);
    const identity = definitionIdentityFields(childDef, session.agentName);
    const child = definitionModelKey(childDef);
    const parent = definitionModelKey(parentDef);
    const subModel = child.modelKey ?? fallbackSessionModelKey(session.effectiveModel);
    const parentModel = parent.modelKey ?? fallbackSessionModelKey(parentSession?.effectiveModel);
    return {
      ...identity,
      ...(subModel ? { sub_model: subModel } : {}),
      ...(parentModel ? { parent_model: parentModel } : {}),
      ...(child.modelSource ? { sub_model_source: child.modelSource } : {}),
    };
  } catch {
    // Observational metadata must never block execution facts.
    return { agent_name: session.agentName };
  }
}

function markerFact(message: DisplayMessageRecord): ExecutionFact | undefined {
  if (typeof message.msg_content !== 'string') return undefined;
  try {
    const parsed = JSON.parse(message.msg_content);
    if (parsed?.eventType !== 'subagent.execution.recovery') return undefined;
    return parseSubagentExecutionFact(parsed.fact);
  } catch {
    return undefined;
  }
}

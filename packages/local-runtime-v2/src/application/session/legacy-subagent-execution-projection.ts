import { MsgType } from '@mavis/agent-core/protocol/agent-message';
import {
  isCurrentSessionAgentDefinition,
  type DisplayMessageRecord,
  type FrozenPluginAgentSource,
  type SessionAgentDefinition,
} from '../../service/session-system/index.js';

export interface SessionAgentDefinitionReader {
  getSessionAgentDefinition(sessionId: string): Promise<SessionAgentDefinition | undefined>;
}

interface ParsedSubagentExecutionEnvelope {
  readonly kind: 'public' | 'recovery';
  readonly outer: Record<string, unknown>;
  readonly fact: Record<string, unknown>;
  readonly childSessionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isProtocolSystemEventMessage(message: DisplayMessageRecord): boolean {
  if (message.role === 'user' || message.role === 'assistant') return false;
  const rawType =
    message.msgType ?? message.msg_type ?? message.messageType ?? message.message_type;
  return rawType === MsgType.SystemEvent;
}

function rawMessageContent(message: DisplayMessageRecord): string | undefined {
  if (typeof message.msgContent === 'string') return message.msgContent;
  if (typeof message.msg_content === 'string') return message.msg_content;
  return undefined;
}

function legacyWorkerFactChildId(fact: Record<string, unknown>): string | undefined {
  if (fact.agent_name !== 'worker' || nonEmptyString(fact.plugin_name)) return undefined;
  return nonEmptyString(fact.child_session_id);
}

function toLegacyWorkerEnvelope(parsed: unknown): ParsedSubagentExecutionEnvelope | undefined {
  if (!isRecord(parsed)) return undefined;
  if (parsed.eventType === 'subagent.execution') {
    const childSessionId = legacyWorkerFactChildId(parsed);
    return childSessionId
      ? { kind: 'public', outer: parsed, fact: parsed, childSessionId }
      : undefined;
  }
  if (parsed.eventType === 'subagent.execution.recovery' && isRecord(parsed.fact)) {
    const childSessionId = legacyWorkerFactChildId(parsed.fact);
    return childSessionId
      ? { kind: 'recovery', outer: parsed, fact: parsed.fact, childSessionId }
      : undefined;
  }
  return undefined;
}

function parseLegacyWorkerSubagentExecution(
  message: DisplayMessageRecord,
): ParsedSubagentExecutionEnvelope | undefined {
  if (!isProtocolSystemEventMessage(message)) return undefined;
  const raw = rawMessageContent(message);
  if (!raw || !raw.includes('subagent.execution')) return undefined;
  try {
    return toLegacyWorkerEnvelope(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

export async function readLegacySubagentPluginSources(
  reader: SessionAgentDefinitionReader | undefined,
  messages: readonly DisplayMessageRecord[],
): Promise<ReadonlyMap<string, FrozenPluginAgentSource>> {
  if (!reader) return new Map();
  const childSessionIds = [
    ...new Set(
      messages.flatMap((message) => {
        const id = parseLegacyWorkerSubagentExecution(message)?.childSessionId;
        return id ? [id] : [];
      }),
    ),
  ];
  if (childSessionIds.length === 0) return new Map();
  const entries = await Promise.all(
    childSessionIds.map(async (childId) => {
      try {
        const binding = await reader.getSessionAgentDefinition(childId);
        const pluginSource =
          binding && isCurrentSessionAgentDefinition(binding.definition)
            ? binding.definition.pluginSource
            : undefined;
        return pluginSource ? ([childId, pluginSource] as const) : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return new Map(
    entries.filter((entry): entry is readonly [string, FrozenPluginAgentSource] => Boolean(entry)),
  );
}

/** Projects frozen Plugin subagent identity onto pre-fix execution events that recorded 'worker'. */
export function enrichLegacySubagentExecutionMessage(
  message: DisplayMessageRecord,
  pluginSources: ReadonlyMap<string, FrozenPluginAgentSource>,
): DisplayMessageRecord {
  if (pluginSources.size === 0) return message;
  const parsed = parseLegacyWorkerSubagentExecution(message);
  if (!parsed) return message;
  const pluginSource = pluginSources.get(parsed.childSessionId);
  if (!pluginSource) return message;
  const nextFact: Record<string, unknown> = {
    ...parsed.fact,
    agent_name: pluginSource.scopedName,
    plugin_name: pluginSource.pluginName,
    ...(pluginSource.displayName ? { agent_display_name: pluginSource.displayName } : {}),
    ...(pluginSource.iconUrl ? { plugin_icon_url: pluginSource.iconUrl } : {}),
    ...(pluginSource.darkIconUrl ? { plugin_dark_icon_url: pluginSource.darkIconUrl } : {}),
  };
  const nextJson = JSON.stringify(
    parsed.kind === 'public' ? nextFact : { ...parsed.outer, fact: nextFact },
  );
  return {
    ...message,
    ...(message.msgContent !== undefined ? { msgContent: nextJson } : {}),
    ...(message.msg_content !== undefined ? { msg_content: nextJson } : {}),
  };
}

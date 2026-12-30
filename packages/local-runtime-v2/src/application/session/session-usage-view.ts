import type { SessionTokenUsageRowView } from '@mavis/protocol/local';
import type { SessionUsageRow } from '../../service/session-system/index.js';

export function toUsageView(row: SessionUsageRow): SessionTokenUsageRowView {
  return {
    id: row.id,
    sessionId: row.sessionId,
    agentName: row.agentName,
    frameworkType: row.frameworkType,
    ...(row.turnId ? { turnId: row.turnId } : {}),
    ...(row.model ? { model: row.model } : {}),
    ts: row.ts,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    ...(row.costUsd !== null ? { costUsd: row.costUsd } : {}),
    ...(row.raw !== null ? { rawJson: row.raw } : {}),
  };
}

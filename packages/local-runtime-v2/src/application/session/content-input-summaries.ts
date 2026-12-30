import type {
  ListSessionInputSummariesReq,
  ListSessionInputSummariesResp,
} from '@mavis/protocol/local';

import {
  SessionInputSummaryServiceError,
  type SessionInputSummary,
  type SessionInputSummaryService,
} from '../../service/session-system/index.js';
import { inputSummaryApplicationError } from './content-errors.js';
import { trackInputSummaryRead, type ApplicationMetricsClient } from './metrics.js';
import { toDriveNode } from './session-file-drive-projection.js';

function resolveWireAssistantResponse(
  summary: Pick<SessionInputSummary, 'assistantResponse' | 'turnEndAssistant'>,
  anchorAtTurnEnd: boolean,
) {
  if (!anchorAtTurnEnd || !summary.turnEndAssistant) return summary.assistantResponse;
  const contentHead = summary.assistantResponse?.contentHead;
  return {
    msgId: summary.turnEndAssistant.msgId,
    timestamp: summary.turnEndAssistant.timestamp,
    ...(contentHead ? { contentHead } : {}),
  };
}

export async function executeListSessionInputSummaries(
  deps: {
    readonly inputSummaries: Pick<SessionInputSummaryService, 'list'>;
    readonly metrics?: ApplicationMetricsClient;
    readonly nowMs?: () => number;
  },
  request: ListSessionInputSummariesReq,
  options?: { readonly anchorAtTurnEnd?: boolean },
): Promise<ListSessionInputSummariesResp> {
  try {
    const page = await trackInputSummaryRead(deps.metrics, deps.nowMs, (onTelemetry) =>
      deps.inputSummaries.list({
        sessionId: request.id,
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.before !== undefined ? { before: request.before } : {}),
        onTelemetry,
      }),
    );
    const anchorAtTurnEnd = options?.anchorAtTurnEnd === true;
    return {
      summaries: page.summaries.map((summary) => {
        const assistantResponse = resolveWireAssistantResponse(summary, anchorAtTurnEnd);
        return {
          userInput: summary.userInput,
          ...(assistantResponse ? { assistantResponse } : {}),
          ...(summary.artifacts.length > 0
            ? { artifacts: summary.artifacts.map((file) => toDriveNode(request.id, file)) }
            : {}),
          fileChangeCount: summary.fileChangeCount,
        };
      }),
      total: page.total,
      hasMore: page.hasMore,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  } catch (error) {
    if (error instanceof SessionInputSummaryServiceError) {
      throw inputSummaryApplicationError(error);
    }
    throw error;
  }
}

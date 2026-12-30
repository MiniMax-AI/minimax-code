import { type LocalWebSearchAdapter, type WebSearchInput } from '@mavis/agent-tools/desktop';
import {
  callMatrixTool,
  MATRIX_TOOL_PATHS,
  MATRIX_TOOL_TIMEOUTS,
  type MatrixToolContext,
  type MatrixToolLogger,
} from '@mavis/agent-tools/desktop';
import type { ToolResult } from '@mavis/agent-core/tools';

import { LocalMatrixClient } from '../matrix/index.js';
import type { LocalWebSearchClientOptions } from './contracts.js';

export type { LocalWebSearchClientOptions } from './contracts.js';
/** @internal Exported only for focused tests. */
export const LOCAL_WEB_SEARCH_TIMEOUT_MS = MATRIX_TOOL_TIMEOUTS.web_search;

export class LocalWebSearchClient implements LocalWebSearchAdapter {
  private readonly client: LocalMatrixClient;
  private readonly matrixLogger: MatrixToolLogger | undefined;

  constructor(options: LocalWebSearchClientOptions = {}) {
    const { matrixLogger, ...clientOptions } = options;
    this.client = new LocalMatrixClient(clientOptions);
    this.matrixLogger = matrixLogger;
  }

  search(ctx: MatrixToolContext, input: WebSearchInput, signal?: AbortSignal): Promise<ToolResult> {
    return callMatrixTool({
      toolName: 'web_search',
      path: MATRIX_TOOL_PATHS.web_search,
      input,
      ctx:
        this.matrixLogger && !ctx.matrixLogger ? { ...ctx, matrixLogger: this.matrixLogger } : ctx,
      archonServer: this.client,
      ...(signal ? { signal } : {}),
    });
  }
}

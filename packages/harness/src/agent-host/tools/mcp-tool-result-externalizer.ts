import { TOOL_RESULT_COMPACTION_DEFAULTS } from '@mavis/config';

import {
  McpToolResultHistoryExternalizer,
  type McpToolResultHistoryExternalizerOptions,
} from '../execution/mcp-tool-result-history-externalizer.js';

/** MCP History externalizer whose fallback threshold is the product default. */
export function createMcpToolResultHistoryExternalizer(
  options: Omit<McpToolResultHistoryExternalizerOptions, 'maxInlineBytes'>,
): McpToolResultHistoryExternalizer {
  return new McpToolResultHistoryExternalizer({
    maxInlineBytes: TOOL_RESULT_COMPACTION_DEFAULTS.mcpDetailsMaxInlineKiB * 1_024,
    ...options,
  });
}

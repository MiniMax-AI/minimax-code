import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpAuthRequiredListener, McpRequestAuthorizer } from '../auth.js';
import type { TransportConfig } from '../types.js';
import { createHttpTransport } from './http.js';
import { limitMcpResults } from './message-limits.js';
import type { StandaloneSseOriginLimiter } from './standalone-sse-limiter.js';
import { createStdioTransport } from './stdio.js';

export interface McpTransportFactoryOptions {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** http/sse only; ignored for stdio (stdio servers take credentials from env). */
  authorizer?: McpRequestAuthorizer;
  onAuthRequired?: McpAuthRequiredListener;
  /** http only; ignored for stdio and legacy sse. */
  standaloneSseLimiter?: StandaloneSseOriginLimiter;
}

export function createTransport(
  config: TransportConfig,
  options?: McpTransportFactoryOptions,
): Transport {
  switch (config.type) {
    case 'stdio':
      return limitMcpResults(createStdioTransport(config, { env: options?.env }));
    case 'http':
    case 'sse':
      return limitMcpResults(
        createHttpTransport(config, {
          headers: options?.headers,
          fetchImpl: options?.fetchImpl,
          authorizer: options?.authorizer,
          onAuthRequired: options?.onAuthRequired,
          standaloneSseLimiter: options?.standaloneSseLimiter,
        }),
      );
  }
}

import { getRuntimeRegion } from '@mavis/config';

import type { LocalRuntimeConfig } from '../contracts.js';

export { minimaxApiModels } from '@mavis/config';

export const MINIMAX_API_FORMAT = 'anthropic-messages';
const MESSAGES_PATH = MINIMAX_API_FORMAT.split('-')[0];
export const MINIMAX_API_DEFAULT_BASE_URL =
  getRuntimeRegion() === 'cn'
    ? `https://api.minimaxi.com/${MESSAGES_PATH}`
    : `https://api.minimax.io/${MESSAGES_PATH}`;
export const MINIMAX_API_PROVIDER_NAME = 'MiniMax API';

export function minimaxApiBaseUrl(config: LocalRuntimeConfig): string {
  return config.minimax_api?.baseURL?.trim() || MINIMAX_API_DEFAULT_BASE_URL;
}

const MINIMAX_API_ORIGINS = new Set([
  'https://api.minimax.cn',
  'https://api.minimaxi.com',
  'https://api.minimax.io',
  'https://api-us.minimax.io',
]);

/** The resolver already normalizes full SDK endpoints to their protocol base URL. */
export function isMiniMaxApiEndpoint(api: string, baseUrl: string): boolean {
  if (!URL.canParse(baseUrl)) return false;
  const url = new URL(baseUrl);
  if (
    !MINIMAX_API_ORIGINS.has(url.origin) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return false;
  if (api === MINIMAX_API_FORMAT) return url.pathname === `/${MESSAGES_PATH}`;
  return (api === 'openai-completions' || api === 'openai-responses') && url.pathname === '/v1';
}

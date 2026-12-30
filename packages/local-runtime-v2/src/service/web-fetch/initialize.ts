import type { LocalWebFetchClientOptions } from './contracts.js';
import { LocalWebFetchClient } from './local-web-fetch-client.js';

export function initializeWebFetch(options: LocalWebFetchClientOptions = {}): LocalWebFetchClient {
  return new LocalWebFetchClient(options);
}

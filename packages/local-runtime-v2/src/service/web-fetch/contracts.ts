import type { IntranetGuard } from './routing/intranet-guard.js';

export interface LocalWebFetchClientOptions {
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  /** Learned intranet hosts of the active profile, used by the default redirect guard. */
  isLearnedIntranetHost?: (host: string) => boolean;
  /** Test/custom override for the redirect-chain classifier. */
  guard?: IntranetGuard;
}

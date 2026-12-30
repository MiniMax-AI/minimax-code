import type { AccountHoldSender } from '../account-hold/index.js';
import type { LocalRuntimeAuthContext } from '../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../infra/config/routing-headers.js';
import type { LocalMatrixClientOptions } from './contracts.js';
import { LocalMatrixClient } from './local-matrix-client.js';

export interface LocalMatrixHttpClientInput {
  readonly baseUrl?: string;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  readonly routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  readonly fetchImpl?: LocalMatrixClientOptions['fetchImpl'];
  readonly accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
}

/**
 * Builds the managed Matrix gateway client behind the local-runtime Matrix
 * HTTP helper routes. Auth is read once per request so a re-login between
 * calls is honoured; routing context stays a getter for the same reason.
 */
export function initializeLocalMatrixHttpClient(
  input: LocalMatrixHttpClientInput,
): LocalMatrixClient {
  return new LocalMatrixClient({
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.authContextGetter ? { authContext: input.authContextGetter() } : {}),
    routingContextGetter: input.routingContextGetter,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.accountHoldReporter ? { accountHoldReporter: input.accountHoldReporter } : {}),
  });
}

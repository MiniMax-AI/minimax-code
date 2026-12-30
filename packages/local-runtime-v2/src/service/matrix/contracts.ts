import type { DesktopMatrixClientOptions } from '@mavis/agent-tools/desktop';

import type { AccountHoldSender } from '../account-hold/index.js';

import type { LocalRuntimeAuthContext } from '../model-system/index.js';
import type { LocalRuntimeRoutingContext } from '../../infra/config/routing-headers.js';

export interface LocalMatrixClientOptions extends Omit<
  DesktopMatrixClientOptions,
  'authContext' | 'authContextGetter' | 'endpoint'
> {
  authContext?: LocalRuntimeAuthContext;
  /** Live host auth read per request; preferred over the `authContext` snapshot. */
  authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /**
   * Host recovery for a rejected access token. Together with `authContextGetter` it turns on
   * one retry after a 401; callers that run their own recovery (website deploy) omit it.
   */
  authContextInvalidator?: (
    rejectedAccessToken?: string,
    loginEpoch?: string,
  ) => void | Promise<void>;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  /**
   * Passive account-hold reporting: handed the raw gateway body of every answer
   * so the account-hold service can recognise a rejection and record the window
   * without a status request. Absent leaves today's behaviour unchanged.
   */
  accountHoldReporter?: (body: unknown, sender?: AccountHoldSender) => void;
}

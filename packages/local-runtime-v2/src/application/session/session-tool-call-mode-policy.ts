import { resolveEffectivePtc, type PtcConfigView } from '@mavis/config';

import type { SessionToolCallModePolicy } from '../../service/session-system/index.js';
import type { RuntimePtcDefault } from './ptc-default-state.js';

/**
 * `beta.ptc` from the same config the Turn builder reads (Desktop and TUI alike), resolved with
 * the build facts `getConfig()` uses: an unset value follows the build default (on outside the
 * public production build) and an explicit value always wins. The Session system reads it only
 * when a Session is created or has just compacted.
 */
export function createSessionToolCallModePolicy(
  config: () => PtcConfigView,
  logger?: SessionToolCallModePolicy['logger'],
  options: {
    readonly ptcDefault?: RuntimePtcDefault;
    readonly metrics?: SessionToolCallModePolicy['metrics'];
  } = {},
): SessionToolCallModePolicy {
  const { ptcDefault, metrics } = options;
  return {
    current: () => {
      ptcDefault?.retryCohortWrite();
      return resolveEffectivePtc(config());
    },
    ...(logger ? { logger } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

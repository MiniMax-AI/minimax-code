import { resolveEffectivePtc, type PtcConfigView } from '@mavis/config';

import type { SessionToolCallModePolicy } from '../../service/session-system/index.js';

/**
 * `beta.ptc` from the same config the Turn builder reads (Desktop and TUI alike), resolved with
 * the build facts `getConfig()` uses: an unset value follows the build or surface default and an
 * explicit value always wins. The Session system reads it only when a Session is created or has
 * just compacted.
 */
export function createSessionToolCallModePolicy(
  config: () => PtcConfigView,
  logger?: SessionToolCallModePolicy['logger'],
  options: {
    readonly metrics?: SessionToolCallModePolicy['metrics'];
  } = {},
): SessionToolCallModePolicy {
  const { metrics } = options;
  return {
    current: () => resolveEffectivePtc(config()),
    ...(logger ? { logger } : {}),
    ...(metrics ? { metrics } : {}),
  };
}

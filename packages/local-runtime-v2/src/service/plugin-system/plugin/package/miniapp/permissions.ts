import {
  MINIAPP_SWITCH_BY_CAPABILITY,
  miniAppPermissionId,
  type MiniAppPermissionId,
} from '@mavis/shared/miniapp-surface';

import type { MiniAppContribution } from '../types.js';

/** Switchable permissions the validated manifest declares, without installed authorization state. */
export function declaredMiniAppPermissions(
  miniapp: MiniAppContribution,
): readonly MiniAppPermissionId[] {
  return [
    ...(miniapp.hostConnectorAccess?.providers ?? []).map((provider) =>
      miniAppPermissionId('connector', provider),
    ),
    // The policy stores capabilities (`agent.run`, `session.read`); the panel switches their ids.
    ...(miniapp.agentAccess ?? []).map(
      (capability) => MINIAPP_SWITCH_BY_CAPABILITY[capability] as MiniAppPermissionId,
    ),
    ...(miniapp.toolAccess?.includes('call') ? [miniAppPermissionId('tool', 'call')] : []),
    ...(miniapp.deviceAccess ?? []).map((item) => miniAppPermissionId('device', item)),
    ...(miniapp.hostAccess ?? []).map((item) => miniAppPermissionId('host', item)),
  ];
}

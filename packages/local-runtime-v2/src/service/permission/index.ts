export * from './contracts.js';
export * from './initialize.js';

export { readLocalPermissionMode } from './request-contracts.js';
export {
  emitPermissionCheckMetric,
  emitPermissionModeChangeMetric,
  type PermissionDecisionSource,
} from './approval/permission-metrics.js';
export { engineDecisionSource } from './decision/decision-attribution.js';
export { replyLocalPermissionRequests } from './approval/permissions.js';
export type { LocalPermissionDecision } from './request-contracts.js';
export { serializePermissionRequest } from './request-contracts.js';
export type { LocalPermissionRouteContext } from './approval/permissions.js';

export { buildLocalPermissionRuleContents } from './host-rules.js';
export {
  createProtectedRootDecisions,
  type RuntimeProtectedRoot,
} from './protected-roots/protected-roots.js';
export {
  CREDENTIAL_STATE_NAMES,
  findProtectedDestinationDenial,
  liveRuntimeStateProtectedRoots,
} from './protected-roots/runtime-state.js';
export { canonicalPath, isInside } from './protected-roots/canonical-paths.js';

export { LocalPermissionApprovalService } from './approval.service.js';
export { LocalPermissionRuleStore } from './rules/rules.js';
export { matchesPermissionPathPattern } from './rules/rule-match.js';
export { abortLocalPermissionRequests } from './approval/permissions.js';
export { routeLocalPermissionApi } from './approval/permissions.js';
export { buildPermissionModeOptionsResponse } from './permission-mode-mapping.js';
export { isLocalPermissionModeString } from './permission-mode-mapping.js';
export { normalizePermissionModeConfigBody } from './permission-mode-mapping.js';
export { applyPermissionReplyFromChannel } from './reply.js';
export { buildPermissionToolDescription } from './approval/permission-request-helpers.js';
export { requestLocalPermissionApproval } from './approval/permissions.js';
export { buildLocalHostTrashRuntime } from './host-trash-runtime.js';

export {
  buildChannelPermissionOrigin,
  type ChannelPermissionOutboundPort,
} from './request-contracts.js';

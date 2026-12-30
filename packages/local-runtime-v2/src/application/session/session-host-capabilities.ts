/**
 * Application-facing name for the narrow Session Scope-A compatibility contract.
 * The contract itself remains in the compat leaf so runtime composition keeps the
 * approved dependency direction and no second structural copy can drift.
 */
export type {
  V1SessionAssetResolution,
  V1SessionCompatibility,
} from '../../compat/v1/session.js';

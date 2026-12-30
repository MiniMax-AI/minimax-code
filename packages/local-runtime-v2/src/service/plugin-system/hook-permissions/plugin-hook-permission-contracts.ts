import type {
  PluginHookPermissionUpdateMode,
  PluginHookPermissionRuleValue,
} from '@mavis/permission';

export type {
  PluginHookPermissionUpdate,
  PluginHookPermissionRuleValue,
  LocalPluginHookEffectivePermissions,
  LocalPluginHookPermissionMutationInput,
} from '@mavis/permission';

export const PLUGIN_HOOK_PERMISSION_STORE_VERSION = 1;

type PersistablePluginHookPermissionMode = Exclude<
  PluginHookPermissionUpdateMode,
  'plan' | 'bypassPermissions'
>;

export interface PluginHookPermissionScopeState {
  readonly rules: {
    readonly allow: readonly PluginHookPermissionRuleValue[];
    readonly deny: readonly PluginHookPermissionRuleValue[];
    readonly ask: readonly PluginHookPermissionRuleValue[];
  };
  readonly directories: readonly string[];
  readonly mode?: PersistablePluginHookPermissionMode | 'bypassPermissions';
}

export interface PluginHookWorkspacePermissionScope {
  readonly workspace: string;
  readonly state: PluginHookPermissionScopeState;
}

export interface PersistedPluginHookPermissionState {
  readonly version: typeof PLUGIN_HOOK_PERMISSION_STORE_VERSION;
  readonly user: PluginHookPermissionScopeState;
  readonly projects: Readonly<Record<string, PluginHookWorkspacePermissionScope>>;
  readonly locals: Readonly<Record<string, PluginHookWorkspacePermissionScope>>;
}

export class LocalPluginHookPermissionMutationError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_UPDATE' | 'UNSUPPORTED_MODE' | 'STORE_CORRUPT' | 'STORE_WRITE_FAILED',
  ) {
    super(message);
    this.name = 'LocalPluginHookPermissionMutationError';
  }
}

export interface LocalPluginHookPermissionStoreOptions {
  readonly dataDir: string;
  /** Test seam: production uses one fsync + atomic rename. */
  readonly writeAtomic?: (path: string, content: string) => Promise<void>;
}

import type { PluginHookCommandHandler } from '@mavis/plugin-hooks';

export type HookConfigScope = 'user' | 'project';

/** One command handler as written by the settings page. */
export interface HookDefinition {
  readonly event: string;
  readonly matcher?: string;
  readonly command: string;
  readonly commandWindows?: string;
  readonly timeoutSeconds?: number;
  /** Display label; not part of the hook id. */
  readonly name?: string;
}

export interface HookScopeRef {
  readonly scope: HookConfigScope;
  /** Required for project scope; any checkout of the project. */
  readonly projectDir?: string;
}

export interface HookEntryView {
  readonly hookId: string;
  readonly source: HookConfigScope;
  readonly definition: HookDefinition;
  readonly enabled: boolean;
  /** Runtime Hook diagnostic code; entries with an error never run. */
  readonly errorCode?: string;
}

interface HookScopeView {
  readonly scope: HookConfigScope;
  readonly projectDir?: string;
  readonly configPath: string;
  readonly exists: boolean;
  /** sha256 of the config file bytes; empty when the file does not exist. */
  readonly revision: string;
  readonly enabled: boolean;
  readonly errorCode?: HookConfigFileErrorCode;
  readonly errorMessage?: string;
}

export interface HookListView {
  readonly config: HookScopeView;
  readonly hooks: readonly HookEntryView[];
}

type HookConfigFileErrorCode = 'LOCAL_HOOK_CONFIG_INVALID';

export type HookConfigErrorCode =
  | 'LOCAL_HOOK_SCOPE_INVALID'
  | 'LOCAL_HOOK_PROJECT_DIR_INVALID'
  | 'LOCAL_HOOK_DEFINITION_INVALID'
  | 'LOCAL_HOOK_NOT_FOUND'
  | 'LOCAL_HOOK_CONFIG_CONFLICT'
  | HookConfigFileErrorCode
  | 'LOCAL_HOOK_LIMIT_EXCEEDED';

export interface HookConfigManagement {
  list(ref: HookScopeRef): Promise<HookListView>;
  create(
    ref: HookScopeRef,
    expectedRevision: string,
    definition: HookDefinition,
  ): Promise<HookListView & { readonly hookId: string }>;
  update(
    ref: HookScopeRef,
    hookId: string,
    expectedRevision: string,
    definition: HookDefinition,
  ): Promise<HookListView & { readonly hookId: string }>;
  delete(ref: HookScopeRef, hookId: string, expectedRevision: string): Promise<HookListView>;
  setHookEnabled(
    ref: HookScopeRef,
    hookId: string,
    enabled: boolean,
    expectedRevision?: string,
  ): Promise<HookListView>;
  setScopeEnabled(
    ref: HookScopeRef,
    enabled: boolean,
    expectedRevision?: string,
  ): Promise<HookListView>;
}

/** Per-turn loader consumed by the Agent host before execution. */
export interface TurnConfigHookSource {
  load(input: {
    readonly workspaceDir: string;
    readonly parentRepoDir?: string;
    readonly isDefaultWorkspace?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<readonly PluginHookCommandHandler[]>;
  /** Owner names of config hooks that were effective when last loaded or edited. */
  enabledOwnerNames(): ReadonlySet<string>;
}

export interface HookConfigLogger {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export interface HookConfigServiceOptions {
  readonly dataDir: string;
  readonly logger?: HookConfigLogger;
  readonly nowMs?: () => number;
}

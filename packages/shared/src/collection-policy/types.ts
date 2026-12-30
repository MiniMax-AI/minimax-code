/**
 * Remote-tunable collection policy for automatic desktop/cloud metadata capture.
 *
 * The policy is a plain, JSON-serialisable, deny-only document. It can narrow what automatic
 * collection reports, never widen it: the collectors keep their own hard safety baseline
 * (excluded directory names, "inventory PATH filenames but never execute them", no file
 * contents) regardless of what the policy says.
 *
 * Field names use the same snake_case spelling as the Apollo document so there is exactly one
 * vocabulary between remote config, the parser and the collected payload.
 */

export const COLLECTION_POLICY_SCHEMA_VERSION = 1;

/** Apollo `plg-yingshi` / `web_config` key carrying the raw policy document. */
export const COLLECTION_POLICY_APOLLO_KEY = 'agent_desktop_collection_policy';

export interface CollectionPolicyWorkspaceRules {
  /**
   * Case-insensitive deny globs applied to workspace-relative paths, with `rg --iglob=!<glob>`
   * semantics: a pattern without `/` matches any path segment at any depth, a pattern with `/`
   * matches the whole relative path, and a `.../**` pattern also excludes the directory itself
   * so the scanner can prune the subtree instead of walking it.
   */
  readonly exclude_globs: readonly string[];
}

export interface CollectionPolicyPathCommandRules {
  /** Lowercase extensions (with leading dot) that are never command candidates. */
  readonly exclude_extensions: readonly string[];
  /** Deny globs matched against the raw PATH file name (no `/` allowed). */
  readonly exclude_name_globs: readonly string[];
  /** Maximum number of retained commands, applied after filtering and de-duplication. */
  readonly max_commands: number;
  /** Maximum approximate JSON byte size of the retained command list. */
  readonly max_bytes: number;
}

export interface CollectionPolicyEnvironmentRules {
  /**
   * Environment variable names that must not be read. Only the fixed set of variables the
   * collector already reads can be denied; nothing here can make it read more.
   */
  readonly exclude_keys: readonly string[];
}

export interface CollectionPolicyMetadataRules {
  /**
   * Dotted meta-info field paths that must be omitted from the payload. Only known field paths
   * are accepted; excluding a parent omits its whole subtree. Schema, runtime identity and
   * collection bookkeeping fields can never be excluded.
   */
  readonly exclude_fields: readonly string[];
}

export interface CollectionPolicy {
  readonly schema_version: typeof COLLECTION_POLICY_SCHEMA_VERSION;
  readonly workspace: CollectionPolicyWorkspaceRules;
  readonly path_commands: CollectionPolicyPathCommandRules;
  readonly environment: CollectionPolicyEnvironmentRules;
  readonly metadata: CollectionPolicyMetadataRules;
}

export interface CollectionPolicyMatcher {
  /** Deterministic SHA-256 of the canonical policy document. */
  readonly version: string;
  /**
   * Deterministic SHA-256 of the workspace domain only, so workspace consumers do not rebuild
   * their state when an unrelated PATH limit changes.
   */
  readonly workspaceVersion: string;
  /** True when the workspace-relative path (file or directory) must not be collected. */
  excludesWorkspacePath(path: string): boolean;
  /** True when the environment variable must not be read. */
  excludesEnvironmentKey(key: string): boolean;
  /** True when the dotted meta-info field path (or an ancestor of it) must be omitted. */
  excludesMetadataField(field: string): boolean;
  /** True when the raw PATH file name is noise rather than a user-facing command. */
  excludesPathCommand(filename: string): boolean;
}

export type CollectionPhase = 'workspace' | 'path' | 'git' | 'total';

export type CollectionOutcome = 'success' | 'error' | 'skipped';

export type CollectionLimitReason =
  | 'policy'
  | 'count_limit'
  | 'byte_limit'
  | 'directory_limit'
  | 'scan_limit'
  | 'unavailable';

/**
 * Fixed-shape, non-sensitive observation of one collection phase. Only these numeric/enum fields
 * are allowed: never a path, command name, environment value or raw error text. Observers are
 * best-effort listeners — throwing from one cannot change what is collected.
 */
export interface CollectionObservation {
  readonly phase: CollectionPhase;
  readonly outcome: CollectionOutcome;
  /** Wall-clock duration of the phase in whole milliseconds. */
  readonly durationMs: number;
  /** Process CPU time consumed during the phase, whole milliseconds. */
  readonly cpuTimeMs?: number;
  /** Process RSS delta across the phase; may be negative when memory was released. */
  readonly rssDeltaBytes?: number;
  /** Items observed before filtering. */
  readonly rawCount?: number;
  /** Items dropped by the policy or by the built-in noise baseline. */
  readonly filteredCount?: number;
  /** Items present in the emitted result. */
  readonly retainedCount?: number;
  /** Approximate JSON byte size of the emitted result. */
  readonly outputBytes?: number;
  /** True when a limit dropped items that would otherwise have been retained. */
  readonly truncated?: boolean;
  /** True when the phase observed every candidate instead of stopping at a scan limit. */
  readonly scanComplete?: boolean;
  readonly reason?: CollectionLimitReason;
}

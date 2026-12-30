export const SkillScope = {
  AGENT: 1,
  GLOBAL: 2,
} as const;

export type SkillScope = (typeof SkillScope)[keyof typeof SkillScope];

export const SkillSourceType = {
  MINIMAX_OFFICIAL: 1,
  USER_CONTRIBUTION: 2,
} as const;

export type SkillSourceType =
  (typeof SkillSourceType)[keyof typeof SkillSourceType];

export interface CreatorInfo {
  userId?: string;
  userName?: string;
  avatarUrl?: string;
}

export interface SkillFileInfo {
  name: string;
  path: string;
  isDir?: boolean;
}

export interface SkillInfo {
  name: string;
  displayName?: string;
  description?: string;
  displayDescription?: string;
  scope?: SkillScope;
  sourceType?: SkillSourceType;
  agentName?: string;
  url?: string;
  id?: number;
  createdAt?: number;
  updatedAt?: number;
  creatorInfo?: CreatorInfo;
  locationUri?: string;
  displayNames?: Record<string, string>;
  descriptions?: Record<string, string>;
  sourceKind?: string;
  enabled?: boolean;
  publisherSourceType?: SkillSourceType;
  shareable?: boolean;
}

/** Narrow observational capability shared by the migrating Skill consumers. */
export interface SkillTelemetryHost {
  metrics?: { incr(name: string, tags?: Record<string, string>): void };
  emitBusEvent?: (type: string, payload: Record<string, unknown>) => void;
}

export interface InstalledSkillHubMetadata {
  displayName?: string;
  creatorInfo?: CreatorInfo;
  publisherSourceType?: SkillSourceType;
}

export interface LocalSkillsCatalogEntry {
  name: string;
  description: string;
  builtin: boolean;
}

export interface LocalSkillListInput {
  limit?: number;
  cursor?: string;
  scope?: number | string;
  sourceType?: number | string;
  keyword?: string;
  excludeBuiltin?: boolean;
  /** Include shadowed copies sharing a name across scopes (e.g. project + global). */
  includeShadowed?: boolean;
  agentName?: string;
  /** Canonical-first family roots used for read-through compatibility. */
  compatibleAgentNames?: readonly string[];
  /** Exclude unavailable private roots; verified same-instance resources remain optional. */
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  /** Frozen builtin agent config skips live agent resolution. */
  skipAgentResolution?: boolean;
  workspaceDir?: string;
  /** Effective runtime feature flags used to hide unavailable gated skills. */
  betaFlags?: Readonly<Record<string, boolean | undefined>>;
  injectableBuiltinSkillNames?: ReadonlySet<string>;
  /** False when the resolved owner is a manual Agent occupying a reserved canonical name. */
  trustedBuiltin?: boolean;
}

export interface LocalSkillRuntimeListInput {
  agentName?: string;
  compatibleAgentNames?: readonly string[];
  /** Exclude unavailable private roots; verified same-instance resources remain optional. */
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  workspaceDir?: string;
  betaFlags?: Readonly<Record<string, boolean | undefined>>;
  injectableBuiltinSkillNames?: ReadonlySet<string>;
  /** Canonical standalone selector, already normalized by the service boundary. */
  allowedSkillNames?: ReadonlySet<string>;
  /** Split-bucket selector for Agent/global/workspace extension Skills. */
  allowedExtensionSkillNames?: ReadonlySet<string>;
  trustedBuiltin?: boolean;
}

export interface LocalSkillRequestInput {
  skillName: string;
  locationUri?: string;
  agentName?: string;
  compatibleAgentNames?: readonly string[];
  /** Exclude unavailable private roots; verified same-instance resources remain optional. */
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  /** Frozen builtin agent config skips live agent resolution. */
  skipAgentResolution?: boolean;
  workspaceDir?: string;
  resourceAmbiguityTelemetry?: SkillTelemetryHost;
}

export interface LocalSkillFileRequestInput extends LocalSkillRequestInput {
  path: string;
}

export interface LocalRegistrySkillReadResult {
  content: string;
  locationUri: string;
  sourceKind: 'project' | 'workspace' | 'agent' | 'global' | 'user' | 'builtin';
}

export interface LocalSkillRegistryProvider {
  listSkills(
    input: LocalSkillListInput,
    installedHubMetadataByLocationUri?: ReadonlyMap<string, InstalledSkillHubMetadata>,
  ): Promise<{
    skills: SkillInfo[];
    hasMore: boolean;
    nextCursor?: string;
  }>;
  listRuntimeSkills(input?: LocalSkillRuntimeListInput): Promise<{
    skills: SkillInfo[];
    refreshedAt: number;
  }>;
  /** The entries `<available_skills>` would list for this scope; the window owner renders them. */
  listCatalogEntries(input?: LocalSkillRuntimeListInput): Promise<LocalSkillsCatalogEntry[]>;
  readSkillByName(
    name: string,
    options?: {
      agentName?: string;
      compatibleAgentNames?: readonly string[];
      /** Exclude unavailable private roots; verified same-instance resources remain optional. */
      excludeAgentResources?: boolean;
      expectedAgentInstanceId?: string;
      workspaceDir?: string;
      betaFlags?: Readonly<Record<string, boolean | undefined>>;
      injectableBuiltinSkillNames?: ReadonlySet<string>;
      allowedSkillNames?: ReadonlySet<string>;
      allowedExtensionSkillNames?: ReadonlySet<string>;
      trustedBuiltin?: boolean;
      resourceAmbiguityTelemetry?: SkillTelemetryHost;
    },
  ): Promise<LocalRegistrySkillReadResult | undefined>;
  getSkillDetail(
    input: LocalSkillRequestInput,
    options?: { includeBody?: boolean },
  ): Promise<{ skill: SkillInfo; content?: string } | undefined>;
  listSkillFiles(input: LocalSkillRequestInput): Promise<SkillFileInfo[] | undefined>;
  readSkillFile(input: LocalSkillFileRequestInput): Promise<string | undefined>;
  deleteSkill(
    input: LocalSkillRequestInput,
  ): Promise<{ ok: true; name: string } | 'protected' | undefined>;
  setSkillEnabled(
    input: LocalSkillRequestInput,
    enabled: boolean,
  ): Promise<{ ok: true; name: string; enabled: boolean; locationUri?: string } | undefined>;
  refresh(input?: { agentName?: string; workspaceDir?: string }): Promise<void>;
}

export type LocalSkillRegistryDiagnosticEvent =
  | {
      type: 'skill_registry_lru_close_begin';
      registryCacheCount: number;
    }
  | {
      type: 'skill_registry_lru_close_end';
      registryCacheCount: number;
      durationMs: number;
    };

export type LocalSkillRegistryDiagnosticSink = (event: LocalSkillRegistryDiagnosticEvent) => void;

export interface LocalSkillEnabledStatePort {
  getDisabledLocationUris(): Promise<ReadonlySet<string>>;
  setEnabled(locationUri: string, enabled: boolean): Promise<void>;
  forget(locationUri: string): Promise<void>;
}

export interface LocalRuntimeSkillScope {
  agentName?: string;
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  /** Use the frozen scope without resolving the current Agent configuration. */
  skipAgentResolution?: boolean;
  workspaceDir?: string;
  /** Undefined keeps every Builtin Skill; [] selects none. Extension skills are unaffected. */
  builtinSkillNames?: readonly string[];
  /** Agent canonical selector for every discovered standalone Skill; undefined inherits, [] closes it. */
  allowedSkillNames?: readonly string[];
  /** Agent canonical selector for extension standalone Skills. */
  allowedExtensionSkillNames?: readonly string[];
  /** Frozen Computer Use capability for this Turn. */
  computerUseActive?: boolean;
}

export class LocalSkillResolutionError extends Error {
  constructor(
    readonly status: 400 | 409,
    message: string,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'LocalSkillResolutionError';
  }
}

export interface RuntimeSkillCapability {
  readonly registry: LocalSkillRegistryProvider;
  /** Temporary MR-04 management bridge. Accepted work retains access through shutdown. */
  withRegistry<T>(action: (lease: SkillRegistryLease) => Promise<T>): Promise<T>;
  resolveBuiltinSkillNames(policy: RuntimeSkillPolicy, gates: RuntimeSkillGates): string[];
  readNativeSkill(input: NativeSkillReadInput): Promise<NativeSkillReadResult | undefined>;
  listHostedRuntimeSkills(
    scope: HostedRuntimeSkillScope,
    context: HostedRuntimeSkillContext,
  ): Promise<{ skills: SkillInfo[]; refreshedAt: number }>;
  listHostedCatalogEntries(
    scope: HostedRuntimeSkillScope,
    context: HostedRuntimeSkillContext,
  ): Promise<LocalSkillsCatalogEntry[]>;
  listRuntimeSkills(
    scope?: LocalRuntimeSkillScope,
  ): Promise<{ skills: SkillInfo[]; refreshedAt: number }>;
  listCatalogEntries(scope?: LocalRuntimeSkillScope): Promise<LocalSkillsCatalogEntry[]>;
  readSkillByName(
    name: string,
    scope?: LocalRuntimeSkillScope,
  ): Promise<LocalRegistrySkillReadResult | undefined>;
  setSkillEnabled(
    input: LocalSkillRequestInput,
    enabled: boolean,
  ): Promise<{ ok: true; name: string; enabled: boolean; locationUri?: string } | undefined>;
  hasBuiltinSkill(name: string, agentName?: string): Promise<boolean>;
  onDidChangeRuntimeSkills(listener: () => void): () => void;
  notifyRuntimeSkillsChanged(): void;
}

export interface LocalBuiltinSkillInfo {
  name: string;
  description: string;
  display_name?: string;
  scope: number;
  location: string;
  source_type: number;
  source_kind: string;
  requires_beta?: string;
  agent_name?: string;
}

/** Host facts for feature-owned Skill selection; no runtime or Config dependency. */
export interface RuntimeSkillPolicy {
  tools?: readonly string[];
  skills?: readonly string[];
  features: { mavis: boolean; delegation: boolean; webSearch: boolean };
}
export interface RuntimeSkillGates {
  computerUseActive?: boolean;
  resumeCodexAvailable?: boolean;
  miniappAvailable?: boolean;
  /** Desktop plugin discovery tools are exposed for this local conversation turn. */
  pluginRecommendationAvailable?: boolean;
  /** The desktop sidebar management tools are exposed for this local conversation turn. */
  desktopManageAvailable?: boolean;
  /** Desktop inline terminal and model-settings cards are available on this interactive surface. */
  inlineActionsAvailable?: boolean;
  /** The Cron adapter is exposed for this local conversation turn. */
  cronToolsAvailable?: boolean;
  /** The memory tools are exposed for this local conversation turn. */
  memoryToolsAvailable?: boolean;
  /** The website deploy / management tools are exposed for this local conversation turn. */
  websiteToolsAvailable?: boolean;
  /** The GenUI `show_widget` tool is exposed for this local conversation turn. */
  genUiToolsAvailable?: boolean;
  canonicalRole?: string;
  builtinAgent?: boolean;
  /**
   * A trusted built-in coordinator (Bunny) runs this Turn. It owns no
   * `session.dispatch` tool, so the `session-dispatch` Skill is not offered.
   */
  coordinator?: boolean;
  disabledSkillNames?: readonly string[];
}
export interface HostedRuntimeSkillScope {
  readonly computerUseActive?: boolean;
  readonly agentName: string;
  readonly excludeAgentResources?: boolean;
  readonly expectedAgentInstanceId?: string;
  readonly skipAgentResolution?: boolean;
  readonly allowedSkillNames?: readonly string[];
  readonly allowedExtensionSkillNames?: readonly string[];
  readonly workspaceDir: string;
  readonly agentPolicy?: {
    readonly canonicalRole: string;
    readonly builtinAgent: boolean;
    readonly coordinator?: boolean;
    readonly capabilities: RuntimeSkillPolicy;
  };
  readonly miniappAvailable?: boolean;
  readonly pptPreviewAvailable?: boolean;
  readonly pluginRecommendationAvailable?: boolean;
  readonly desktopManageAvailable?: boolean;
  readonly inlineActionsAvailable?: boolean;
  readonly cronToolsAvailable?: boolean;
  readonly memoryToolsAvailable?: boolean;
  readonly websiteToolsAvailable?: boolean;
  readonly genUiToolsAvailable?: boolean;
}
/** Product facts only; Skill selection and per-scope snapshot caching belong to its owner. */
export interface HostedRuntimeSkillContext {
  readonly restrictions: {
    readonly disableComputerUse?: boolean;
    readonly disableMavis?: boolean;
    readonly disabledBuiltinSkillNames?: readonly string[];
    readonly resumeCodexAvailable?: boolean;
  };
}
export interface NativeSkillReadInput {
  policy: RuntimeSkillPolicy;
  gates: RuntimeSkillGates;
  name: string;
  scope: LocalRuntimeSkillScope;
  desktopSkills?: readonly {
    name: string;
    pluginName: string;
    content: string;
    location: string;
    sourceKind: string;
  }[];
}
export interface NativeSkillReadResult {
  content: string;
  location: string;
  sourceKind: string;
}
export interface SkillRegistryLease {
  registry: LocalSkillRegistryProvider;
  hasBuiltinSkill(name: string, agentName?: string): Promise<boolean>;
}

export function createDeferredSkillRuntimeCapability(): {
  capability: RuntimeSkillCapability;
  bind(value: RuntimeSkillCapability): () => void;
} {
  let current: RuntimeSkillCapability | undefined;
  const requireOwner = () => {
    if (!current) throw new Error('Skill runtime is not initialized or has been closed');
    return current;
  };
  return {
    capability: {
      registry: {
        listSkills: (...args) => requireOwner().registry.listSkills(...args),
        listRuntimeSkills: (...args) => requireOwner().registry.listRuntimeSkills(...args),
        listCatalogEntries: (...args) => requireOwner().registry.listCatalogEntries(...args),
        readSkillByName: (...args) => requireOwner().registry.readSkillByName(...args),
        getSkillDetail: (...args) => requireOwner().registry.getSkillDetail(...args),
        listSkillFiles: (...args) => requireOwner().registry.listSkillFiles(...args),
        readSkillFile: (...args) => requireOwner().registry.readSkillFile(...args),
        deleteSkill: (...args) => requireOwner().registry.deleteSkill(...args),
        setSkillEnabled: (...args) => requireOwner().registry.setSkillEnabled(...args),
        refresh: (...args) => requireOwner().registry.refresh(...args),
      },
      listRuntimeSkills: (...args) => requireOwner().listRuntimeSkills(...args),
      listCatalogEntries: (...args) => requireOwner().listCatalogEntries(...args),
      readSkillByName: (...args) => requireOwner().readSkillByName(...args),
      setSkillEnabled: (...args) => requireOwner().setSkillEnabled(...args),
      hasBuiltinSkill: (...args) => requireOwner().hasBuiltinSkill(...args),
      onDidChangeRuntimeSkills: (...args) => requireOwner().onDidChangeRuntimeSkills(...args),
      notifyRuntimeSkillsChanged: (...args) => requireOwner().notifyRuntimeSkillsChanged(...args),
      withRegistry: (action) => requireOwner().withRegistry(action),
      resolveBuiltinSkillNames: (...args) => requireOwner().resolveBuiltinSkillNames(...args),
      readNativeSkill: (...args) => requireOwner().readNativeSkill(...args),
      listHostedRuntimeSkills: (...args) => requireOwner().listHostedRuntimeSkills(...args),
      listHostedCatalogEntries: (...args) => requireOwner().listHostedCatalogEntries(...args),
    },
    bind: (value) => {
      if (current) throw new Error('Skill runtime is already bound');
      current = value;
      return () => {
        if (current === value) current = undefined;
      };
    },
  };
}

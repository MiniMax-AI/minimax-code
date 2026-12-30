import type { SkillEvolveService } from './evolve.service.js';
import type { ContentSafetyReviewPort } from '../content-safety/index.js';
import type { LocalSkillService } from './management/skill-service.js';
import type {
  LocalSkillHubStoreOptions,
  InstalledSkillHubIdentities,
} from './management/hub-api.js';
import type { SkillShareInstallationsPort } from './registry/share-projection.js';
import type { SkillEntry, SkillSourceRoot } from '@mavis/skills';
import type {
  LocalSkillEnabledStatePort,
  LocalSkillRegistryDiagnosticSink,
  RuntimeSkillCapability,
  SkillTelemetryHost,
} from '@mavis/shared/local-runtime-skills';
import type { Config } from '@mavis/config';

export * from '@mavis/shared/local-runtime-skills';
export interface SkillRuntimeConfig {
  dataDir: string;
  builtinSkillsDir?: string;
  beta?: Partial<Config['beta']>;
  skills?: Config['skills'];
  skillHub?: { enabled?: boolean };
  memory?: Partial<
    Pick<Config['memory'], 'enabled' | 'v2_enabled' | 'legacyRecallDisabledAgents'>
  > & {
    v2?: Partial<Pick<Config['memory']['v2'], 'enabled' | 'writeEnabled' | 'recallEnabled'>>;
  };
}

export interface SkillRuntimeOptions {
  configGetter(): SkillRuntimeConfig;
  pluginExtensionAvailable?: boolean;
  skillRegistryRoots?: SkillSourceRoot[];
  enabledState: LocalSkillEnabledStatePort;
  registryDiagnostics?: LocalSkillRegistryDiagnosticSink;
  readMcpServerNames(): Promise<Set<string>>;
  resolveAgentReadScope?: (requestedName: string) => Promise<{
    canonicalName: string;
    compatibleNames?: readonly string[];
    trustedBuiltin?: boolean;
  }>;
  resourceAmbiguityTelemetry?: SkillTelemetryHost;
  management: {
    runtimeOwnerKind?: string;
    electronHost?: boolean;
    hub: Omit<LocalSkillHubStoreOptions, 'dataDir'>;
    reviewContent: ContentSafetyReviewPort;
    resolveAgentWriteTarget(requestedName: string): Promise<string>;
    /** Work Share provenance pruned when a share-installed Skill is deleted. */
    shareInstallations?: SkillShareInstallationsPort;
  };
  bindRuntime(value: RuntimeSkillCapability): () => void;
}

/** Registry entry facts Work Share needs for personal checks and conflict analysis. */
export interface SkillShareEntry {
  readonly name: string;
  readonly description: string;
  readonly locationUri: string;
  readonly skillDir: string;
  readonly rootId: string;
  readonly rootKind: SkillEntry['rootKind'];
  readonly rootScope?: string;
}

/** Skill-owned capabilities composed by the Work Share service. */
export interface SkillShareCapability {
  /** `<dataDir>/skills`: the only root shared Skills are installed into. */
  readonly globalSkillsRoot: string;
  /** Every entry (winners and shadowed copies) visible to the `mavis` and `main` Agents. */
  listEntries(): Promise<readonly SkillShareEntry[]>;
  /** Global `SKILL.md` location URIs recorded in the Skill Hub ledger. */
  hubInstalledLocationUris(): Promise<ReadonlySet<string>>;
  /** Global Skill Hub installs whose publisher is MiniMax official (never personal). */
  officialHubInstalledLocationUris(): Promise<ReadonlySet<string>>;
  /** Clears a Skill Hub ledger record after a shared copy replaced that Skill. */
  forgetHubInstall(name: string): Promise<void>;
  /** Rescans after a direct write under `globalSkillsRoot` and notifies runtime consumers. */
  refreshAfterWrite(): Promise<void>;
}

export interface InitializedSkillSystem {
  runtime: RuntimeSkillCapability;
  management: LocalSkillService;
  evolve: SkillEvolveService['execute'];
  installedIdentities(): Promise<InstalledSkillHubIdentities>;
  share: SkillShareCapability;
  ready(): Promise<void>;
  close(): Promise<void>;
}

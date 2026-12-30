import { z } from 'zod';
import type { ResolvedMcpServer } from '@mavis/mcp';
import type { PluginHookCommandHandler } from '@mavis/plugin-hooks';
import type { PluginAppearanceContribution } from '@mavis/shared/plugin-appearance';
import type {
  MiniAppDesktopWidget,
  MiniAppSurfaceWindow,
  MiniAppAgentCapability,
  MiniAppDeviceAccessItem,
  MiniAppFileHandler,
  MiniAppHostAccess,
} from '@mavis/shared/miniapp-surface';

export type { MiniAppSurfaceWindow };

const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const binary = z
  .string()
  .max(80)
  .regex(/^[a-z][a-z0-9._-]*$/);
const segment = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
const digest = z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/);
const args = z
  .array(
    z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9_./=-]+$/),
  )
  .max(16);
const archive = z
  .object({
    url: z.string().url().startsWith('https://'),
    integrity: z.string().regex(/^(?:sha256-[A-Za-z0-9+/]{43}=|sha512-[A-Za-z0-9+/]{86}==)$/),
    root: segment,
    entry: z.string().regex(/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/),
  })
  .strict();

const acp = z
  .object({
    kind: z.literal('acp'),
    args,
    artifact: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('local_binary'),
          version,
          binary,
          modelPreference: z
            .object({
              kind: z.literal('cordis'),
              profile: binary.regex(/^[a-z][a-z0-9_-]*$/),
              entry: binary.regex(/^[a-z][a-z0-9_-]*$/),
            })
            .strict()
            .optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('pinned_package'),
          version,
          binary,
          archives: z.record(
            z.string().regex(/^(?:all|(?:darwin|win32|linux)-(?:arm64|x64))$/),
            archive,
          ),
          fileHash: digest.optional(),
          cli: binary.optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('bundled_adapter'),
          version,
          entry: segment,
          files: z.array(segment).min(1).max(32),
          integrity: digest,
        })
        .strict(),
    ]),
    login: z
      .object({
        kind: z.enum(['terminal', 'qr']),
        status: args,
        verify: args.optional(),
        start: args,
      })
      .strict()
      .optional(),
    requireMessageId: z.boolean().optional(),
  })
  .strict();

const platform = z.enum(['darwin', 'linux', 'win32']);
const detection = z
  .object({
    binaries: z.array(binary).max(8),
    app: z
      .string()
      .regex(/^[\p{L}0-9 _.-]{1,80}$/u)
      .optional(),
  })
  .strict();
const base = z
  .object({
    schemaVersion: z.literal(1),
    harnessId: z
      .string()
      .max(80)
      .regex(/^[a-z][a-z0-9_-]*$/),
    trustTier: z.literal('reviewed_fixed'),
    runtimeTargets: z.tuple([z.literal('local-desktop')]),
    platforms: z.array(platform).min(1),
    detection,
  })
  .strict();

const assistantManifest = base
  .extend({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().min(1).max(300),
    official: z.boolean(),
    capabilities: z
      .array(
        z.enum([
          'chat',
          'workdir',
          'thread',
          'approval',
          'attachments',
          'resume_wait',
          'per_request',
          'desktop_required',
        ]),
      )
      .min(1),
    maxPromptBytes: z.number().int().positive().optional(),
    driver: z.object({ preferred: acp }).strict(),
  })
  .refine(({ driver, capabilities }) => {
    const a = driver.preferred.artifact;
    if (
      a.kind === 'bundled_adapter' &&
      (!a.files.includes(a.entry) || new Set(a.files).size !== a.files.length)
    )
      return false;
    if (a.kind === 'pinned_package' && !Object.keys(a.archives).length) return false;
    return (
      capabilities.includes('chat') &&
      (!capabilities.includes('per_request') ||
        (a.kind === 'bundled_adapter' && capabilities.includes('resume_wait')))
    );
  });

// 兼容测试市场已经发出的旧插件。新插件只声明 ACP。
const legacyManifest = base
  .extend({
    driver: z
      .object({
        preferred: z
          .object({
            kind: z.enum(['cli-stream', 'acp']),
            artifact: z
              .object({
                kind: z.literal('builtin'),
                version: z.literal('1.0.0'),
                adapter: z.enum(['zcode', 'workbuddy', 'claude-code', 'grok-build', 'opencode']),
              })
              .strict(),
          })
          .strict(),
      })
      .strict(),
  })
  .refine(
    ({ driver, harnessId }) =>
      driver.preferred.artifact.adapter === harnessId &&
      (driver.preferred.kind === 'acp') === (harnessId === 'opencode'),
  );
export const pluginHarnessSchema = z.union([assistantManifest, legacyManifest]);
export type PluginHarness = z.infer<typeof pluginHarnessSchema>;

export const MARKETPLACE_CATEGORY_NAMES = [
  'Office',
  'Studio',
  'Design & Sites',
  'Code',
  'Business',
  'Sales',
  'Productivity',
  'Tools',
  'Science & Healthcare',
  'Education',
  'Other',
] as const;

export type MarketplaceCategoryName = (typeof MARKETPLACE_CATEGORY_NAMES)[number];
export type PluginPackageSource =
  | 'OFFICIAL'
  | 'LOCAL_MINIMAX'
  | 'LOCAL_AGENT_PLUGIN'
  | 'LOCAL_\u0043\u004c\u0041\u0055\u0044\u0045'
  | 'LOCAL_CODEX'
  /** A session's extension preview; never produced by a package directory reader. */
  | 'LOCAL_PREVIEW';
type PluginHostCapability = 'computer-use';
type PluginManifestKind =
  | 'MINIMAX'
  | 'AGENT_PLUGINS_V1'
  | '\u0043\u004c\u0041\u0055\u0044\u0045_CODE'
  | 'CODEX';

export interface PluginReaderDiagnostic {
  readonly code: string;
  readonly capability?: 'MCP' | 'SKILL' | 'APP' | 'HOOK' | 'AGENT' | 'EXTENSION' | 'APPEARANCE';
  readonly name?: string;
  /** Actionable correction for an author or agent. */
  readonly fix?: string;
}

/**
 * The extension module a MiniMax package declares in `hooks.json#modules`.
 * The reader records where it is; it never reads, compiles, or loads it.
 */
export interface PluginExtensionContribution {
  /** Package-root-relative POSIX path of the module file. */
  readonly modulePath: string;
  /** Package-root-relative path of the hooks document that declares it. */
  readonly hooksPath: string;
}

export interface PluginAppReference {
  readonly provider: string;
}

export interface PluginDeclaredTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

/**
 * Serializable public OAuth client configuration declared by a compatible-format remote server
 * (the MiniMax format declares none). It never holds secrets or tokens; `redirectFormat` selects
 * the pre-registered redirect_uri shape: `localhost-callback` registers
 * http://localhost:{port}/callback, `codex` uses the declared loopback `callbackUrl`.
 */
export interface PluginMcpOAuthDescriptor {
  readonly redirectFormat: 'localhost-callback' | 'codex';
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  readonly callbackPort?: number;
  readonly authServerMetadataUrl?: string;
  /** Codex loopback `callbackUrl`, used verbatim as the redirect_uri. */
  readonly codexCallbackUrl?: string;
}

/** Part of the lifecycle and discovery keys, so an `oauth` change reconnects the server. */
export interface PluginResolvedMcpServer extends ResolvedMcpServer {
  readonly oauth?: PluginMcpOAuthDescriptor;
}

export interface PluginMcpServer {
  readonly name: string;
  readonly description?: string;
  readonly resolvedServer: PluginResolvedMcpServer;
  readonly declaredTools: readonly PluginDeclaredTool[];
  readonly configJson: string;
}

export interface PluginSkill {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly skillFilePath: string;
  readonly skillRoot: string;
}

export type PluginAgentSourceFormat = 'MINIMAX' | '\u0043\u004c\u0041\u0055\u0044\u0045';

/**
 * Markdown subagent accepted from an official or LOCAL package. Selector fields keep the
 * Custom Agent encoding: `undefined` inherits, `[]` explicitly disables.
 */
export interface PluginAgent {
  /** Segments after the Plugin name, e.g. `reviewer` or `review:security`. */
  readonly name: string;
  /** Task target `<plugin>:<name>`. */
  readonly scopedName: string;
  readonly sourceFormat: PluginAgentSourceFormat;
  readonly description: string;
  readonly displayName?: string;
  /** Complete Markdown file, including frontmatter. */
  readonly content: string;
  /** Markdown body; Plugin path variables are substituted only when a Task captures it. */
  readonly systemPrompt: string;
  readonly agentFilePath: string;
  readonly model?: string;
  /** Follow tier; mutually exclusive with `model`. Absent = Auto. */
  readonly modelMode?: 'follow';
  readonly effort?: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly mcpServers?: readonly string[];
  /**
   * Skills preloaded when a Task starts; same-Plugin Skills are rewritten to
   * their runtime name `<plugin>:<skill>`. Not an allowlist.
   */
  readonly skills?: readonly string[];
  /** MiniMax `x-mavis.extensionSkills`, kept as written; it no longer selects Skills. */
  readonly extensionSkills?: readonly string[];
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export type PluginHostBindingSurface = 'interactive';

interface PluginHostCapabilityReference {
  readonly id: string;
  readonly version: number;
}

/**
 * Declarative request for a MiniMax Plugin to reuse a Host-owned capability.
 * The package supplies no executable implementation and receives no permission
 * by declaring this record; resolution remains a Host policy decision.
 */
export interface PluginHostBinding {
  readonly schemaVersion: 1;
  readonly bindingId: string;
  readonly logicalToolName: string;
  readonly hostCapability: PluginHostCapabilityReference;
  readonly requiredSkills: readonly string[];
  readonly allowedSurfaces: readonly PluginHostBindingSurface[];
  readonly sourcePath: string;
}

export interface MiniAppArtifacts {
  readonly client: readonly string[];
  readonly node: readonly string[];
}

export interface MiniAppProcessRuntime {
  readonly kind: 'process';
  readonly entry: string;
  readonly lifecycle: 'on-demand';
}

export interface MiniAppMcpEndpoint {
  readonly server: string;
  readonly path: string;
}

export interface MiniAppContribution {
  readonly manifestPath: string;
  readonly artifacts: MiniAppArtifacts;
  readonly runtime: MiniAppProcessRuntime;
  readonly surface: {
    readonly path: string;
    readonly window?: MiniAppSurfaceWindow;
    readonly widget?: MiniAppDesktopWidget;
  };
  readonly mcpEndpoints: readonly MiniAppMcpEndpoint[];
  readonly hostConnectorAccess?: { readonly providers: readonly string[] };
  /**
   * Agent-side capabilities as enforced: `permissions.agent: ["run"]` gives `agent.run`,
   * `permissions.session: ["read"]` / `["run"]` give `session.read` / `session.run`. The older
   * `agentAccess: ["session.run", "session.read"]` reads as `agent.run` / `session.read`, translated
   * by the reader; it can never grant `session.run`.
   */
  readonly agentAccess?: readonly MiniAppAgentCapability[];
  /** Agent runs of this Mini App at once; absent means the Host default. */
  readonly agentConcurrency?: number;
  /** `["call"]` lets `context.tool` ask to call installed tools; each call follows the Host's rules. */
  readonly toolAccess?: readonly 'call'[];
  /** Minimum MCode version, e.g. `{ mcode: '>=3.2.0' }`; evaluated by the snapshot builder. */
  readonly engines?: { readonly mcode: string };
  /** Device permissions the page may hold (`device:<item>` switches); absent means none. */
  readonly deviceAccess?: readonly MiniAppDeviceAccessItem[];
  /** Host navigation observation (`host:navigation.read` switch); absent means none. */
  readonly hostAccess?: readonly MiniAppHostAccess[];
  /** File extensions this Mini App opens, each with the page to open; absent means none. */
  readonly fileHandlers?: readonly MiniAppFileHandler[];
}

type ScannedMiniAppContribution = MiniAppContribution & {
  readonly contentDigest: string;
  readonly clientDigest: string;
  readonly nodeDigest: string;
};

export type PluginPostInstallBrowser = 'chrome' | 'edge';

/** Desktop settings page an `openSettings` follow-up may open. */
type PluginPostInstallSettingsPage = 'browser';

/**
 * Declarative follow-up the Host offers after the user installs the Plugin. It carries no code:
 * only after a user click the Host opens an https URL, optionally in one named browser, or one
 * of its own settings pages.
 */
export type PluginPostInstallAction =
  | {
      readonly type: 'openUrl';
      readonly label: string;
      readonly url: string;
      readonly browser?: PluginPostInstallBrowser;
    }
  | {
      readonly type: 'openSettings';
      readonly label: string;
      readonly page: PluginPostInstallSettingsPage;
    };

export interface ReadPluginPackage {
  readonly harness?: PluginHarness;
  readonly source: PluginPackageSource;
  readonly manifestKind: PluginManifestKind;
  readonly rootPath: string;
  readonly manifestPath: string;
  readonly name: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly iconPath?: string;
  readonly darkIconPath?: string;
  readonly category: MarketplaceCategoryName;
  readonly exampleQueries: readonly string[];
  /**
   * Host-owned capabilities are declarations only. They never carry executable
   * code and are accepted only from verified OFFICIAL packages or compiled BUILTIN definitions.
   */
  readonly hostCapabilities?: readonly PluginHostCapability[];
  readonly apps: readonly PluginAppReference[];
  readonly mcpServers: readonly PluginMcpServer[];
  readonly skills: readonly PluginSkill[];
  readonly hostBindings?: readonly PluginHostBinding[];
  readonly hooks?: readonly PluginHookCommandHandler[];
  /** Only `.minimax-plugin` packages carry one; other formats only report a diagnostic. */
  readonly extension?: PluginExtensionContribution;
  /** MiniMax (official and local) and compatible-format packages carry subagents. */
  readonly agents?: readonly PluginAgent[];
  readonly miniapp?: MiniAppContribution;
  /** MiniMax packages only; an invalid declaration is dropped with a diagnostic. */
  readonly postInstall?: PluginPostInstallAction;
  /**
   * MiniMax packages only (spec 1.3): the validated `appearance/appearance.json`, present when it
   * keeps at least one item. Invalid declarations and items only leave diagnostics.
   */
  readonly appearance?: PluginAppearanceContribution;
  /**
   * The appearance declaration is valid as a whole (spec 1.6). Also set when none of its items
   * is, in which case `appearance` is absent. Decides the package size limits (spec 1.7).
   */
  readonly appearanceDeclarationValid?: true;
  readonly diagnostics: readonly PluginReaderDiagnostic[];
}

type ScannedPluginPackageBase = Omit<ReadPluginPackage, 'miniapp'>;

export type RuntimeEligibleScannedReadPluginPackage = ScannedPluginPackageBase & {
  readonly miniapp?: ScannedMiniAppContribution;
};

export type ScannedReadPluginPackage = RuntimeEligibleScannedReadPluginPackage;

/**
 * An extension preview candidate as the plugin system reads it. `plugin` is what the session
 * overlay enters; callers hand the whole object back unchanged instead of reading again.
 */
export interface ExtensionCandidatePackage {
  readonly name: string;
  readonly extension?: PluginExtensionContribution;
  /**
   * Only the servers the manifest declares, i.e. the ones the overlay will start; `launch` is the
   * validated declaration without `description`, `timeout` and `tools`.
   */
  readonly mcpServers: readonly {
    readonly name: string;
    readonly launch: Readonly<Record<string, unknown>>;
  }[];
  readonly diagnostics: readonly PluginReaderDiagnostic[];
  readonly plugin: RuntimeEligibleScannedReadPluginPackage;
}

export type ExtensionCandidateRead =
  | { readonly ok: true; readonly package: ExtensionCandidatePackage }
  /** The reader rejected the package; `code` is its stable error code. */
  | { readonly ok: false; readonly code: string; readonly detail: string };

export interface LocalPluginScanResult {
  readonly plugins: readonly ScannedLocalPluginPackage[];
  readonly diagnostics: readonly LocalPluginScanDiagnostic[];
}

export interface ScannedLocalPluginPackage {
  readonly plugin: ScannedReadPluginPackage;
  readonly contentDigest: string;
}

export interface LocalPluginScanDiagnostic {
  readonly code: string;
  readonly directoryName: string;
}

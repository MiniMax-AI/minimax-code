import type { ExtensionDiagnostic } from '../sdk/diagnostics.js';
import type { ExtensionCandidatePackage } from '../../plugin-system/index.js';
import type { ActivationIdentity } from '../../turn-system/index.js';

/**
 * Preview ①–④ contracts (two.md §10, three.md §1): the candidate snapshot, static scan and
 * compile and activation records. The service `contracts.ts` re-exports them.
 */

export type ExtensionTier = ActivationIdentity['tier'];

// ---------------------------------------------------------------------------------------------
// Workspace: preview ①② snapshot, static scan and compile

/** Immutable copy of a dev directory; every later step reads only this snapshot. */
export interface ExtensionCandidate {
  readonly root: string;
  /** `sha256-tree-v1:<hex>` over the snapshot, i.e. the source without digest-excluded paths. */
  readonly digest: string;
  /** Root-relative POSIX paths, sorted. */
  readonly files: readonly string[];
}

/**
 * A tree-site `on()` call (`id` set when its matcher declares one), or the `above-prompt` band of a
 * `ui.render` hook (`slot` and `id` are the site name).
 */
export interface ScannedEntry {
  readonly slot: string;
  readonly id?: string;
  readonly matcher: Readonly<Record<string, string>>;
  readonly label: string;
}

/** A site `on()` call whose matcher has no `id` (e.g. `{ server, tool? }`); none in phase one. */
export interface ScannedBinding {
  readonly slot: string;
  readonly matcher: Readonly<Record<string, string>>;
}

/** One `hooks:` line: every `on()` call, sites and observe events alike. */
export interface ScannedHook {
  readonly slot: string;
  readonly matcher?: Readonly<Record<string, string>>;
  readonly label: string;
}

/** One `calls:` line; `mcp.call` is listed per server, with `tool` when it is a literal. */
export interface ScannedCall {
  readonly domain: string;
  readonly method: string;
  readonly server?: string;
  readonly tool?: string;
  readonly label: string;
}

/**
 * One `ctx.command.register` with a literal `name`; `description` and `argumentHint` only when they
 * are literals too. `label` is `/<name>` followed by the hint.
 */
export interface ScannedCommand {
  readonly name: string;
  readonly description?: string;
  readonly argumentHint?: string;
  readonly label: string;
}

export interface ScannedStateField {
  readonly key: string;
  readonly type: string;
  readonly label: string;
}

export interface ExtensionScan {
  readonly entries: readonly ScannedEntry[];
  readonly bindings: readonly ScannedBinding[];
  readonly hooks: readonly ScannedHook[];
  readonly calls: readonly ScannedCall[];
  readonly commands: readonly ScannedCommand[];
  readonly state: readonly ScannedStateField[];
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

export interface CompiledExtension {
  /** CommonJS bundle; the host wraps it before running it in the plugin's vm context. */
  readonly code: string;
  readonly map?: string;
}

/**
 * The surface modules every `<Island>` of the hooks names, compiled into one script: one shared
 * `mcode:surface-runtime` and an independent module table per entry. The Desktop sandbox frame and
 * the `/testing` VM run the same text; it boots from `globalThis.__MCODE_SURFACE_BOOT__`.
 */
export interface CompiledSurfaceBundle {
  /** `sha256-<hex>` over `code`, `modulePaths`, `SURFACE_RUNTIME_VERSION` and `ISLAND_LIMITS`. */
  readonly hash: string;
  /** Plugin-root relative POSIX paths, sorted. */
  readonly modulePaths: readonly string[];
  readonly code: string;
}

/** two.md §0: which code this is. Only produced when validation has no error diagnostics. */
export interface ValidatedArtifact {
  readonly pluginId: string;
  readonly digest: string;
  readonly candidateRoot: string;
  /** Root-relative module path the plugin system read from the declared `hooks.json#modules`. */
  readonly entry: string;
  readonly files: readonly string[];
  /** The candidate as the plugin system read it; the session overlay enters exactly this. */
  readonly package: ExtensionCandidatePackage;
  readonly scan: Omit<ExtensionScan, 'diagnostics'>;
  readonly compiled: CompiledExtension;
  /** Present when the hooks draw at least one `<Island>`. */
  readonly surfaceBundle?: CompiledSurfaceBundle;
  readonly compilerFingerprint: string;
  readonly sdkVersion: string;
  /** Warning-level diagnostics only. */
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

export interface ExtensionValidation {
  readonly artifact?: ValidatedArtifact;
  readonly errors: readonly ExtensionDiagnostic[];
  readonly warnings: readonly ExtensionDiagnostic[];
}

export interface ValidateExtensionRequest {
  readonly pluginId: string;
  readonly sourceDir: string;
}

// ---------------------------------------------------------------------------------------------
// Activation records and preview requests (two.md §10, three.md §1)

/**
 * Entry record of one code version a scope runs (two.md §0 `Activation`); each session that sees
 * it gets a host `ActivationInput` built from it.
 */
export interface ExtensionActivation extends ActivationIdentity {
  /** Present for a preview: the only session that sees it. */
  readonly sessionId?: string;
  /** Immutable snapshot (preview) or install cache directory (installed). */
  readonly root: string;
  readonly entry: string;
  /** Root-relative source files of the snapshot. */
  readonly files: readonly string[];
  readonly scan: Omit<ExtensionScan, 'diagnostics'>;
  readonly compiled?: CompiledExtension;
  readonly compiledPath?: string;
  readonly surfaceBundle?: CompiledSurfaceBundle;
  readonly compilerFingerprint: string;
  readonly sdkVersion: string;
  readonly activatedAt: number;
}

export interface PreviewRequest {
  readonly sessionId: string;
  readonly pluginId: string;
  /** Workspace source instead of the session dev directory; remembered as the intent. */
  readonly sourcePath?: string;
}

export type PreviewOutcome =
  | {
      readonly status: 'invalid';
      readonly errors: readonly ExtensionDiagnostic[];
      readonly warnings: readonly ExtensionDiagnostic[];
    }
  | {
      readonly status: 'activated';
      readonly activation: ExtensionActivation;
      readonly warnings: readonly ExtensionDiagnostic[];
    }
  | {
      readonly status: 'refused';
      readonly diagnostic: ExtensionDiagnostic;
    };

/** Turn-end reload of one preview (two.md §10.2); silent, `kept` is read back by `inspect`. */
export type PreviewReload =
  | { readonly status: 'reloaded'; readonly pluginId: string }
  | {
      readonly status: 'kept';
      readonly pluginId: string;
      /** The revision that stays live. */
      readonly artifactDigest: string;
      readonly diagnostics: readonly ExtensionDiagnostic[];
    };

/** The plugin system's per-session snapshot overlay (`LOCAL_PREVIEW`, two.md §12). */
export interface ExtensionSessionOverlay {
  /** Resolves once the preview's MCP servers are connected and listed in its session. */
  put(input: {
    readonly sessionId: string;
    readonly pluginName: string;
    /** The package `validate` read; the overlay does not read the candidate again. */
    readonly candidate: ExtensionCandidatePackage;
    readonly contentDigest: string;
  }): Promise<readonly { readonly code: string; readonly capabilityName?: string }[]>;
  remove(sessionId: string, pluginName: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
}

/** What the plugin system answers about names (two.md §10.2 overlay rules). */
export interface ExtensionPluginNames {
  /** Throws `EXTENSION_NAME_RESERVED` for an installed official Plugin name. */
  assertPreviewNameAvailable(pluginId: string): Promise<void>;
  effectivePluginTier(pluginId: string): 'official' | 'installed' | undefined;
  /** Display name of the effective Plugin, when its package declares one. */
  effectivePluginDisplayName(pluginId: string): string | undefined;
  /** Runtime names (`<plugin>:<skill>`) of the Skills in the session's snapshot. */
  sessionSkillNames(sessionId: string): readonly string[];
}

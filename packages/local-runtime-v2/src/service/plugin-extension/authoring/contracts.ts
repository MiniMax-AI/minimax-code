import type { ExtensionDiagnostic } from '../sdk/diagnostics.js';
import type { TestDiagnostic } from '../sdk/testing/types.js';

import type { ExtensionScan, ExtensionTier } from '../preview/contracts.js';

// ---------------------------------------------------------------------------------------------
// Authoring: the `extension` agent tool (one.md §9). `init`, `inspect` and `test` are served
// here; `preview` (snapshot, scan, activation) and `withdraw` belong to the preview service
// behind `ExtensionPreviewPort`.

export interface ExtensionAuthoringRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly pluginId: string;
  readonly signal?: AbortSignal;
}

interface ExtensionInitResult {
  readonly pluginId: string;
  readonly mode: 'create' | 'update';
  /** Authoritative dev directory; the only place the agent writes this package. */
  readonly packagePath: string;
  /** Package-relative files written by this call. */
  readonly files: readonly string[];
}

/** What the agent and `inspect` see of a live preview; the preview service owns the record. */
export interface ExtensionPreviewActivation {
  readonly pluginId: string;
  readonly artifactDigest: string;
  readonly scan: Omit<ExtensionScan, 'diagnostics'>;
  /** Skills / MCP servers of this revision that did not enter the session. */
  readonly overlayFindings?: readonly string[];
  /** The latest turn-end reload that kept this revision live instead of the changed source. */
  readonly keptReload?: PreviewKeptReload;
  /** Why `.minimax-plugin/types/` could not be refreshed after this revision went live. */
  readonly editorTypesFinding?: string;
}

/** A turn-end reload that did not load the changed source; the previous revision stays live. */
export interface PreviewKeptReload {
  readonly at: number;
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

interface ExtensionPreviewRequest extends ExtensionAuthoringRequest {
  /** Workspace source instead of the session dev directory. */
  readonly sourcePath?: string;
}

/**
 * `preview` as the tool sees it. The user's approval is the `extension` / `preview` permission,
 * checked before the tool runs; a denied call never reaches the port.
 */
export type ExtensionPreviewResult =
  | {
      readonly status: 'activated';
      readonly activation: ExtensionPreviewActivation;
      readonly warnings: readonly ExtensionDiagnostic[];
    }
  | {
      readonly status: 'invalid';
      readonly errors: readonly ExtensionDiagnostic[];
      readonly warnings: readonly ExtensionDiagnostic[];
    }
  | { readonly status: 'refused'; readonly diagnostic: ExtensionDiagnostic };

/** `withdraw`: the session's preview of the plugin is gone, or there was none to withdraw. */
export type ExtensionWithdrawResult =
  | { readonly withdrawn: true }
  | { readonly status: 'refused'; readonly diagnostic: ExtensionDiagnostic };

/** Preview ①–④; implemented by the preview service. */
export interface ExtensionPreviewPort {
  requestPreview(request: ExtensionPreviewRequest): Promise<ExtensionPreviewResult>;
  /** Withdraws the session's live preview of the plugin; false when there was none. */
  withdraw(sessionId: string, pluginId: string): Promise<boolean>;
  /** The live preview of `pluginId` in this session, if any. */
  activation(sessionId: string, pluginId: string): ExtensionPreviewActivation | undefined;
  /** Clears any leftover workspace pointer when no preview is active or bound in the lane. */
  resetInactiveSource?(sessionId: string, pluginId: string): Promise<void>;
}

/** A host finding in three.md §2.2 shape; `fix` is absent only for unknown host codes. */
export interface ExtensionRuntimeDiagnostic {
  readonly at: number;
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
  readonly slot?: string;
  readonly key?: string;
}

export interface ExtensionSourceSummary {
  readonly digest?: string;
  readonly entries: readonly string[];
  readonly bindings: readonly string[];
  readonly hooks: readonly string[];
  readonly calls: readonly string[];
  readonly state: readonly string[];
  /** Validate errors and warnings of the current source. */
  readonly diagnostics: readonly ExtensionDiagnostic[];
}

/** Parts of one site the renderer replaced by a placeholder, newest last. */
export interface SiteFallbacks {
  readonly slot: string;
  readonly key: string;
  readonly fallbacks: readonly {
    /** Matches the `renderSeq` of the trace that drew it. */
    readonly renderSeq: number;
    readonly path: string;
    readonly reason: string;
    readonly detail?: string;
  }[];
}

export interface ExtensionAuthoringInspection {
  readonly pluginId: string;
  readonly packagePath: string;
  /** Static validation of the dev directory; never runs plugin code. Absent before `init`. */
  readonly source?: ExtensionSourceSummary;
  /** The preview this session runs; `stale` when the source changed since. */
  readonly preview?: {
    readonly artifactDigest: string;
    readonly stale: boolean;
    readonly entries: readonly string[];
    readonly bindings: readonly string[];
    readonly overlayFindings?: readonly string[];
    /** Why the last turn-end reload kept this revision; the only place a reload failure shows. */
    readonly keptReload?: PreviewKeptReload;
    /** The editor types refresh after activation failed; the preview itself is live. */
    readonly editorTypesFinding?: string;
  };
  readonly runtime: {
    /** Latest renders, newest last (brief R10 #2). */
    readonly traces: readonly Omit<RenderTrace, 'sessionId'>[];
    /** Sites where the window replaced part of a drawing this plugin took part in. */
    readonly sites: readonly SiteFallbacks[];
    readonly diagnostics: readonly ExtensionRuntimeDiagnostic[];
    readonly console: readonly {
      readonly at: number;
      readonly level: string;
      readonly text: string;
    }[];
    readonly disabledHooks: readonly string[];
    readonly disabled: boolean;
    /** `per-plugin` after repeated crashes no plugin could be blamed for. */
    readonly isolation: 'shared' | 'per-plugin';
  };
}

export interface ExtensionTestCaseResult {
  readonly name: string;
  readonly status: 'passed' | 'failed';
  readonly durationMs: number;
  readonly error?: string;
  /** Host and validator findings of the sites the test mounted, each with `fix` when known. */
  readonly diagnostics: readonly TestDiagnostic[];
  readonly logs: readonly string[];
}

export interface ExtensionTestFileResult {
  readonly file: string;
  /** Compile failures of the test file itself; no case ran. */
  readonly diagnostics: readonly ExtensionDiagnostic[];
  readonly error?: string;
  readonly tests: readonly ExtensionTestCaseResult[];
}

export interface ExtensionTestReport {
  readonly passed: number;
  readonly failed: number;
  readonly files: readonly ExtensionTestFileResult[];
}

type ExtensionTestOutcome =
  | {
      readonly status: 'invalid';
      readonly errors: readonly ExtensionDiagnostic[];
      readonly warnings: readonly ExtensionDiagnostic[];
    }
  | {
      readonly status: 'ran';
      readonly report: ExtensionTestReport;
      readonly warnings: readonly ExtensionDiagnostic[];
    };

export interface ExtensionAuthoringApi {
  init(
    request: ExtensionAuthoringRequest & { readonly title?: string },
  ): Promise<ExtensionInitResult>;
  preview(request: ExtensionPreviewRequest): Promise<ExtensionPreviewResult>;
  inspect(request: ExtensionAuthoringRequest): Promise<ExtensionAuthoringInspection>;
  /** Withdraws this session's preview of the plugin; files and store stay. */
  withdraw(request: ExtensionAuthoringRequest): Promise<ExtensionWithdrawResult>;
  /** Runs the package's `*.test.tsx` against the validated source, each file in its own Worker. */
  test(
    request: ExtensionAuthoringRequest & { readonly sourcePath?: string },
  ): Promise<ExtensionTestOutcome>;
}

export type ExtensionAuthoringErrorCode = 'PACKAGE_NOT_FOUND' | 'SOURCE_PATH_INVALID';

// ---------------------------------------------------------------------------------------------
// Render traces: recorded by the ExtensionHost, returned by `inspect`.

export type TraceOutcome =
  | 'returned'
  | 'passthrough'
  | 'skipped'
  | 'kept'
  | 'expired'
  /** Ended by the render deadline while waiting on a host request; not counted as a failure. */
  | 'timed-out-waiting'
  | 'rejected';

export interface RenderTraceLayer {
  readonly plugin: string;
  readonly tier: ExtensionTier;
  readonly calledNext: boolean;
  readonly outcome: TraceOutcome;
  readonly ownMs: number;
}

/** One per render (brief R10 #2); never exposed to plugins. */
export interface RenderTrace {
  readonly sessionId: string;
  readonly renderSeq: number;
  readonly slot: string;
  readonly key: string;
  /** Layer revisions, outermost first, as `pluginId@digest`. */
  readonly artifactDigest: string;
  readonly layers: readonly RenderTraceLayer[];
}

import type { PiAfterToolCallHook, PiBeforeToolCallHook } from '@mavis/agent-core/pi-turn-runner';
import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { AgentExtension } from '@mavis/agent-runtime';
import type { AskQuestionnaireRequest } from '@mavis/shared/questionnaire';
import type { LocalBrowserAdapter, LocalBrowserToolExposure } from '@mavis/agent-tools/desktop';

import type { BrowserUseMetricsClient } from './browser-use-metrics.js';

export const OFFICIAL_BROWSER_USE_PLUGIN_NAME = 'browser-use';

export function isOfficialBrowserUseHostBinding(
  pluginName: string,
  capability: { readonly id: string; readonly version: number },
): boolean {
  return (
    pluginName.trim().normalize('NFKC').toLocaleLowerCase('en-US') ===
      OFFICIAL_BROWSER_USE_PLUGIN_NAME &&
    capability.id === 'browser.use' &&
    capability.version === 1
  );
}

export interface BrowserUseConfigSnapshot {
  readonly filePanelBrowserEnabled?: boolean;
  readonly browserUseToolingEnabled?: boolean;
  /** False: a Browser call inside run_code gets no automatic post-action screenshot. */
  readonly ptcPostActionScreenshot?: boolean;
  /** `browser.compactInspect` (on by default): compact page reads and matching tool description. */
  readonly compactInspect?: boolean;
}

/** One tab of this chat's Browser as the turn starts (ambient state for the model). */
export interface InAppBrowserTabState {
  readonly tabId: number;
  readonly title?: string;
  readonly url?: string;
  readonly owner?: 'user' | 'agent';
  readonly retention?: 'temporary' | 'carryover' | 'deliverable';
  readonly surfaceKind?: 'web' | 'miniapp';
  readonly visible?: boolean;
  readonly asleep?: boolean;
}

export interface InAppBrowserSurfaceState {
  readonly visible: boolean;
  readonly selectedTab: boolean;
  /** This chat's Browser tabs, when the desktop shell reported them. */
  readonly tabs?: readonly InAppBrowserTabState[];
  /** Tabs left out of `tabs` because the session has more than the turn context lists. */
  readonly tabsOmitted?: number;
}

export interface InAppBrowserReminderState extends InAppBrowserSurfaceState {
  readonly controlAuthorized: boolean;
}

export interface BrowserTurnContextRecordInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly inAppBrowser: InAppBrowserSurfaceState;
}

export interface BrowserTurnContextCapability {
  record(input: BrowserTurnContextRecordInput): void;
  read(sessionId: string, turnId: string | undefined): InAppBrowserSurfaceState | undefined;
  clearSession(sessionId: string): void;
}

/** `requestMedia.image`, the limits every image entering the conversation is encoded to. */
export interface BrowserScreenshotImageEncoding {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxBase64Bytes: number;
}

interface BrowserGeneratedScreenshotAsset {
  readonly assetId: string;
  readonly absolutePath: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: number;
}

type BrowserGeneratedAssetRegistrar = (input: {
  readonly fileName: string;
  readonly mimeType: string;
  readonly kind: 'image';
  readonly sourceKind: 'generated';
  readonly dataUrl: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly generatedBy: 'browser_screenshot';
}) => Promise<BrowserGeneratedScreenshotAsset>;

export interface BrowserUseServiceOptions {
  readonly adapter?: LocalBrowserAdapter;
  readonly toolExposure?: LocalBrowserToolExposure;
  readonly readConfig: () => BrowserUseConfigSnapshot;
  readonly getImageEncoding: () => BrowserScreenshotImageEncoding;
  readonly registerGeneratedAsset: BrowserGeneratedAssetRegistrar;
  /** Desktop is Plugin-managed; CLI/TUI retain explicit config enablement. */
  readonly activationMode: 'desktop-plugin' | 'explicit-config';
  /** Host MetricsClient for the online Browser metrics (browser-use-metrics.ts). */
  readonly metrics?: BrowserUseMetricsClient;
}

export interface BrowserUseBoundSkill {
  readonly name: string;
  readonly content?: string;
  readonly location?: string;
  readonly sourceKind?: string;
  /** True when the bound Skill belongs to an OFFICIAL Browser Use Plugin. */
  readonly official?: boolean;
}

/** Package-owned standalone Skill used only by explicit CLI/TUI Browser mode. */
export interface BrowserUseBuiltinSkillDescriptor extends BrowserUseBoundSkill {
  readonly description: string;
  readonly content: string;
  readonly location: string;
  readonly sourceKind: 'builtin';
}

export interface BrowserUseTurnCapabilityInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly surface?: 'interactive' | 'task-child' | 'cli';
  readonly workspaceRoot: string;
  readonly bunnyAssignment?: boolean;
  readonly baseTools: readonly RuntimeTool[];
  readonly allowedExtensionSkillNames?: readonly string[];
  /**
   * PTC is on for this Turn (`isPtcTurnEnabled`, the same decision as the
   * system prompt and the tool catalog). With a provider that runs page
   * operations, run_script becomes a Browser program.
   */
  readonly ptc?: boolean;
  /**
   * The Session's trusted profile keeps operator tools out (a coordinator's main conversation
   * declares `blockOperatorTools`). Browser is withheld as a whole: no Browser tools, and the
   * `skill` tool is not wrapped, so the bound Browser Skill cannot be read through this service
   * either. Absent means the ordinary behaviour.
   */
  readonly operatorToolsBlocked?: boolean;
  readonly desktopCapabilities?: {
    readonly plugins?: readonly {
      readonly name: string;
      readonly source: string;
    }[];
    readonly hostBindings?: readonly {
      readonly pluginName: string;
      readonly hostCapability: { readonly id: string; readonly version: number };
      readonly requiredSkillRuntimeNames: readonly string[];
      readonly allowedSurfaces: readonly NonNullable<BrowserUseTurnCapabilityInput['surface']>[];
    }[];
    readonly skills: readonly {
      readonly name: string;
      readonly content: string;
      readonly location: string;
      readonly sourceKind: string;
    }[];
  };
}

export interface BrowserUseTurnCapability {
  readonly tools: readonly RuntimeTool[];
  readonly requiredSkill?: BrowserUseBoundSkill;
  readonly controlAuthorized: boolean;
}

export interface BrowserUseTurnReminderInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly surface?: BrowserUseTurnCapabilityInput['surface'];
  readonly userPrompt: string;
  readonly allowedExtensionSkillNames?: readonly string[];
  readonly desktopCapabilities?: BrowserUseTurnCapabilityInput['desktopCapabilities'];
}

export interface BrowserUseTurnReminder {
  readonly content: string;
  readonly diagnostic?: Readonly<Record<string, unknown>>;
}

export interface BrowserUseQuestionnaireAdmissionInput {
  readonly session?: { readonly purpose?: string };
  readonly request: Pick<AskQuestionnaireRequest, 'mode' | 'modePayload' | 'requester'> &
    Partial<Pick<AskQuestionnaireRequest, 'id' | 'steps'>>;
  readonly browserHandoff?: {
    id: string;
    onBound(finish: () => Promise<void>): void;
  };
}

interface BrowserUseQuestionnaireAdmissionRejection {
  readonly status: 403;
  readonly code: 'BROWSER_PLUGIN_MANAGED' | 'BROWSER_HANDOFF_UNAVAILABLE';
  readonly message: string;
}

interface BrowserUseReminderCapability {
  buildTurnReminder(input: BrowserUseTurnReminderInput): BrowserUseTurnReminder;
}

export interface BrowserUseTurnToolSafetyGuard {
  readonly beforeToolCall: PiBeforeToolCallHook;
  readonly afterToolCall: (
    input: Parameters<PiAfterToolCallHook>[0],
    signal?: AbortSignal,
  ) => void | Promise<void>;
}

export interface BrowserUseService {
  readonly extension: AgentExtension;
  readonly turnContext: BrowserTurnContextCapability;
  readonly reminders: BrowserUseReminderCapability;
  createTurnToolSafetyGuard(): BrowserUseTurnToolSafetyGuard;
  isAvailable(desktopCapabilities?: BrowserUseTurnCapabilityInput['desktopCapabilities']): boolean;
  resolveTurnCapability(input: BrowserUseTurnCapabilityInput): BrowserUseTurnCapability;
  builtinSkillDescriptor(): BrowserUseBuiltinSkillDescriptor | undefined;
  admitQuestionnaireRequest(
    input: BrowserUseQuestionnaireAdmissionInput,
  ):
    | BrowserUseQuestionnaireAdmissionRejection
    | undefined
    | Promise<BrowserUseQuestionnaireAdmissionRejection | undefined>;
  notifyContextReset(sessionId: string): void;
  clearSession(sessionId: string): void;
  close(): void;
}

import type { RuntimeTool, ToolResult } from '@mavis/agent-core/tools';
import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { hasBrowserHandoffConfirmation } from '@mavis/shared/questionnaire';
import {
  buildLocalBrowserRuntimeTools,
  CONTROL_IN_APP_BROWSER_SKILL_NAME,
  type LocalBrowserAdapter,
  type LocalBrowserSkillSessionStore,
} from '@mavis/agent-tools/desktop';

import { logger } from '../../infra/logging/logger.js';

import {
  isOfficialBrowserUseHostBinding,
  type BrowserUseQuestionnaireAdmissionInput,
  type BrowserUseService,
  type BrowserUseServiceOptions,
  type BrowserUseTurnToolSafetyGuard,
  type BrowserUseTurnCapability,
  type BrowserUseTurnCapabilityInput,
  type BrowserUseBoundSkill,
  type BrowserUseBuiltinSkillDescriptor,
  type BrowserUseTurnReminder,
  type BrowserUseTurnReminderInput,
} from './contracts.js';
import {
  readBrowserUseBuiltinSkillAsset,
  readBrowserUseProgramSkillAsset,
  withBrowserToolName,
} from './assets/browser-skill-asset.js';
import {
  createBrowserUseExtension,
  createBrowserUseTurnToolSafetyGuard,
  isBrowserUseToolingAvailable,
} from './policy.js';
import {
  BROWSER_CONTROL_CONFIG_DISABLED_GUIDANCE,
  buildInAppBrowserContext,
  hasExplicitInAppBrowserOperationIntent,
} from './reminders.js';
import { createBrowserScreenshotPreprocessor } from './assets/screenshot-preprocessor.js';
import type { BrowserScreenshotPreprocessor } from './assets/screenshot-preprocessor.js';
import { BrowserSkillSessionStore, BrowserTurnContextStore } from './session-state.js';
import { createWorkspaceBrowserAssetAdapter } from './assets/workspace-assets.adapter.js';
import { createBrowserUseMetrics, type BrowserUseMetrics } from './browser-use-metrics.js';
import { createBrowserProgramExecutor } from './program/program-executor.js';
import { BrowserProgramStateStore } from './program/state-store.js';

const BROWSER_UNAVAILABLE_GUIDANCE =
  'Browser control is unavailable in this turn. Report the unavailable Browser capability; do not call request_feature_enable.';

type BrowserUseDesktopCapabilities = NonNullable<
  BrowserUseTurnCapabilityInput['desktopCapabilities']
>;
type BrowserUseHostBinding = NonNullable<BrowserUseDesktopCapabilities['hostBindings']>[number];

export class LocalBrowserUseService implements BrowserUseService {
  readonly turnContext = new BrowserTurnContextStore();
  private readonly skillSessionStore = new BrowserSkillSessionStore();
  private readonly requiredSkillByTurn = new Map<string, string>();
  /** Sub-Agent sessions whose Browser is private and closed when the Agent ends. */
  private readonly ephemeralBrowserSessions = new Set<string>();
  private readonly screenshotPreprocessor: BrowserScreenshotPreprocessor;
  private builtinSkillFailed = false;
  private programSkillFailed = false;
  private readonly metrics: BrowserUseMetrics | undefined;
  private readonly programState = new BrowserProgramStateStore();
  private readonly programExecutor = createBrowserProgramExecutor({
    stateStore: this.programState,
  });
  readonly extension = createBrowserUseExtension({
    requiredSkillName: (sessionId, turnId) =>
      this.requiredSkillByTurn.get(turnKey(sessionId, turnId)),
    clearTurn: (sessionId, turnId) => {
      this.requiredSkillByTurn.delete(turnKey(sessionId, turnId));
      this.metrics?.finishTurn(sessionId, turnId);
    },
    notifyLifecycle: (type, sessionId, turnId) => {
      const ephemeral = this.ephemeralBrowserSessions.has(sessionId);
      if (type === 'turn_end') this.ephemeralBrowserSessions.delete(sessionId);
      this.options.adapter?.notifyLifecycle?.({
        type,
        sessionId,
        turnId,
        ...(ephemeral ? { ephemeral: true } : {}),
      });
    },
  });
  readonly reminders = {
    buildTurnReminder: (input: BrowserUseTurnReminderInput) => this.buildTurnReminder(input),
  };

  constructor(private readonly options: BrowserUseServiceOptions) {
    this.screenshotPreprocessor = createBrowserScreenshotPreprocessor({
      getImageEncoding: options.getImageEncoding,
      registerGeneratedAsset: options.registerGeneratedAsset,
    });
    this.metrics = options.metrics ? createBrowserUseMetrics(options.metrics) : undefined;
  }

  isAvailable(desktopCapabilities?: BrowserUseTurnCapabilityInput['desktopCapabilities']): boolean {
    return this.isAvailableForCapabilities(desktopCapabilities);
  }

  createTurnToolSafetyGuard(): BrowserUseTurnToolSafetyGuard {
    return createBrowserUseTurnToolSafetyGuard({
      rejectLegacyFeatureEnable: this.options.activationMode === 'desktop-plugin',
    });
  }

  resolveTurnCapability(input: BrowserUseTurnCapabilityInput): BrowserUseTurnCapability {
    if (input.operatorToolsBlocked === true) {
      // Operator tools are blocked for this Session: hand back the base tools untouched. The
      // wrapped `skill` tool would otherwise serve the bound Browser Skill that the Skill
      // catalog already hides, and Browser tools must not reach the catalog either.
      this.requiredSkillByTurn.delete(turnKey(input.sessionId, input.turnId));
      return { tools: input.baseTools, controlAuthorized: false };
    }
    // PTC on = Browser programs (the provider must declare programOps).
    // ARCHON_BROWSER_PROGRAM=0 is an internal evaluation control only.
    const wantPrograms = input.ptc === true && process.env.ARCHON_BROWSER_PROGRAM !== '0';
    const { skill: requiredSkill, programs } = this.turnSkill(
      this.resolveRequiredSkill(
        input.desktopCapabilities,
        input.allowedExtensionSkillNames,
        input.surface,
      ),
      wantPrograms,
    );
    const key = turnKey(input.sessionId, input.turnId);
    if (requiredSkill) this.requiredSkillByTurn.set(key, requiredSkill.name);
    else this.requiredSkillByTurn.delete(key);

    const baseTools = input.baseTools.map((tool) => {
      if (tool.def.name === 'skill') {
        return wrapBrowserSkillTool(tool, {
          mode: this.options.activationMode,
          requiredSkill,
          receipts: this.skillSessionStore,
        });
      }
      return tool;
    });
    const providerAdapter = this.options.adapter;
    if (!providerAdapter || !requiredSkill) {
      return { tools: baseTools, controlAuthorized: false };
    }
    const browserAdapter = this.createTurnBrowserAdapter(providerAdapter, input);
    const receipt = bindTurnSkillReceipt(this.skillSessionStore, requiredSkill);
    const exposure = this.toolExposure();
    const browserTools = buildLocalBrowserRuntimeTools(browserAdapter, {
      ...(exposure ? { exposure } : {}),
      browserSkillSessionStore: receipt,
      preprocessScreenshot: this.screenshotPreprocessor,
      ...(this.metrics ? { observer: this.metrics } : {}),
      postActionVisualInPtc: () => this.options.readConfig().ptcPostActionScreenshot !== false,
      compactInspect: () => this.options.readConfig().compactInspect === true,
      shortDescription: exposure !== 'full' && this.options.readConfig().compactInspect === true,
      ...(programs ? { programRunner: this.programExecutor } : {}),
    }).map((tool) => bindRequiredSkillDescription(tool, requiredSkill.name));
    return {
      tools: insertBrowserTools(baseTools, browserTools),
      requiredSkill,
      controlAuthorized: true,
    };
  }

  private createTurnBrowserAdapter(
    providerAdapter: LocalBrowserAdapter,
    input: BrowserUseTurnCapabilityInput,
  ): LocalBrowserAdapter {
    // A sub-Agent gets its own private Browser, closed when its turn ends.
    const ephemeral = input.surface === 'task-child';
    if (ephemeral) this.ephemeralBrowserSessions.add(input.sessionId);
    const delegate = ephemeral ? createEphemeralBrowserAdapter(providerAdapter) : providerAdapter;
    const assertLiveAvailability = () =>
      this.options.activationMode === 'explicit-config'
        ? this.isExplicitlyEnabled()
        : this.isProviderAvailable();
    const guardedDelegate = createLiveBrowserUseAdapter(
      delegate,
      assertLiveAvailability,
      !ephemeral &&
        input.bunnyAssignment === true &&
        this.options.activationMode === 'desktop-plugin',
    );
    const workspaceAdapter = createWorkspaceBrowserAssetAdapter(guardedDelegate, {
      workspaceRoot: input.workspaceRoot,
    });
    // Keep the live kill switch outside every action-specific adapter so a
    // revoked Turn performs no workspace I/O before failing closed.
    return createLiveBrowserUseAdapter(workspaceAdapter, assertLiveAvailability);
  }

  builtinSkillDescriptor(): BrowserUseBuiltinSkillDescriptor | undefined {
    return this.readBuiltinSkill();
  }

  admitQuestionnaireRequest(
    input: Parameters<BrowserUseService['admitQuestionnaireRequest']>[0],
  ): ReturnType<BrowserUseService['admitQuestionnaireRequest']> {
    if (input.browserHandoff) {
      if (!parseBunnyAssignmentPurpose(input.session?.purpose)) {
        return {
          status: 403,
          code: 'BROWSER_HANDOFF_UNAVAILABLE',
          message: 'This browser handoff is available only to a task dispatched by Bunny.',
        };
      }
      return this.bindQuestionnaireHandoff(input.request, input.browserHandoff);
    }
    if (
      this.options.activationMode !== 'desktop-plugin' ||
      input.request.mode !== 'feature-enable' ||
      input.request.modePayload?.featureKey !== 'browser-use'
    ) {
      return undefined;
    }
    return {
      status: 403,
      code: 'BROWSER_PLUGIN_MANAGED',
      message:
        'Desktop Browser control is managed by the Browser Use Plugin; the legacy feature-enable card is not accepted.',
    };
  }

  private async bindQuestionnaireHandoff(
    request: BrowserUseQuestionnaireAdmissionInput['request'],
    handoff: NonNullable<BrowserUseQuestionnaireAdmissionInput['browserHandoff']>,
  ): Promise<Awaited<ReturnType<BrowserUseService['admitQuestionnaireRequest']>>> {
    const adapter = this.options.adapter;
    const target = browserHandoffTarget(request);
    const unavailable = {
      status: 403,
      code: 'BROWSER_HANDOFF_UNAVAILABLE',
      message:
        'Release the current Desktop Browser tab before asking the user to operate it. Use one step with single-choice done and cancel options.',
    } as const;
    if (
      this.options.activationMode !== 'desktop-plugin' ||
      adapter?.getCapabilities?.().provider !== 'electron-file-panel' ||
      !target
    ) {
      return unavailable;
    }
    const { context, requestId } = target;
    const args = { handoffId: handoff.id, requestId };
    const execute = async (action: 'bind_handoff' | 'finish_handoff'): Promise<boolean> => {
      try {
        return (await adapter.execute(context, action, args)) === true;
      } catch {
        return false;
      }
    };
    if (!(await execute('bind_handoff'))) return unavailable;
    handoff.onBound(async () => {
      await execute('finish_handoff');
    });
    return undefined;
  }

  notifyContextReset(sessionId: string): void {
    this.skillSessionStore.clearSession(sessionId);
  }

  clearSession(sessionId: string): void {
    this.skillSessionStore.clearSession(sessionId);
    this.screenshotPreprocessor.clearSession(sessionId);
    this.turnContext.clearSession(sessionId);
    this.metrics?.clearSession(sessionId);
    this.programState.clearSession(sessionId);
    for (const key of this.requiredSkillByTurn.keys()) {
      if (key.startsWith(`${sessionId}\0`)) this.requiredSkillByTurn.delete(key);
    }
  }

  close(): void {
    this.skillSessionStore.clear();
    this.screenshotPreprocessor.clear();
    this.turnContext.clear();
    this.metrics?.clear();
    this.requiredSkillByTurn.clear();
    this.programState.clear();
  }

  private buildTurnReminder(input: BrowserUseTurnReminderInput): BrowserUseTurnReminder {
    const inAppBrowser = this.turnContext.read(input.sessionId, input.turnId);
    const browserOperationIntentDetected = hasExplicitInAppBrowserOperationIntent(input.userPrompt);
    if (
      this.options.activationMode === 'desktop-plugin' &&
      (input.surface ?? 'interactive') !== 'interactive'
    ) {
      return {
        content: '',
        diagnostic: {
          browserControlDisabled: true,
          browserOperationIntentDetected,
          browserDisabledGuidanceInjected: false,
          browserSurfaceVisible: inAppBrowser?.visible === true,
          browserSurfaceSelected: inAppBrowser?.selectedTab === true,
          browserControlAuthorized: false,
        },
      };
    }
    const controlAuthorized = this.isAvailableForCapabilities(
      input.desktopCapabilities,
      input.allowedExtensionSkillNames,
      input.surface,
    );
    const browserControlDisabled = !controlAuthorized;
    const browserDisabledGuidanceInjected =
      browserControlDisabled && browserOperationIntentDetected;
    const surfaceVisible = inAppBrowser?.visible === true;
    // Tabs are worth reporting even while the panel is closed: the Agent may reuse one.
    const hasTabs = (inAppBrowser?.tabs?.length ?? 0) > 0;
    const disabledGuidance = resolveDisabledGuidance(
      this.options.activationMode,
      browserDisabledGuidanceInjected,
      this.options.readConfig().browserUseToolingEnabled,
    );
    const content = [
      inAppBrowser && (surfaceVisible || hasTabs)
        ? buildInAppBrowserContext({ ...inAppBrowser, controlAuthorized })
        : '',
      disabledGuidance,
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      content,
      diagnostic: {
        browserControlDisabled,
        browserOperationIntentDetected,
        browserDisabledGuidanceInjected,
        browserSurfaceVisible: surfaceVisible,
        browserSurfaceSelected: inAppBrowser?.selectedTab === true,
        browserControlAuthorized: controlAuthorized,
      },
    };
  }

  private resolveRequiredSkill(
    capabilities: BrowserUseTurnCapabilityInput['desktopCapabilities'],
    allowedExtensionSkillNames?: readonly string[],
    surface: BrowserUseTurnCapabilityInput['surface'] = 'interactive',
  ): BrowserUseBoundSkill | undefined {
    if (!this.isProviderAvailable()) return undefined;
    if (this.options.activationMode === 'explicit-config') {
      return this.readBuiltinSkill();
    }
    return resolveDesktopRequiredSkill(capabilities, allowedExtensionSkillNames, surface);
  }

  /** Select the skill variant that matches this turn's Browser tools. */
  private turnSkill(
    skill: BrowserUseBoundSkill | undefined,
    wantPrograms: boolean,
  ): { skill: BrowserUseBoundSkill | undefined; programs: boolean } {
    if (!skill) return { skill, programs: wantPrograms };
    const programVariant =
      wantPrograms &&
      this.toolExposure() !== 'full' &&
      this.options.adapter?.getCapabilities?.().programOps === true;
    if (this.options.activationMode === 'explicit-config') {
      const programSkill = programVariant ? this.readBuiltinAsset(true) : undefined;
      if (programSkill) return { skill: programSkill, programs: true };
      return {
        skill,
        programs: wantPrograms && !programVariant,
      };
    }
    if (skill.official) {
      return this.officialPluginTurnSkill(skill, wantPrograms, programVariant);
    }
    return { skill, programs: false };
  }

  /**
   * The OFFICIAL Browser Use Plugin resolves its Skill from the built-in asset
   * variants (single-step or program) with `mcp_browser` mapped in place of
   * `browser`. Missing built-in assets fail closed without falling back to the
   * plugin package's Skill file.
   */
  private officialPluginTurnSkill(
    skill: BrowserUseBoundSkill,
    wantPrograms: boolean,
    programVariant: boolean,
  ): { skill: BrowserUseBoundSkill | undefined; programs: boolean } {
    const programAsset = programVariant ? this.readBuiltinAsset(true) : undefined;
    const selected = programAsset ?? this.readBuiltinAsset();
    if (!selected) return { skill: undefined, programs: false };
    return {
      skill: {
        ...skill,
        content: withBrowserToolName(selected.content, 'mcp_browser'),
        location: selected.location,
      },
      programs: programAsset ? true : wantPrograms && !programVariant,
    };
  }

  /**
   * The builtin Skill for explicit CLI/TUI mode.
   */
  private readBuiltinSkill(): BrowserUseBuiltinSkillDescriptor | undefined {
    if (
      this.options.activationMode !== 'explicit-config' ||
      !this.isProviderAvailable() ||
      !this.isExplicitlyEnabled()
    ) {
      return undefined;
    }
    return this.readBuiltinAsset();
  }

  /** A broken program reference disables only programs until the Runtime restarts. */
  private readBuiltinAsset(programs = false): BrowserUseBuiltinSkillDescriptor | undefined {
    if (this.builtinSkillFailed || (programs && this.programSkillFailed)) return undefined;
    const surface = { provider: this.options.adapter?.getCapabilities?.().provider };
    try {
      return programs
        ? readBrowserUseProgramSkillAsset(surface)
        : readBrowserUseBuiltinSkillAsset(surface);
    } catch (error) {
      if (programs) {
        this.programSkillFailed = true;
        logger.warn({ err: error, variant: 'program' }, 'browser.skill_variant_unavailable');
      } else {
        this.builtinSkillFailed = true;
        this.requiredSkillByTurn.clear();
        logger.warn({ err: error }, 'browser.skill_asset_unavailable');
      }
      return undefined;
    }
  }

  private toolExposure(): BrowserUseServiceOptions['toolExposure'] {
    return this.options.activationMode === 'desktop-plugin' ? 'compact' : this.options.toolExposure;
  }

  private isAvailableForCapabilities(
    capabilities: BrowserUseTurnCapabilityInput['desktopCapabilities'],
    allowedExtensionSkillNames?: readonly string[],
    surface?: BrowserUseTurnCapabilityInput['surface'],
  ): boolean {
    return (
      this.resolveRequiredSkill(capabilities, allowedExtensionSkillNames, surface) !== undefined
    );
  }

  private isProviderAvailable(): boolean {
    if (this.builtinSkillFailed) return false;
    const adapter = this.options.adapter;
    if (!adapter) return false;
    const provider = adapter.getCapabilities?.().provider?.trim();
    return provider && provider !== 'electron-file-panel'
      ? true
      : this.options.readConfig().filePanelBrowserEnabled === true;
  }

  private isExplicitlyEnabled(): boolean {
    if (this.builtinSkillFailed) return false;
    const config = this.options.readConfig();
    return isBrowserUseToolingAvailable(
      config.filePanelBrowserEnabled,
      config.browserUseToolingEnabled,
      this.options.adapter?.getCapabilities?.().provider,
    );
  }
}

function resolveDisabledGuidance(
  mode: BrowserUseServiceOptions['activationMode'],
  shouldInject: boolean,
  browserUseToolingEnabled: boolean | undefined,
): string {
  if (!shouldInject) return '';
  // Only the config switch is fixable by the user; a missing provider is not.
  if (mode === 'explicit-config' && browserUseToolingEnabled === false) {
    return BROWSER_CONTROL_CONFIG_DISABLED_GUIDANCE;
  }
  return BROWSER_UNAVAILABLE_GUIDANCE;
}

function resolveDesktopRequiredSkill(
  capabilities: BrowserUseTurnCapabilityInput['desktopCapabilities'],
  allowedExtensionSkillNames: readonly string[] | undefined,
  surface: BrowserUseTurnCapabilityInput['surface'],
): BrowserUseBoundSkill | undefined {
  if (!capabilities || surface !== 'interactive') return undefined;
  const binding = findBrowserUseBinding(capabilities.hostBindings ?? [], surface);
  if (!binding) return undefined;
  const name = binding.requiredSkillRuntimeNames[0];
  if (!name) return undefined;
  if (!isExtensionSkillSelected(allowedExtensionSkillNames, binding.pluginName, name)) {
    return undefined;
  }
  const skill = capabilities.skills.find((candidate) => candidate.name === name);
  if (!skill) return undefined;
  const official =
    isOfficialBrowserUseHostBinding(binding.pluginName, binding.hostCapability) &&
    capabilities.plugins?.some(
      (plugin) =>
        normalizedName(plugin.name) === normalizedName(binding.pluginName) &&
        plugin.source === 'official',
    ) === true;
  return {
    name: skill.name,
    content: skill.content,
    location: skill.location,
    sourceKind: skill.sourceKind,
    official,
  };
}

function findBrowserUseBinding(
  bindings: readonly BrowserUseHostBinding[],
  surface: 'interactive',
): BrowserUseHostBinding | undefined {
  const matches = bindings.filter((binding) => isBrowserUseBinding(binding, surface));
  return matches.length === 1 ? matches[0] : undefined;
}

function isBrowserUseBinding(binding: BrowserUseHostBinding, surface: 'interactive'): boolean {
  return (
    binding.hostCapability.id === 'browser.use' &&
    binding.hostCapability.version === 1 &&
    binding.requiredSkillRuntimeNames.length === 1 &&
    binding.allowedSurfaces.some((allowedSurface) => allowedSurface === surface)
  );
}

function bindTurnSkillReceipt(
  store: BrowserSkillSessionStore,
  skill: BrowserUseBoundSkill,
): LocalBrowserSkillSessionStore {
  return {
    requiredSkillName: skill.name,
    hasLoaded: (sessionId) => store.hasLoaded(sessionId, skill.content),
    markLoaded: (sessionId, content) => store.markLoaded(sessionId, content),
    clearSession: (sessionId) => store.clearSession(sessionId),
  };
}

function wrapBrowserSkillTool(
  tool: RuntimeTool,
  input: {
    readonly mode: BrowserUseServiceOptions['activationMode'];
    readonly requiredSkill?: BrowserUseBoundSkill;
    readonly receipts: BrowserSkillSessionStore;
  },
): RuntimeTool {
  return {
    ...tool,
    impl: {
      async execute(ctx, rawInput, signal, onUpdate) {
        const requested = readSkillName(rawInput);
        const requiredSkill = input.requiredSkill;
        const otherCopy = otherBrowserSkillCopy(requested, requiredSkill?.name);
        if (otherCopy) return otherCopy;
        if (input.mode === 'desktop-plugin' && requested === CONTROL_IN_APP_BROWSER_SKILL_NAME) {
          return missingSkillResult(requested);
        }
        if (
          requiredSkill &&
          requested === requiredSkill.name &&
          isReadableBoundSkill(requiredSkill)
        ) {
          if (signal?.aborted) throw new Error('Operation aborted');
          const loadedSkills = (ctx as { readonly loadedSkills?: Set<string> }).loadedSkills;
          loadedSkills?.add(requested);
          input.receipts.markLoaded(ctx.sessionId, requiredSkill.content);
          return boundSkillResult(requiredSkill);
        }
        if (input.mode === 'explicit-config' && requested === CONTROL_IN_APP_BROWSER_SKILL_NAME) {
          return missingSkillResult(requested);
        }
        return tool.impl.execute(ctx, rawInput as never, signal, onUpdate);
      },
    },
  };
}

/**
 * Another copy of the Browser Skill: the native asset where the Plugin binds
 * Browser, or a Plugin copy (`<plugin>:control-in-app-browser`) where the
 * native Browser runs (one evaluation run: 4 tasks per arm loaded the Plugin copy
 * and then hit SKILL_REQUIRED). The bodies differ (the Plugin copy drives
 * `mcp_browser`), so the result names the copy this turn's Browser needs
 * instead of loading the other one.
 */
function otherBrowserSkillCopy(
  requested: string | undefined,
  requiredSkillName: string | undefined,
): ToolResult | undefined {
  if (!requested || !requiredSkillName || requested === requiredSkillName) return undefined;
  const isCopy =
    requested === CONTROL_IN_APP_BROWSER_SKILL_NAME ||
    requested.endsWith(`:${CONTROL_IN_APP_BROWSER_SKILL_NAME}`);
  return isCopy ? otherBrowserSkillCopyResult(requested, requiredSkillName) : undefined;
}

function otherBrowserSkillCopyResult(requested: string, requiredSkillName: string): ToolResult {
  const text = `Not loaded: \`${requested}\` is another copy of the Browser Skill, written for a different Browser tool, and does not unlock the Browser of this session. Load \`${requiredSkillName}\` with the skill tool instead, as the only tool call of that step.`;
  return {
    tool_name: 'skill',
    text,
    content: [{ type: 'text', text }],
    details: {
      kind: 'skill',
      skill: requested,
      found: false,
      readable: false,
      owner: 'browser-use-v2',
      requiredSkill: requiredSkillName,
    },
  };
}

function isReadableBoundSkill(skill: BrowserUseBoundSkill): skill is BrowserUseBoundSkill & {
  readonly content: string;
  readonly location: string;
  readonly sourceKind: string;
} {
  return (
    typeof skill.content === 'string' &&
    typeof skill.location === 'string' &&
    typeof skill.sourceKind === 'string'
  );
}

function boundSkillResult(
  skill: BrowserUseBoundSkill & {
    readonly content: string;
    readonly location: string;
    readonly sourceKind: string;
  },
): ToolResult {
  const header = [`# Skill: ${skill.name}`, `Location: ${skill.location}`];
  const text = `${header.join('\n')}\n\n${skill.content}`;
  return {
    tool_name: 'skill',
    text,
    content: [{ type: 'text', text }],
    details: {
      kind: 'skill',
      skill: skill.name,
      found: true,
      readable: true,
      owner: 'browser-use-v2',
      source: skill.sourceKind,
      location: skill.location,
    },
  };
}

function missingSkillResult(name: string): ToolResult {
  const text = `Local skill not found: ${name}`;
  return {
    tool_name: 'skill',
    text,
    content: [{ type: 'text', text }],
    details: { kind: 'skill', skill: name, found: false, readable: false, owner: 'desktop' },
  };
}

function insertBrowserTools(
  baseTools: readonly RuntimeTool[],
  browserTools: readonly RuntimeTool[],
): readonly RuntimeTool[] {
  const names = new Set(baseTools.map((tool) => tool.def.name));
  for (const tool of browserTools) {
    if (names.has(tool.def.name)) {
      throw new Error(`Browser Use tool conflicts with an existing tool: ${tool.def.name}`);
    }
    names.add(tool.def.name);
  }
  const insertion = baseTools.reduce(
    (index, tool, current) =>
      tool.def.name === 'web_fetch' || tool.def.name === 'web_search' ? current + 1 : index,
    0,
  );
  return [...baseTools.slice(0, insertion), ...browserTools, ...baseTools.slice(insertion)];
}

function bindRequiredSkillDescription(tool: RuntimeTool, requiredSkillName: string): RuntimeTool {
  if (requiredSkillName === CONTROL_IN_APP_BROWSER_SKILL_NAME) return tool;
  return {
    ...tool,
    def: {
      ...tool.def,
      description: tool.def.description.replaceAll(
        `\`${CONTROL_IN_APP_BROWSER_SKILL_NAME}\``,
        `\`${requiredSkillName}\``,
      ),
    },
  };
}

function readSkillName(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const name = Reflect.get(value, 'name');
  return typeof name === 'string' ? name.trim() : undefined;
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

function isExtensionSkillSelected(
  selected: readonly string[] | undefined,
  pluginName: string,
  skillName: string,
): boolean {
  if (selected === undefined) return true;
  const name = normalizedName(skillName);
  const qualified = `${normalizedName(pluginName)}:${name}`;
  return selected.some((candidate) => {
    const normalized = normalizedName(candidate);
    return normalized === name || normalized === qualified;
  });
}

function normalizedName(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function createEphemeralBrowserAdapter(delegate: LocalBrowserAdapter): LocalBrowserAdapter {
  const getCapabilities = delegate.getCapabilities?.bind(delegate);
  return {
    ...(getCapabilities ? { getCapabilities } : {}),
    // run_script's program_start/program_end reach the provider here, marked like its ops.
    notifyLifecycle: (event) => delegate.notifyLifecycle?.({ ...event, ephemeral: true }),
    execute: (ctx, action, input, signal) =>
      delegate.execute({ ...ctx, browserEphemeral: true }, action, input, signal),
  };
}

function browserHandoffTarget(request: BrowserUseQuestionnaireAdmissionInput['request']) {
  const { sessionId, runId: turnId, toolCallId } = request.requester ?? {};
  if (!sessionId || !turnId || !toolCallId || !request.id || !isBrowserHandoffQuestion(request))
    return undefined;
  return { context: { sessionId, turnId, toolCallId }, requestId: request.id };
}

function isBrowserHandoffQuestion(
  request: BrowserUseQuestionnaireAdmissionInput['request'],
): boolean {
  return (
    (request.mode ?? 'questionnaire') === 'questionnaire' &&
    hasBrowserHandoffConfirmation(request.steps)
  );
}

function createLiveBrowserUseAdapter(
  delegate: LocalBrowserAdapter,
  isAvailable: () => boolean,
  bunnyHandoff = false,
): LocalBrowserAdapter {
  const getCapabilities = delegate.getCapabilities?.bind(delegate);
  return {
    ...(getCapabilities ? { getCapabilities } : {}),
    // Lifecycle is not gated: a program_end must reach the provider even after revocation.
    notifyLifecycle: (event) => delegate.notifyLifecycle?.(event),
    async execute(ctx, action, input, signal) {
      if (!isAvailable()) {
        throw new Error(
          'BROWSER_CONTROL_DISABLED: Browser control permission was disabled during this turn.',
        );
      }
      return delegate.execute(
        bunnyHandoff && action === 'release_tab' ? { ...ctx, bunnyBrowserHandoff: true } : ctx,
        action,
        input,
        signal,
      );
    },
  };
}

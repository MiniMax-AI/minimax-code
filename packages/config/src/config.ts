import { parseMiniAppSuggestionConfig } from './miniapp-suggestion-config.js';
import {
  defaultPresetBaseURLs,
  isManagedPresetBaseUrl,
  managedPresetDiskUpdate,
  ON_DISK_PRESET_BASE_URLS,
  PRESET_BASE_URLS,
} from './managed-preset-urls.js';
import { MINIMAX_FIRST_RUN_DEFAULT_MODEL_ID, MINIMAX_MODELS } from './minimax-model-catalog.js';
import {
  QUOTA_AUTO_RESUME_DEFAULTS,
  parseQuotaAutoResumeConfig,
  type QuotaAutoResumeConfig,
} from './quota-auto-resume-config.js';
import { parseMergeRequestsConfig, type MergeRequestsConfig } from './merge-requests-config.js';
import {
  AGENT_STOP_DETECTOR_DEFAULTS,
  parseAgentStopDetectorConfig,
  type AgentStopDetectorConfig,
} from './agent-stop-detector-config.js';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { configFileSignature } from './config-file-signature.js';
import { createSectionFallback } from './config-section-fallback.js';
import {
  COMPACTION_CONFIG_DEFAULTS,
  parseCompactionConfig,
  type CompactionConfig,
  type CompactionModelMode,
} from './compaction-config.js';
import { parseContextManagementConfig } from './context-management-config.js';
import {
  fileSha256,
  reportConfigIssues,
  type ConfigFileWrite,
  readConfigFileForResolve,
  holdsOnlyDefaults,
  readConfigTextWithSha256,
  snapshotConfigFile,
  textSha256,
  trackConfigFileLifecycle,
  withWholeFileFallback,
} from './config-file-state.js';
import {
  parseNotificationsConfig,
  parsePluginsConfig,
  parsePluginAppearanceStartupFault,
  readableForbiddenPlugins,
  parseStartupRecoveryFault,
  parseTestFault,
  type PluginAppearanceStartupFaultConfig,
} from './config-section-parsers.js';
import { restrictConfigFileSync, writePrivateConfigFileSync } from './private-config-file.js';
import {
  parseConfigText,
  serializeConfigPreservingComments,
} from './comment-preserving-config-write.js';
import { resolveRunawayGuardConfig, type RunawayGuardSettings } from './runaway-guard-config.js';
import {
  freshInstallMemoryConfig,
  MEMORY_V2_DEFAULTS,
  migrateLegacyMemoryOffToV2,
  parseMemoryConfig,
  type MemoryConfig,
} from './memory-config.js';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { parseTuiConfig, type TuiConfig } from './tui-config.js';
import {
  applyManagedMinimaxContextLimits,
  applyRequiredProviderOverrides,
  migrateLegacyByokProvidersOnDisk,
  restrictLegacyByokBackups,
  normalizeLegacyThinkingEfforts,
  parseCustomProvidersConfig,
  parseMinimaxApiConfig,
  parseModelContextLimits,
  type RequiredProviderOverrideDeps,
} from './byok-config.js';
import { parseExplicitPtc, type PtcConfigFields } from './ptc-default-config.js';
import { parseReviewConfig } from './review-config.js';
import { parseBunnyConfig, type BunnyConfig } from './bunny-local-config.js';
import { parseDiagnosticsConfig, type DiagnosticsConfig } from './diagnostics-config.js';
import { parseWorktreeConfig, type WorktreeConfig } from './worktree-config.js';
import { parseOpenCodeAdapterConfig } from './opencode-config.js';
import type { AsrConfig } from './asr.js';
import { parseExplicitEnabled, type NextStepBoxConfig } from './prompt-suggestion-config.js';
import type { GenUiConfig } from './gen-ui-config.js';
import { ASR_DEFAULTS, parseAsrConfig } from './asr.js';
import { parsePermissionConfig, type PermissionConfig } from './permission-config.js';

import {
  parseSkillEvolveConfig,
  SKILL_EVOLVE_CONFIG_DEFAULTS,
  type SkillEvolveConfig,
} from './skill-evolve-config.js';
import { DEFAULT_SKILLS_CONFIG, parseSkillsConfig, type SkillsConfig } from './skills-config.js';
import {
  DEFAULT_AGENT_RUNTIME_FRAMEWORK,
  parseAgentRuntimeConfig,
  type AgentRuntimeConfig,
} from './agent-runtime-config.js';
import { resolveDataDir } from './data-dir.js';
import type { ProviderAuthMode } from './provider-auth-mode.js';
import { parseAgentsConfig, type AgentsConfig } from './agent-capabilities.js';
import {
  ASK_USER_CONFIG_DEFAULTS,
  parseAskUserConfig,
  type AskUserConfig,
} from './ask-user-config.js';
import {
  DATA_CONTRIBUTION_CONFIG_DEFAULTS,
  parseDataContributionConfig,
  type DataContributionConfig,
} from './data-contribution-config.js';
import { GOAL_CONFIG_DEFAULTS, parseGoalConfig, type GoalConfig } from './goal-config.js';
import { parseAdvisorConfigFields, type AdvisorConfigFields } from './advisor-config.js';
import { parsePluginRecommendationConfig } from './plugin-recommendation-config.js';
import {
  TOOL_RESULT_COMPACTION_DEFAULTS,
  parseToolResultCompactionConfig,
  type ToolResultCompactionSettings,
} from './tool-result-compaction-config.js';
import { parseMcpToolSearchConfig, type McpToolSearchConfig } from './mcp-tool-search-config.js';
import {
  parseStorageRetentionConfig,
  type StorageRetentionConfig,
} from './storage-retention-config.js';
import {
  REQUEST_MEDIA_DEFAULTS,
  parseRequestMediaConfig,
  type RequestMediaSettings,
} from './request-media-config.js';
import {
  BROWSER_CONFIG_DEFAULTS,
  parseBrowserConfig,
  type BrowserConfig,
} from './browser-config.js';
import {
  parseSandboxConfig,
  SANDBOX_CONFIG_DEFAULTS,
  type SandboxConfig,
} from './sandbox-config.js';
import {
  parseSubagentConfig,
  SUBAGENT_CONFIG_DEFAULTS,
  type SubagentConfig,
} from './subagent-config.js';
import { betaResolutionContextFor } from './beta-resolution-context.js';

export {
  betaResolutionContextFor,
  currentBetaResolutionContext,
  productionBetaResolutionContext,
} from './beta-resolution-context.js';

export type { TuiConfig, TuiCustomStatusLineConfig } from './tui-config.js';
export type { McpToolSearchConfig } from './mcp-tool-search-config.js';
export type { StorageRetentionConfig } from './storage-retention-config.js';

export { MEMORY_V2_DEFAULTS } from './memory-config.js';
export type {
  DailyDigestConfig,
  MemoryConfig,
  MemoryReasoningEffort,
  MemoryV2Config,
} from './memory-config.js';

/** Set to `true` by esbuild during `pnpm build:npm`; undefined in dev (tsx). */
declare const __IS_NPM_BUILD__: boolean | undefined;

function isLegacyRuntimeEnvAllowed(): boolean {
  return process.env.__MAVIS_ALLOW_LEGACY_RUNTIME_ENV === '1';
}

// ---------------------------------------------------------------------------
// Runtime environment types & helpers (MAVIS_* plus Electron cold-start fallbacks)
// ---------------------------------------------------------------------------

export type MavisRegion = 'cn' | 'en';
export type MavisBuildEnv = 'test' | 'prod' | 'dev' | 'staging';

// Electron loads config before local-runtime's managed-env bootstrap copies NEXT_PUBLIC_*
// into MAVIS_*, so the first (sticky) beta-flag read needs this mapping; dev builds use `test`.
const ELECTRON_BUILD_ENV_TO_RUNTIME: Readonly<Record<string, MavisBuildEnv>> = {
  dev: 'test',
  test: 'test',
  staging: 'staging',
  prod: 'prod',
};

function isValidRuntimeRegion(value: string | undefined): value is MavisRegion {
  return value === 'cn' || value === 'en';
}

function isValidRuntimeBuildEnv(value: string | undefined): value is MavisBuildEnv {
  return value === 'test' || value === 'prod' || value === 'dev' || value === 'staging';
}

export function getRuntimeRegion(): MavisRegion {
  const val = process.env.MAVIS_REGION;
  if (isValidRuntimeRegion(val)) return val;

  if (isElectronProcess()) {
    const locale = process.env.NEXT_PUBLIC_LOCALE;
    if (locale === 'zh') return 'cn';
    if (locale === 'en') return 'en';
  }

  return 'en';
}

export function getRuntimeBuildEnv(): MavisBuildEnv {
  const val = process.env.MAVIS_BUILD_ENV;
  if (isValidRuntimeBuildEnv(val)) return val;

  if (isElectronProcess()) {
    const nextBuildEnv = process.env.NEXT_PUBLIC_BUILD_ENV;
    const mapped =
      nextBuildEnv &&
      Object.prototype.hasOwnProperty.call(ELECTRON_BUILD_ENV_TO_RUNTIME, nextBuildEnv)
        ? ELECTRON_BUILD_ENV_TO_RUNTIME[nextBuildEnv]
        : undefined;
    if (mapped) return mapped;
  }

  return 'dev';
}

/**
 * Whether this process is running inside the managed runtime (Electron app or
 * packaged desktop runtime).
 *
 * Detection priority:
 *   1. Explicit __MAVIS_RUNTIME_MANAGED env var ('1'/'0') — for overrides
 *      - '1': force-enable (e.g. `__MAVIS_RUNTIME_MANAGED=1 pnpm dev` to test C-end locally)
 *      - '0': force-disable (used by internal/no-safety Electron builds to opt out)
 *   2. Auto-detect Electron (main process or ELECTRON_RUN_AS_NODE=1 helpers)
 *   3. Auto-detect production build (MAVIS_BUILD_ENV=prod)
 *   4. Default: false (pnpm dev / npm package)
 *
 * C-end features (safety hooks, remote models, managed token injection,
 * remote skill hub) should ONLY activate when this returns true.
 */
export function isManagedRuntime(): boolean {
  if (hasCliFlag('managed')) return true;
  const explicit = process.env.__MAVIS_RUNTIME_MANAGED;
  if (explicit === '1') return true;
  if (explicit === '0') return false;

  if (isElectronProcess()) return true;

  if (getRuntimeBuildEnv() === 'prod' || getRuntimeBuildEnv() === 'staging') return true;

  return false;
}

function isElectronProcess(): boolean {
  const versions = process.versions as NodeJS.ProcessVersions & { electron?: string };
  // ELECTRON_RUN_AS_NODE is kept for older helper subprocesses. The unified
  // local runtime runs inside Electron main and intentionally clears it.
  return process.env.ELECTRON_RUN_AS_NODE === '1' || typeof versions.electron === 'string';
}

export type PresetKey = `${MavisRegion}-${MavisBuildEnv}`;

export function getRuntimePresetKey(): PresetKey {
  return `${getRuntimeRegion()}-${getRuntimeBuildEnv()}` as PresetKey;
}

export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'auto' | 'off';

/** Upstream-defined reasoning effort stored verbatim for model configuration. */
export type EffortLevel = string;

export interface ThinkingConfig {
  /** User-defined choices exposed by the message input model selector. */
  effortOptions?: EffortLevel[];
  /** Explicit provider default. Managed models receive this from Apollo. */
  defaultEffort?: EffortLevel;
}

export type ModelThinkingMode = 'switchable' | 'forced_on' | 'forced_off' | 'hidden';

export interface ModelThinkingConfig {
  /** Frontend thinking toggle display mode from remote model capability config. */
  mode?: ModelThinkingMode;
  /** Initial switch state for switchable models. Expected values: "true" or "false". */
  default_value?: string;
}

export interface SSEErrorPushConfig {
  /** Whether to publish history API errors to global SSE (`system.error`). */
  history: boolean;
  /** Whether to publish stream pipeline errors to global SSE (`system.error`). */
  stream: boolean;
}
export {
  isProposalEligibleAgent,
  type SkillEvolveConfig,
  type SkillEvolveInSessionConfig,
  type SkillEvolveLifecycleConfig,
  type SkillEvolveProposalConfig,
} from './skill-evolve-config.js';

export interface NotificationsConfig {
  /** Alert root session when a branch session finishes without reporting. Default: false. */
  branchFinish?: boolean;
}

export interface PluginsConfig {
  /** Actual plugin names, trimmed, NFKC-normalized and lowercased with en-US; no display names or marketplace selectors. */
  forbidden: string[];
  /**
   * Set when the `plugins` section was invalid: the deny-list could not be
   * read, so this launch loads official plugins only (fail closed).
   */
  onlyOfficial?: boolean;
}

export interface SessionRotateConfig {
  /**
   * Master switch for session rotation (Main and Branch).
   * When false, `POST /api/agent/:name/session/rotate` returns 403 FEATURE_DISABLED.
   * Default: true. Set to false to disable rotation entirely.
   */
  enabled: boolean;

  /**
   * Lookback window used by rotate bootstrap to list recently active sessions.
   * Sessions with updatedAt within this many hours are shown to the new session
   * so it can explain why follow-up messages may arrive after rotation.
   *
   * Default: 12. Valid range: positive finite number.
   */
  activeSessionLookbackHours: number;
}

export type { AgentStopDetectorConfig } from './agent-stop-detector-config.js';

export type * from './asr.js';
// ── Beta Features ────────────────────────────────────────────────

/**
 * Centralized switches for beta/experimental features.
 * Each feature is declared in `BETA_FEATURE_DEFS` with one default visibility
 * and one explicit-configuration ceiling.
 *
 * ```yaml
 * beta:
 *   autoMemory: false
 *   skillEvolve: false
 *   browserBridge: false
 *   filePanelBrowser: false
 *   filePanelBrowserMultiTab: false
 *   browserUseTooling: false
 *   browserAgentCursor: false
 *   browserReadV2: false
 *   desktopPlanMode: true
 *   desktopPlanModeAgentEntry: false
 *   ptc: false
 *   ptcScripts: false
 *   ptcStore: false
 *   taskHistoryProjectGrouping: false
 *   threadGoal: false
 *   mcodeTools: false
 *   codexOAuth: false
 *   modelAccess: false
 *   advisor: false
 * ```
 */
export interface BetaConfig {
  /** Auto-memory extraction + daily digest + session promoter. */
  autoMemory: boolean;
  /**
   * Skill self-evolution — signal collection, scanning, editor spawning,
   * and the nightly evolve cron.
   *
   * `defaultVisibility: 'test', configurableVisibility: 'online'` — dev/test
   * ships ON by default so contributors get the feedback loop without extra
   * setup; production ships OFF by default and requires `beta.skillEvolve:
   * true` opt-in (model gating + nightly cron + filesystem writes are
   * non-trivial side effects that prod users should explicitly accept).
   *
   * Note: `skillEvolveBuiltinMr` is the finer-grained gate for the built-in
   * MR path specifically; it is configurable only through the test channel
   * and is relevant only when this parent gate is on.
   */
  skillEvolve: boolean;
  /**
   * Built-in skill evolution via MR — when set, the nightly evolver may
   * dispatch a worker that opens a GitLab MR against the daemon source repo
   * for each built-in skill needing changes. Gated separately from
   * `skillEvolve` so users with a source repo (dev installs) can still opt
   * out of MR-driven built-in evolution while keeping user/agent/project
   * skill evolution enabled. Its visibility ceiling is `test` because prod
   * npm installs have no source repo to push to.
   */
  skillEvolveBuiltinMr: boolean;
  /**
   * v3 skill creation proposal pipeline — session-end fallback re-prompt
   * asks eligible agents to reflect on whether the just-finished session
   * revealed a reusable pattern worth crystallizing into a new skill.
   * Wires up the ProposalStore CRUD and the fallback prompt's "proposal"
   * section. `defaultVisibility: 'test', configurableVisibility: 'online'`:
   * dev/test ships ON by default so contributors collect proposals
   * automatically; prod ships OFF and requires `beta.skillProposal: true`
   * opt-in (extra session-end LLM tokens + ProposalStore writes are
   * explicit-consent surface).
   */
  skillProposal: boolean;
  /**
   * Browser bridge HTTP API and UI panel — drives a real Chrome session via
   * the Mavis Browser Bridge extension (logged-in sites, persistent cookies,
   * extensions). `defaultVisibility: 'test', configurableVisibility:
   * 'online'` — ships ON in dev/test for daily use and OFF in prod by
   * default; prod users opt in via `beta.browserBridge: true` once they've
   * installed the Chrome extension and confirmed the broker socket.
   */
  browserBridge: boolean;
  /**
   * FilePanel embedded browser — an Electron-only WebContentsView target
   * shown inside the right-side panel. Both visibility fields are `online`,
   * so it ships ON by default in every environment while retaining
   * `beta.filePanelBrowser: false` as an emergency kill switch.
   */
  filePanelBrowser: boolean;
  /**
   * Multiple logical tabs inside the FilePanel embedded browser.
   *
   * Both visibility fields are `online`, so it ships ON by default in every
   * environment while retaining `beta.filePanelBrowserMultiTab: false` as an
   * emergency rollback to the established single-tab behavior.
   */
  filePanelBrowserMultiTab: boolean;
  /**
   * Browser tool/Skill switch. The TUI is on unless its config.yaml sets `false`;
   * Desktop activation is Plugin-managed.
   */
  browserUseTooling: boolean;
  /**
   * Visible pointer animation for model-driven Browser click, double-click,
   * and hover actions. Kept separate from both the CLI/TUI
   * `browserUseTooling` switch and Desktop Plugin activation so Browser Use
   * can remain available while the presentation layer is rolled out safely.
   *
   * Both visibility fields are `online`, so dev/test, Preview, Inside, and
   * external production builds show the pointer by default. An explicit
   * `beta.browserAgentCursor: false` remains available as a kill switch.
   */
  browserAgentCursor: boolean;
  /**
   * Browser read v2: DOM reads (`query` kind "dom", `get_dom`,
   * `all: true` matches) carry live form-control state — current value,
   * checked, selected — and inspect records add `value` / `checked` /
   * `selectedText` for input, textarea and select. Credential fields (see
   * browser-core `isCredentialControl`) never expose a value. Resolved through
   * `resolveBrowserReadV2`, where `ARCHON_BETA_BROWSER_READ_V2` overrides this
   * value. `defaultVisibility: 'none', configurableVisibility: 'online'` —
   * every channel keeps today's attribute-only output until explicitly
   * enabled with `beta.browserReadV2: true`.
   */
  browserReadV2: boolean;
  /**
   * Desktop Plan Mode. Available online by default, with explicit `false` as
   * an emergency kill switch for new entry. Runtime owners must keep exit and
   * persisted-state recovery available while this switch is off.
   */
  desktopPlanMode: boolean;
  /**
   * Model-facing Desktop Plan Mode entry guidance and `EnterPlanMode` tool.
   * Kept separate from `desktopPlanMode` so users retain manual `/plan` and
   * composer entry while Agent-initiated entry stays opt-in.
   *
   * `defaultVisibility: 'none', configurableVisibility: 'online'` — every
   * channel starts with Agent entry disabled; explicit `true` is available as
   * a controlled rollback while the parent Plan Mode switch remains enabled.
   */
  desktopPlanModeAgentEntry: boolean;
  /**
   * Programmatic Tool Calling for eligible local root conversations. Read only when a
   * conversation is created or has just compacted: the conversation keeps that run mode
   * (`toolCallMode`) so toggling this never rewrites an existing prompt prefix.
   */
  ptc: boolean;
  /**
   * Saving a working `run_code` program as a reusable script file — the
   * `save_run_code_script` tool, the saved-script catalog reminder, and the
   * `import()` loader that lets a later `run_code` call run one by `path`.
   * A narrower gate than `ptc`: PTC itself stays available while this is off,
   * and `run_code` then behaves exactly as it did before script files existed.
   *
   * Same rollout as `ptc`: on by default everywhere except the public
   * production build. Read once when the runtime starts, never mid-Session,
   * because the switch changes the run_code child tool list and therefore the
   * prompt prefix. It has no Desktop or TUI settings entry: config.yaml only.
   */
  ptcScripts: boolean;
  /**
   * PTC session store: the `store` / `load` globals of `run_code`. Same rollout as `ptc`
   * (public production build OFF); read once at runtime startup, so toggling needs a restart.
   */
  ptcStore: boolean;
  /**
   * Legacy OpenCode keep-alive pool. New local sessions do not use this path,
   * but the daemon package remains in the workspace compile surface while old
   * opencode sessions are still resumable through the legacy boundary.
   */
  keepAlive: boolean;
  /**
   * Memory prompt override via filesystem — when enabled, memory-related
   * LLM prompts check `{dataDir}/internal/prompts/{name}.md` first.
   * If the file exists, its content replaces the hardcoded prompt entirely.
   * Its visibility ceiling is `test` because prompt file paths are not yet
   * stable for end-users.
   */
  promptOverride: boolean;
  asr: boolean;
  /**
   * Sidebar Task History project-grouping overflow entry (`recents` ↔
   * `projects`). Replaces the prior `isWebVariant` platform gate. Hydrated
   * from `beta?.taskHistoryProjectGrouping === true` (strict); fail-closed
   * keeps trigger hidden + `viewMode` locked to `recents`. Both visibility
   * fields are `online`, keeping the desktop selector available by default in
   * every channel. See runtime-flags.ts.
   */
  taskHistoryProjectGrouping: boolean;
  /**
   * Thread Goal UI, tools, accounting, and auto-continuation. Dev/test and
   * internal prod builds default ON for dogfooding; external and inside prod
   * builds default OFF but can be explicitly enabled with
   * `beta.threadGoal: true` in config.yaml.
   */
  threadGoal: boolean;
  /**
   * Bundled mcode-tools CLI and Electron Device Flow integration. Packaged
   * dev/test/staging/prod builds default ON on macOS/Linux/Windows. An explicit
   * config.yaml false value may opt any supported build out. This switch does
   * not control native web_search; Electron, TUI and CLI use the native tool
   * without starting the built-in Matrix MCP.
   */
  mcodeTools: boolean;
  /**
   * OpenAI Codex OAuth 桌面模型设置入口在所有构建环境和发布包中默认开启。
   * `beta.codexOAuth: false` 显式关闭入口。供应商配置保存在 `config.yaml`，
   * OAuth 凭据保存在 `<dataDir>/codex-auth.json`。
   */
  codexOAuth: boolean;
  /**
   * Agent model access (subscription sign-in, remote extensions, local API import).
   * Internal builds only; when off the runtime creates no model access owner or request.
   */
  modelAccess: boolean;
  /**
   * The advisor tool and its model selection. Released to every channel; an explicit
   * `beta.advisor: false` still turns it off.
   */
  advisor: boolean;
  /**
   * Dedicated context-compaction model. It decides the default `compaction.modelMode` and
   * gates the Desktop settings row; an explicit `compaction.modelMode` still wins.
   */
  compactionModel: boolean;
}

export type FeatureVisibility = 'none' | 'test' | 'internal' | 'online';
export type FeatureChannel = Exclude<FeatureVisibility, 'none'>;
export type BetaBuildVariant = 'internal' | 'inside';

export interface BetaFeatureDef {
  /** Furthest channel where the feature is enabled without explicit config. */
  defaultVisibility: FeatureVisibility;
  /** Exact build environments where the feature is enabled without explicit config. */
  defaultBuildEnvironments?: readonly MavisBuildEnv[];
  /** Platforms where any default rollout may enable the feature. */
  defaultPlatforms?: readonly NodeJS.Platform[];
  /**
   * 构建变体（internal / inside）默认开启的特性，与 buildEnv 无关：变体标志由打包车道注入，
   * internal 包的后端环境是预发，仍应保留内部包的默认特性面。
   */
  defaultBuildVariants?: readonly BetaBuildVariant[];
  /** Furthest channel where explicit `true` may enable the feature. */
  configurableVisibility: FeatureVisibility;
}

export const VISIBILITY_RANK: Readonly<Record<FeatureVisibility, number>> = {
  none: 0,
  test: 1,
  internal: 2,
  online: 3,
};

const BUILD_VARIANT_VISIBILITY: Readonly<Record<BetaBuildVariant, FeatureChannel>> = {
  internal: 'internal',
  inside: 'online',
};

/**
 * Fail fast when a feature's default rollout is wider than its opt-in ceiling.
 * Silently correcting this would hide a release-policy error and could expose a
 * feature to a broader channel than intended.
 */
export function assertBetaFeatureDefinitions(defs: Readonly<Record<string, BetaFeatureDef>>): void {
  for (const [feature, def] of Object.entries(defs)) {
    if (VISIBILITY_RANK[def.defaultVisibility] > VISIBILITY_RANK[def.configurableVisibility]) {
      throw new Error(
        `Invalid beta feature definition "${feature}": defaultVisibility ` +
          `(${def.defaultVisibility}) must not exceed configurableVisibility ` +
          `(${def.configurableVisibility})`,
      );
    }
    for (const variant of def.defaultBuildVariants ?? []) {
      const variantVisibility = BUILD_VARIANT_VISIBILITY[variant];
      if (VISIBILITY_RANK[variantVisibility] > VISIBILITY_RANK[def.configurableVisibility]) {
        throw new Error(
          `Invalid beta feature definition "${feature}": defaultBuildVariant ` +
            `(${variant}) must not exceed configurableVisibility ` +
            `(${def.configurableVisibility})`,
        );
      }
    }
    for (const buildEnv of def.defaultBuildEnvironments ?? []) {
      const buildEnvVisibility: FeatureChannel = buildEnv === 'prod' ? 'online' : 'test';
      if (VISIBILITY_RANK[buildEnvVisibility] > VISIBILITY_RANK[def.configurableVisibility]) {
        throw new Error(
          `Invalid beta feature definition "${feature}": defaultBuildEnvironment ` +
            `(${buildEnv}) must not exceed configurableVisibility ` +
            `(${def.configurableVisibility})`,
        );
      }
    }
  }
}

export const BETA_FEATURE_DEFS = {
  autoMemory: { defaultVisibility: 'online', configurableVisibility: 'online' },
  skillEvolve: { defaultVisibility: 'test', configurableVisibility: 'online' },
  skillEvolveBuiltinMr: { defaultVisibility: 'none', configurableVisibility: 'test' },
  skillProposal: { defaultVisibility: 'test', configurableVisibility: 'online' },
  browserBridge: { defaultVisibility: 'test', configurableVisibility: 'online' },
  filePanelBrowser: { defaultVisibility: 'online', configurableVisibility: 'online' },
  filePanelBrowserMultiTab: { defaultVisibility: 'online', configurableVisibility: 'online' },
  browserUseTooling: { defaultVisibility: 'online', configurableVisibility: 'online' },
  browserAgentCursor: { defaultVisibility: 'online', configurableVisibility: 'online' },
  browserReadV2: { defaultVisibility: 'none', configurableVisibility: 'online' },
  desktopPlanMode: { defaultVisibility: 'online', configurableVisibility: 'online' },
  desktopPlanModeAgentEntry: { defaultVisibility: 'none', configurableVisibility: 'online' },
  // On by default everywhere except the public production build: dev/test/staging through the
  // test channel, Internal and inside packages through their build variant. An explicit `false`
  // always wins, and explicit `true` still opts a production install in.
  ptc: {
    defaultVisibility: 'test',
    defaultBuildVariants: ['internal', 'inside'],
    configurableVisibility: 'online',
  },
  // Same rollout as `ptc`: it gates the saved run_code script files (the
  // `save_run_code_script` tool, the catalog reminder and the `import()`
  // loader), which are only reachable from a PTC Turn anyway.
  ptcScripts: {
    defaultVisibility: 'test',
    defaultBuildVariants: ['internal', 'inside'],
    configurableVisibility: 'online',
  },
  ptcStore: {
    defaultVisibility: 'test',
    defaultBuildVariants: ['internal', 'inside'],
    configurableVisibility: 'online',
  },
  keepAlive: { defaultVisibility: 'test', configurableVisibility: 'test' },
  promptOverride: { defaultVisibility: 'test', configurableVisibility: 'test' },
  asr: { defaultVisibility: 'online', configurableVisibility: 'online' },
  taskHistoryProjectGrouping: { defaultVisibility: 'online', configurableVisibility: 'online' },
  threadGoal: { defaultVisibility: 'online', configurableVisibility: 'online' },
  mcodeTools: {
    defaultVisibility: 'none',
    defaultBuildEnvironments: ['dev', 'test', 'staging', 'prod'],
    defaultPlatforms: ['darwin', 'linux', 'win32'],
    configurableVisibility: 'online',
  },
  codexOAuth: { defaultVisibility: 'online', configurableVisibility: 'online' },
  modelAccess: { defaultVisibility: 'internal', configurableVisibility: 'internal' },
  advisor: { defaultVisibility: 'online', configurableVisibility: 'online' },
  // Released to every channel (explicit `beta.compactionModel: false` remains a kill switch):
  // it decides the default `compaction.modelMode` (`cache_expired` when on, `off` when off)
  // and gates the settings row. An explicit `compaction.modelMode` in config.yaml always wins.
  compactionModel: { defaultVisibility: 'online', configurableVisibility: 'online' },
} satisfies Record<keyof BetaConfig, BetaFeatureDef>;

assertBetaFeatureDefinitions(BETA_FEATURE_DEFS);

export interface BetaFeatureResolutionContext {
  buildEnv?: MavisBuildEnv;
  defaultBuildEnvironment?: MavisBuildEnv;
  internalBuild?: boolean;
  insideBuild?: boolean;
  platform?: NodeJS.Platform;
  mcodeToolsDevMode?: 'published';
}

function getBetaFeatureChannel(context: BetaFeatureResolutionContext): FeatureChannel {
  const buildEnv = context.buildEnv ?? getRuntimeBuildEnv();
  if (buildEnv !== 'prod') return 'test';
  return context.internalBuild === true ? 'internal' : 'online';
}

// 变体默认值只看变体标志：internal 包的 buildEnv 是 staging（预发后端），但它仍是内部发布车道，
// 必须保留 internal 默认特性。inside 包的 buildEnv 仍是 prod。
function isDefaultEnabledForBuildVariant(
  def: BetaFeatureDef,
  context: BetaFeatureResolutionContext,
): boolean {
  const variants = def.defaultBuildVariants;
  if (!variants) return false;
  return (
    (context.internalBuild === true && variants.includes('internal')) ||
    (context.insideBuild === true && variants.includes('inside'))
  );
}

function isDefaultEnabledForBuildEnvironment(
  def: BetaFeatureDef,
  context: BetaFeatureResolutionContext,
): boolean {
  const buildEnv =
    context.defaultBuildEnvironment ?? context.buildEnv ?? getBetaDefaultBuildEnvironment();
  return def.defaultBuildEnvironments?.includes(buildEnv) === true;
}

export function getBetaDefaultBuildEnvironment(): MavisBuildEnv {
  const electronBuildEnv = isElectronProcess() ? process.env.NEXT_PUBLIC_BUILD_ENV : undefined;
  return isValidRuntimeBuildEnv(electronBuildEnv) ? electronBuildEnv : getRuntimeBuildEnv();
}

function isDefaultEnabledForPlatform(
  def: BetaFeatureDef,
  context: BetaFeatureResolutionContext,
): boolean {
  return def.defaultPlatforms?.includes(context.platform ?? process.platform) !== false;
}

/**
 * Resolve every beta flag with one channel model. `defaultVisibility` controls
 * the channel rollout, exact build-environment/platform defaults narrow special
 * releases, `defaultBuildVariants` adds build-variant defaults independent of the
 * build environment, and `configurableVisibility` controls explicit opt-in.
 * Published-resource dev commands are explicit opt-ins; other environments
 * remain fail-closed. Inside builds map to online unless declared otherwise.
 */
export function resolveBetaFeature(
  feature: keyof BetaConfig,
  configured: unknown,
  context: BetaFeatureResolutionContext = {},
): boolean {
  const def: BetaFeatureDef = BETA_FEATURE_DEFS[feature];
  const channelRank = VISIBILITY_RANK[getBetaFeatureChannel(context)];
  const defaultBuildEnvironment =
    context.defaultBuildEnvironment ?? context.buildEnv ?? getBetaDefaultBuildEnvironment();
  if (
    feature === 'mcodeTools' &&
    defaultBuildEnvironment === 'dev' &&
    context.mcodeToolsDevMode === 'published' &&
    isDefaultEnabledForPlatform(def, context)
  )
    return true;
  if (configured === false) return false;
  if (configured === true) return channelRank <= VISIBILITY_RANK[def.configurableVisibility];
  if (!isDefaultEnabledForPlatform(def, context)) return false;
  if (isDefaultEnabledForBuildEnvironment(def, context)) return true;
  if (isDefaultEnabledForBuildVariant(def, context)) return true;
  return channelRank <= VISIBILITY_RANK[def.defaultVisibility];
}

/** @deprecated Prefer `resolveBetaFeature`; retained for CLI compatibility. */
export function isBetaFeatureProdReady(feature: keyof BetaConfig): boolean {
  return BETA_FEATURE_DEFS[feature].configurableVisibility === 'online';
}

export function isInternalBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.__MAVIS_BUILD_INTERNAL === 'true';
}

export function isInsideBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.__MAVIS_BUILD_INSIDE === 'true';
}

export type {
  AskUserConfig,
  AskUserContextPolicy,
  AskUserPolicy,
  AskUserPolicyContext,
  AskUserResponseMode,
} from './ask-user-config.js';
export {
  DATA_CONTRIBUTION_CONFIG_DEFAULTS,
  readDataContributionEnabled,
  type DataContributionConfig,
} from './data-contribution-config.js';

// ── Session Title Generation ──────────────────────────────────────

/**
 * LLM session-title generation flag. Default `true`. Set
 * `sessionTitle.enabled: false` to drop the extra title model request
 * (e.g. headless / evaluation runs that don't want it in the trajectory).
 */
export interface SessionTitleConfig {
  enabled: boolean;
  /**
   * Official managed-route (`managed_token_plan`) model for title generation/review
   * (`"minimax/<modelId>"` or `"<modelId>"`).
   * - Omitted: uses local `defaultLightModel` (when on the official route), else the
   *   cloud-delivered `provider.minimax.defaultFlashModel`.
   * - `null` or `""`: disables the override and follows the session model.
   * Never applies to BYOK or non-managed routes.
   */
  model?: string | null;
  /** Thinking effort for the official title model; defaults to `"low"`. */
  effort?: string;
}

// ── Next Prompt Suggestion ───────────────────────────────────────

/**
 * The user's own choice for one extra post-turn model request. Absent means
 * the user never chose; `resolvePromptSuggestionEnabled` turns that into the
 * effective value (the remote default, on when absent). The rollout policy is
 * remote-only; see `PromptSuggestionRemotePolicy`.
 */
export interface PromptSuggestionConfig {
  enabled?: boolean;
}

export interface CliSpawnConfig {
  /**
   * Expose `mavis session spawn` CLI command.
   * `spawn` lets users / external scripts manually create child sessions for an agent
   * (with parent linkage, initial prompt, and optional agent auto-creation).
   * Mavis itself and its agents do NOT need this — team plans spawn worker sessions
   * via the in-process daemon API, not via CLI.
   * Default: false. Enable only if you want external tooling to drive spawn.
   */
  enabled: boolean;
}

export interface CliConfig {
  spawn: CliSpawnConfig;
}

// ── Legacy OpenCode Adapter (daemon compile compatibility) ───────

export interface OpenCodeKeepAliveConfig {
  enabled: boolean;
  maxProcesses: number;
  maxLifetimeMs: number;
  agents: string[];
}

export type OpenCodeStartupImportMode = 'off' | 'background' | 'blocking';

export interface OpenCodeXdgConfig {
  dataIsolation: boolean;
  startupImport: OpenCodeStartupImportMode;
}

export interface OpenCodeAdapterConfig {
  keepAlive: OpenCodeKeepAliveConfig;
  xdg: OpenCodeXdgConfig;
  spawnConcurrency: number;
}

export interface ContextManagementConfig {
  /**
   * Models for which the per-message `<system-reminder>` injection is fully
   * disabled.
   *
   * Used by models with very tight context budgets where repeated SR
   * injection is too costly (e.g. minimax M2.7). Each turn the daemon would
   * normally append a `<system-reminder>` block to the user message; for
   * listed models the block is skipped entirely.
   *
   * Format: array of `"providerID/modelID"` strings.
   * Default: empty (SR enabled for every model).
   *
   * Note: this only affects the per-message SR (path B). The static
   * `<agent_memory>` / `<global_memory>` / `<daily_digest>` blocks injected
   * into the system prompt (path A) are unaffected.
   */
  disableSystemReminderModels: string[];

  /**
   * Maximum number of Computer Use screenshots to keep as inline image data
   * in the conversation context sent to the LLM.
   *
   * Computer Use screenshots (from `computer_app_state`) are large
   * base64-encoded images that
   * accumulate rapidly during CU sessions.  When the total count exceeds
   * this limit, older screenshots are replaced with a text placeholder
   * containing the on-disk file path, so the model can re-read them via
   * the Read tool if needed.
   *
   * Set to `0` to disable (keep all screenshots).
   * Default: 5.
   */
  cuMaxScreenshotsInContext: number;

  /**
   * Upper bound for the automatic context compaction trigger.
   *
   * A value in `(0, 1]` is a ratio of the current model's context window;
   * an integer above 1 is an absolute token count. The effective trigger is
   * the lower of this value and the built-in trigger, so it can only make
   * compaction start earlier. The runtime ignores invalid numbers (such as
   * `1.5`) with a warning. Unset keeps the built-in behavior.
   */
  compactionTriggerAt?: number;
}

export interface ReviewConfig {
  mode: 'inline' | 'subagent';
  /** Electron turn diff card density; concise hides per-file details. */
  turnDiffCard?: 'concise' | 'standard';
  /** 解析时生成，区分产品默认值和用户显式选择；不从配置文件读取。 */
  modeSource?: 'default' | 'explicit';
}

/** A test fault's settings, checked by the owner that reads them; see `Config.bunnyInboxFault`. */
export interface TelemetryConfig {
  /** Send anonymous TUI usage events. Disabled until the user opts in. */
  enabled: boolean;
  /** Send runtime performance metrics. Separate opt-in, disabled by default. */
  metrics?: boolean;
  /** Send minimized, account-linked automatic error reports. Separate opt-in, disabled by default. */
  diagnostics?: boolean;
}

export type TestFaultConfig = Readonly<Record<string, unknown>>;

/** Test-only startup recovery fault; see `Config.startupRecoveryFault`. */
export interface StartupRecoveryFaultConfig {
  readonly step: string;
  readonly mode: 'hang' | 'fail';
}

export interface Config extends WorktreeConfig, PtcConfigFields, AdvisorConfigFields {
  logLevel: string;
  devPort: number;
  provider: ModelsConfig;
  /**
   * BYOK: user's own MiniMax API key. Written only through the ModelProvider
   * API — excluded from the generic config update whitelist so a sanitized
   * GET /config payload can never be written back over the real key.
   */
  minimax_api?: MinimaxApiConfig;
  /** User-owned Context selections for the managed MiniMax catalog. */
  minimaxModelContextLimits?: Record<string, number>;
  /** BYOK: user-created external providers (same write boundary as minimax_api). */
  custom_provider?: CustomProvidersConfig;
  /** BYOK: active model source — 'token_plan' uses managed-login, 'minimax_api_key' uses user's own API key. */
  minimaxModelSource?: 'token_plan' | 'minimax_api_key';
  nexus?: NexusConfig;
  /** Default model for new agents, format: "providerID/modelID" */
  defaultModel?: string;
  /** Persisted variant for the default model, such as a reasoning effort. */
  defaultModelVariant?: string;
  defaultModelThinking?: { effort?: string };
  defaultModelContextWindow?: number;
  /** Optional lightweight model for auxiliary tasks (title gen, etc.). Falls back to defaultModel. Format: "providerID/modelID" */
  defaultLightModel?: string;
  /** Permission mode for tool call authorization. */
  permissionMode: PermissionMode;
  /** Silence telemetry, diagnostic uploads, startup update checks, and background catalog syncs. */
  offline?: boolean;
  /** Explicit Windows TUI hard-safety opt-out; defaults to false and is read at startup. */
  skipWindowsHardSafetyChecks: boolean;
  /** Explicit TUI parent-death cleanup opt-out; only boolean true disables the guardian. */
  skipParentDeathGuard: boolean;
  /** Verification-only diagnostics hooks; absent unless explicitly configured. */
  diagnostics?: DiagnosticsConfig;
  /**
   * Test-only: make one local-runtime startup recovery step hang or fail. The
   * runtime validates the step name and ignores it in production builds.
   */
  startupRecoveryFault?: StartupRecoveryFaultConfig;
  /**
   * Test-only: hold, stall or fail Bunny inbox events of some types (`{ hold: { types } }`,
   * `{ stall: { types } }`, `{ write: { types, fail } }`). Read again on every check; the runtime
   * ignores it in production builds.
   */
  bunnyInboxFault?: TestFaultConfig;
  /** Test-only: fail Bunny outbox writes (`{ write: { kinds, ops, fail } }`); as above. */
  bunnyOutboxFault?: TestFaultConfig;
  /** Test-only Electron startup faults; see `PluginAppearanceStartupFaultConfig`. */
  pluginAppearanceStartupFault?: PluginAppearanceStartupFaultConfig;
  permission: PermissionConfig;
  /** Global SSE error event publishing controls. */
  sseErrorPush: SSEErrorPushConfig;
  notifications?: NotificationsConfig;
  dataDir: string;
  agentsDir: string;
  sessionsDir: string;
  memoryDir: string;
  skillsDir: string;
  /** Hidden directory for daemon-bundled built-in skills (read-only). */
  builtinSkillsDir: string;
  logsDir: string;
  pluginsDir: string;
  plansDir: string;
  harnessesDir: string;
  subAgentsDir: string;
  beta: BetaConfig;
  /** Builtin capability defaults inherited by every Agent. */
  agents: AgentsConfig;
  memory: MemoryConfig;
  /** Per-parent Task child execution concurrency. */
  subagent: SubagentConfig;
  skillEvolve: SkillEvolveConfig;
  sessionRotate: SessionRotateConfig;
  /** AgentStop detector tunables (debounce, active-span backstop). */
  agentStop: AgentStopDetectorConfig;
  asr: AsrConfig; // cloud ASR (speech-to-text) — see ./asr.ts
  /** External skill source ingestion — see ./skills-config.ts */
  skills: SkillsConfig;
  /** ask_user tool feature flag — see `AskUserConfig`. */
  askUser: AskUserConfig;
  /** "数据用于优化体验" 开关 — see `DataContributionConfig`. */
  dataContribution: DataContributionConfig;
  /** Session title auto-generation feature flag — see `SessionTitleConfig`. */
  sessionTitle: SessionTitleConfig;
  /** Post-turn next-user-prompt suggestion — see `PromptSuggestionConfig`. */
  promptSuggestion: PromptSuggestionConfig;
  /** Continue a quota-limited Turn when the window resets — see `QuotaAutoResumeConfig`. */
  quotaAutoResume: QuotaAutoResumeConfig;
  /** Request limits of the desktop merge request panel — see `MergeRequestsConfig`. */
  mergeRequests: MergeRequestsConfig;
  /** Resolve beta flags as the public production build does; see betaResolutionContextFor. */
  productionParity: boolean;
  /** Proactive composer MiniApp recommendations only; does not control Pad or creation. */
  miniAppSuggestion?: { enabled: boolean; enabledSince?: number };
  /** End-of-turn Next Step card — see `NextStepBoxConfig`. */
  nextStepBox: NextStepBoxConfig;
  /** 新版 GenUI 功能开关 — see `GenUiConfig`. */
  genUi?: GenUiConfig;
  /** Settings > Storage smart cleanup; absent = on, `false` skips log / Turn diff retention. */
  smartCleanup?: { enabled?: boolean };
  /** Bunny beta master switch — see `BunnyConfig`. */
  bunny?: BunnyConfig;
  /** Local config.yaml plugin policy; Runtime reads it at startup. */
  plugins: PluginsConfig;
  pluginRecommendation: ReturnType<typeof parsePluginRecommendationConfig>;
  /** CLI feature flags. */
  cli: CliConfig;
  /** Browser provider options; activation is owned by V2 Plugin/config policy. */
  browser: BrowserConfig;
  /** TUI presentation options, such as the status line item order. */
  tui: TuiConfig;
  /** Anonymous TUI business telemetry. */
  telemetry: TelemetryConfig;
  /** Legacy OpenCode framework adapter tunables. */
  opencode: OpenCodeAdapterConfig;
  /** Per-model context management overrides (e.g. disable SR for low-context models). */
  contextManagement: ContextManagementConfig;
  /** Local Runaway Guard policy; valid Apollo booleans override it on Desktop. */
  runawayGuard: RunawayGuardSettings;
  /** Per-result ingress ToolResult fuses shared by TUI, CLI and managed Desktop. */
  toolResultCompaction: ToolResultCompactionSettings;
  /** Context-compaction model, mode and checkpoint request shape — see `./compaction-config.ts`. */
  compaction: CompactionConfig;
  /** Per-image encoding limits, and how far a request rejected for its media is cut. */
  requestMedia: RequestMediaSettings;
  /** Runtime selection knobs (e.g. `defaultFramework` for new sessions). */
  agentRuntime: AgentRuntimeConfig;
  /** Local data retention periods; absent when config.yaml has no `storageRetention` section. */
  storageRetention?: StorageRetentionConfig;
  /** Content review (safety) test controls. Production routing is fixed. */
  contentReview?: { enabled?: boolean; testBaseURL?: string };
  /** MCP progressive-disclosure ("tool search") tunables — undefined when absent. */
  mcpToolSearch?: McpToolSearchConfig;
  review: ReviewConfig;
  /** Durable Goal policy, budgets, breaker, and verifier defaults. */
  goal: GoalConfig;
  /** Process sandbox product policy. Runtime-only fields are derived elsewhere. */
  sandbox: SandboxConfig;
  /** Non-fatal corrections made while parsing Goal policy. */
  goalWarnings: readonly string[];
  /**
   * Problems found while loading config.yaml. Each affected part was replaced by
   * its default so the app keeps starting; hosts surface these to the user.
   */
  configIssues: readonly ConfigIssue[];
}

export type ConfigIssueKind =
  | 'unreadable'
  | 'invalid_yaml'
  | 'invalid_root'
  | 'invalid_section'
  /** config.yaml that once had settings was deleted. */
  | 'missing'
  /** config.yaml that once had settings is now empty. */
  | 'empty';

export interface ConfigIssue {
  kind: ConfigIssueKind;
  /** Top-level config.yaml key that fell back to its default (`invalid_section` only). */
  section?: string;
  /** 1-based line of a YAML syntax error (`invalid_yaml` only). */
  line?: number;
  /** errno code such as EACCES (`unreadable` only). */
  code?: string;
  /** `missing` only: a config.yaml written after the deletion is in use now. */
  fileInUse?: boolean;
  /**
   * A stricter value than the default replaced it: for `invalid_section` that
   * section; for a file that could not be used at all, plugins (official only).
   */
  failClosed?: boolean;
  /**
   * Single-line English diagnostic for logs. Never contains YAML source lines; a
   * section error may quote the rejected value, masked for credential sections
   * and cut when long. User-facing text comes from describeConfigIssue.
   */
  message: string;
}

// --- Modality & Status ---

export type Modality = 'text' | 'audio' | 'image' | 'video' | 'pdf';

export type ModelStatus = 'alpha' | 'beta' | 'deprecated';

export interface ModelCostTier {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export interface ModelCost extends ModelCostTier {
  context_over_200k?: ModelCostTier;
}

// --- Limit & Modalities ---

export interface ModelLimit {
  context: number;
  input?: number;
  output: number;
}

export interface ModelModalities {
  input: Modality[];
  output: Modality[];
}

export interface ModelCapabilitiesConfig {
  support_image?: boolean;
  support_video?: boolean;
  /** Model endpoint enforces response_format: { type: 'json_object' }. */
  support_json_object_output?: boolean;
  support_files_api?: boolean;
  use_file_api?: boolean;
  files_api_upload_endpoint?: string;
  files_api_ref_scheme?: string;
  files_api_file_id_ttl_sec?: number;
  max_image_bytes_inline?: number | string;
  max_video_bytes_inline?: number | string;
  max_request_body_bytes?: number | string;
  max_attachments_count?: number | string;
  /** Most images one provider request may carry; older history images become placeholders. */
  max_images_per_request?: number | string;
  /**
   * Whether the model's signed thinking is bound to the exact preceding
   * conversation. Unset: inferred from the model id.
   */
  thinking_prefix_binding?: boolean;
  [key: string]: unknown;
}

export type ModelConfigurationSource = 'manual' | 'discovered';
export type ModelContextWindowOptionHint = 'higher_usage';
/** 上下文窗口选项旁标签的样式：outline 为描边框（如「推荐」），filled 为灰底（如「用量较高」）。 */
export type ModelContextWindowOptionBadgeStyle = 'outline' | 'filled';
/** 上下文窗口选项旁的标签，文案与悬停提示按界面语言下发（key 为 zh-Hans / en），link 与 tooltip 可选。 */
export interface ModelContextWindowOptionBadge {
  label: Record<string, string>;
  style: ModelContextWindowOptionBadgeStyle;
  link?: string;
  tooltip?: Record<string, string>;
}

export interface ModelConfig {
  id?: string;
  name?: string;
  enabled?: boolean;
  family?: string;
  release_date?: string;
  configuration_source?: ModelConfigurationSource;
  attachment?: boolean;
  reasoning?: boolean;
  temperature?: boolean;
  tool_call?: boolean;
  interleaved?: true | { field: 'reasoning_content' | 'reasoning_details' };
  cost?: ModelCost;
  limit?: ModelLimit;
  /** Ordered context choices advertised by the managed model catalog. */
  contextWindowOptions?: number[];
  /** Derived by managed catalogue sync; never read from a selection request. */
  parameterErrors?: { contextOptions?: true; effortOptions?: true };
  /** Semantic UI hints keyed by decimal context-window size. */
  contextWindowOptionHints?: Record<string, ModelContextWindowOptionHint>;
  /** 官方目录下发的上下文窗口选项标签，key 为十进制档位；由客户端按语言渲染。 */
  contextWindowOptionBadges?: Record<string, ModelContextWindowOptionBadge>;
  /** Official catalog: the advisor switch defaults on for a user offered this model. */
  advisorRecommended?: boolean;
  /**
   * Short usage hint delivered with the model, shown next to its name in the
   * model selector, e.g. "用量翻倍". Delivery text is owned by the catalog
   * source, so it is rendered verbatim.
   */
  hint?: string;
  modalities?: ModelModalities;
  experimental?: boolean;
  status?: ModelStatus;
  thinking?: ThinkingConfig;
  thinking_config?: ModelThinkingConfig;
  options?: Record<string, unknown>;
  headers?: Record<string, string>;
  capabilities?: ModelCapabilitiesConfig;
  provider?: { npm?: string; api?: string };
  variants?: Record<string, { disabled?: boolean; [key: string]: unknown }>;
  defaultVariant?: string;
}

export interface ProviderOptions {
  apiKey?: string;
  baseURL?: string;
  authMode?: ProviderAuthMode;
  enterpriseUrl?: string;
  setCacheKey?: boolean;
  timeout?: number | false;
  chunkTimeout?: number;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface ProviderConfig {
  api?: string;
  name?: string;
  env?: string[];
  id?: string;
  npm?: string;
  models?: Record<string, ModelConfig>;
  /** Read-time reference to the official catalog before user Context selections. */
  catalogModels?: Record<string, ModelConfig>;
  /** Display order for managed models; omitted models retain their catalog order. */
  model_order?: string[];
  /** Official catalog default Flash model ID for lightweight auxiliary tasks (e.g. title naming). */
  defaultFlashModel?: string;
  blacklist?: string[];
  whitelist?: string[];
  options?: ProviderOptions;
}

export type ModelsConfig = Record<string, ProviderConfig>;

// --- BYOK user providers (settings-page owned; see BYOK 模型配置技术方案) ---

/**
 * User's own MiniMax API key ("MiniMax API" settings tab). Stores the raw key
 * locally; every API response must mask it. v1 is replace-only through the
 * ModelProvider API (no remove/clear); `baseURL` is a hand-edited override
 * only and is intentionally not exposed via the upsert endpoint. Model list
 * and capabilities are derived by the runtime and never stored here.
 */
export interface MinimaxApiConfig {
  apiKey?: string;
  /** Optional endpoint override; defaults to the runtime's builtin MiniMax API endpoint. */
  baseURL?: string;
  /** User-owned Context selections for the API route of the shared MiniMax catalog. */
  modelContextLimits?: Record<string, number>;
}

/**
 * User-created external provider ("Custom Model" settings tab). Reuses the
 * ProviderConfig field vocabulary. Map keys (`provider_key`) are generated
 * once from the display name at creation time and are immutable afterwards —
 * renames only change `name`.
 */
export interface CustomProviderConfig extends ProviderConfig {
  /** Provider kind; user-created providers are always 'custom'. */
  kind?: string;
  /** Disabled providers keep their config but drop out of the effective model list. */
  enabled?: boolean;
}

export type CustomProvidersConfig = Record<string, CustomProviderConfig>;

export interface NexusModelConfig {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface NexusConfig {
  enabled?: boolean;
  model?: NexusModelConfig;
}

// ---------------------------------------------------------------------------
// Brand constants — single source of truth for all brand-related strings.
// ---------------------------------------------------------------------------
export const BRAND = {
  /** Data directory basename (e.g. '.minimax'). */
  APP_DIR: '.minimax',
  /** Environment variable prefix (e.g. 'minimax'). */
  ENV_PREFIX: 'minimax',
  CLI_NAME: 'minimax',
} as const;

/** Legacy runtime env prefix. New runtime identity travels via args/files. */
export const RUNTIME_ENV_PREFIX = '__MAVIS_RUNTIME';

/**
 * Read an internal runtime environment variable.
 * This lazy approach works correctly even when env vars are set after module load
 * (e.g., in test beforeEach hooks or dynamically by service managers).
 */
function runtimeEnv(suffix: string): string | undefined {
  return isLegacyRuntimeEnvAllowed() ? process.env[`${RUNTIME_ENV_PREFIX}_${suffix}`] : undefined;
}

function cliArgValue(name: string): string | undefined {
  const flag = `--${name}`;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === flag) return process.argv[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function hasCliFlag(name: string): boolean {
  const flag = `--${name}`;
  return process.argv.slice(2).some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

export const DEFAULT_PORT = 5321;
const DEFAULT_UI_PORT = 5001;
const MAX_TCP_PORT = 65535;
const GIT_AUTO_PORT_SLOT_COUNT = 500;
const GIT_AUTO_PORT_STRIDE = 2;
const MAX_GIT_AUTO_PORT_OFFSET = GIT_AUTO_PORT_SLOT_COUNT * GIT_AUTO_PORT_STRIDE;
export const OPENCODE_PORT_OFFSET = MAX_GIT_AUTO_PORT_OFFSET + GIT_AUTO_PORT_STRIDE;
const OPENCODE_FALLBACK_OFFSET = 1;
const REPO_NAMES: ReadonlySet<string> = new Set(['agent-archon', 'mavis']);

// ---------------------------------------------------------------------------
// Git port / profile detection (inlined here to avoid tsx dual-module-instance
// issues that arise when importing across workspace package boundaries)
// ---------------------------------------------------------------------------

/** POSIX cksum CRC-32 table (polynomial 0x04C11DB7, big-endian) */
const CRC_TABLE = (() => {
  const POLY = 0x04c11db7;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let j = 0; j < 8; j++) {
      c = (c & 0x80000000) !== 0 ? POLY ^ (c << 1) : c << 1;
      c >>>= 0;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * POSIX cksum on UTF-8(str + '\n'), matching `echo "$str" | cksum | awk '{print $1}'`
 */
function posixCksum(str: string): number {
  const buf = Buffer.from(`${str}\n`, 'utf-8');
  let crc = 0;
  for (const byte of buf) {
    crc = (CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]! ^ (crc << 8)) >>> 0;
  }
  let len = buf.length;
  while (len !== 0) {
    crc = (CRC_TABLE[((crc >>> 24) ^ (len & 0xff)) & 0xff]! ^ (crc << 8)) >>> 0;
    len >>>= 8;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function calcOffset(branchName: string): number {
  // 500 slots with stride 2 (offsets: 2,4,6,...,1000).
  // Keep even offsets to preserve historically stable branch ports and leave
  // room for per-profile sidecars without collapsing adjacent assignments.
  return (posixCksum(branchName) % GIT_AUTO_PORT_SLOT_COUNT) * GIT_AUTO_PORT_STRIDE + 2;
}

function runGit(args: string[], cwd?: string): string | null {
  try {
    const result = spawnSync('git', args, {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(cwd ? { cwd } : {}),
    });
    if (result.status === 0 && result.stdout) return result.stdout.trim();
    return null;
  } catch {
    return null;
  }
}

function parseRepoName(remoteUrl: string): string | null {
  const match = remoteUrl.match(/[/:]([^/:]+?)(?:\.git)?$/);
  return match?.[1] ?? null;
}

function getExplicitPublicDataDirEnv(): string | undefined {
  return process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim();
}

function shouldUseGitAutoConfig(): boolean {
  if (hasCliFlag('disable-git-auto-config') || runtimeEnv('DISABLE_GIT_AUTO_CONFIG')) return false;
  if (cliArgValue('data-dir')) return false;
  if (getExplicitPublicDataDirEnv()) return false;
  return true;
}

function getExplicitProfileEnv(): string | null {
  const profile = cliArgValue('profile') ?? runtimeEnv('PROFILE');
  return profile && profile.length > 0 ? profile : null;
}

function getExplicitPortEnv(): number | null {
  const explicitPort = cliArgValue('port') ?? runtimeEnv('PORT');
  const parsedExplicitPort = explicitPort ? parseInt(explicitPort, 10) : NaN;
  return Number.isNaN(parsedExplicitPort) ? null : parsedExplicitPort;
}

function getExplicitDataDirArg(): string | null {
  const dataDir =
    cliArgValue('data-dir') ?? getExplicitPublicDataDirEnv() ?? runtimeEnv('DATA_DIR');
  return dataDir && dataDir.length > 0 ? dataDir : null;
}

function shouldPreferExplicitDataDir(): boolean {
  return Boolean(getExplicitProfileEnv() && getExplicitDataDirArg());
}

function shouldPreferExplicitPort(): boolean {
  return Boolean(getExplicitProfileEnv() && getExplicitPortEnv() !== null);
}

interface GitPortInfo {
  runtimePort: number;
  uiPort: number;
  profile: string | null;
  autoDetected: boolean;
}

export type { GitPortInfo };

let _gitCached: GitPortInfo | null = null;

/** Reset cached git detection result (for testing) */
export function resetGitDetect(): void {
  _gitCached = null;
}

/**
 * Detect port and profile from git branch name.
 * Any branch in the mavis repo gets a hash-based offset.
 * Default port 5321 is reserved for non-git / non-mavis environments.
 */
export function detectGitPortInfo(): GitPortInfo {
  if (_gitCached !== null) return _gitCached;

  const defaults: GitPortInfo = {
    runtimePort: DEFAULT_PORT,
    uiPort: DEFAULT_UI_PORT,
    profile: null,
    autoDetected: false,
  };

  // npm build: skip git detection entirely — always use default port 5321.
  // esbuild constant-folds this to `true`, eliminating the git spawn code.
  if (typeof __IS_NPM_BUILD__ !== 'undefined') {
    _gitCached = defaults;
    return defaults;
  }

  // Try to detect from process.cwd() first, then fall back to the directory
  // containing this config file. The fallback ensures correct detection when
  // a runtime helper starts from a wrong cwd — the config file is always
  // co-located with the source inside the git worktree.
  const candidateDirs: Array<string | undefined> = [
    undefined, // process.cwd() (default spawnSync behavior)
    currentModuleDir(),
  ];

  for (const cwd of candidateDirs) {
    try {
      const remoteUrl = runGit(['remote', 'get-url', 'origin'], cwd);
      if (!remoteUrl) continue;
      const repoName = parseRepoName(remoteUrl);
      if (!repoName || !REPO_NAMES.has(repoName)) continue;

      const branch = runGit(['branch', '--show-current'], cwd);
      if (!branch) continue;

      const offset = calcOffset(branch);
      _gitCached = {
        runtimePort: DEFAULT_PORT + offset,
        uiPort: DEFAULT_UI_PORT + offset,
        profile: branch.replace(/\//g, '-'),
        autoDetected: true,
      };
      return _gitCached;
    } catch {
      // try next candidate
    }
  }

  _gitCached = defaults;
  return defaults;
}

function currentModuleDir(): string | undefined {
  try {
    if (typeof __dirname === 'string') return __dirname;
  } catch {
    /* ESM has no __dirname */
  }

  const stack = new Error().stack ?? '';
  for (const line of stack.split('\n')) {
    const fileUrl = /file:\/\/[^)\s]+/u.exec(line)?.[0]?.replace(/:\d+:\d+$/u, '');
    if (fileUrl) {
      try {
        return path.dirname(fileURLToPath(fileUrl));
      } catch {
        /* keep scanning */
      }
    }

    const filePath = /\(?((?:\/|[A-Za-z]:\\)[^()]+?\.(?:cjs|mjs|js|ts)):\d+:\d+\)?/u.exec(
      line,
    )?.[1];
    if (filePath) return path.dirname(filePath);
  }
  return undefined;
}

export function getProfile(): string | null {
  const profile = getExplicitProfileEnv();
  if (profile) return profile;
  if (!shouldUseGitAutoConfig()) return null;
  return detectGitPortInfo().profile;
}

export function getDataDir(): string {
  // Data-dir resolution priority (mirrors port resolution in getConfig):
  // 0. ${RUNTIME_ENV_PREFIX}_DISABLE_GIT_AUTO_CONFIG=1 → skip repo auto-detection entirely
  //    and fall back to the explicit env/default "user mode" resolution below.
  // 1. Explicit profile-scoped data dir (service/supervisor) → fixed data dir
  // 2. Git auto-detection (any branch in mavis repo) → profile-scoped dir
  //    This takes highest priority because the parent daemon process injects
  //    ${RUNTIME_ENV_PREFIX}_DATA_DIR into child process environments, which would
  //    incorrectly override the per-branch isolation that git detection provides.
  // 3. ${RUNTIME_ENV_PREFIX}_DATA_DIR env var → used only when git detection is not active
  // 4. ${RUNTIME_ENV_PREFIX}_PROFILE env var → manual profile override
  // 5. resolveDataDir() → non-git / non-mavis default data directory
  const explicitProfile = getExplicitProfileEnv();
  if (shouldPreferExplicitDataDir()) {
    return getExplicitDataDirArg()!;
  }

  if (shouldUseGitAutoConfig()) {
    const gitInfo = detectGitPortInfo();
    if (gitInfo.autoDetected && gitInfo.profile) {
      return resolveDataDir({ profile: gitInfo.profile });
    }
  }
  const explicitDataDir = getExplicitDataDirArg();
  if (explicitDataDir) {
    return explicitDataDir;
  }
  if (explicitProfile) {
    return resolveDataDir({ profile: explicitProfile });
  }
  return resolveDataDir();
}

export function getConfigPath(): string {
  return path.join(getDataDir(), 'config.yaml');
}

// ---------------------------------------------------------------------------
// Default provider presets per environment combo (MAVIS_REGION x MAVIS_BUILD_ENV)
// ---------------------------------------------------------------------------

/** Test desktop builds may route the builtin managed MiniMax provider through a local fault proxy. */
export function allowsManagedMinimaxProviderOverride(): boolean {
  return getRuntimeBuildEnv() === 'test';
}

function shouldEnforceManagedProviderProtection(): boolean {
  return !allowsManagedMinimaxProviderOverride();
}

function syncManagedPresetBaseUrl(configPath: string): void {
  if (!isManagedRuntime() || !fs.existsSync(configPath)) {
    return;
  }

  const raw = readConfigFile(configPath);
  const { provider } = raw;
  if (provider == null || typeof provider !== 'object' || Array.isArray(provider)) return;

  const { minimax } = provider as Record<string, unknown>;
  if (minimax == null || typeof minimax !== 'object' || Array.isArray(minimax)) return;

  const { options } = minimax as Record<string, unknown>;
  if (options == null || typeof options !== 'object' || Array.isArray(options)) return;

  const currentBaseURL = (options as Record<string, unknown>).baseURL;
  if (typeof currentBaseURL !== 'string') return;

  const diskBaseURL = managedPresetDiskUpdate(getRuntimePresetKey(), currentBaseURL);
  if (!diskBaseURL) return;

  rewriteConfigOnDisk(
    configPath,
    (document) => {
      const target = (
        (document.provider as Record<string, unknown> | undefined)?.minimax as
          | Record<string, unknown>
          | undefined
      )?.options as Record<string, unknown> | undefined;
      if (!target || target.baseURL === diskBaseURL) return false;
      target.baseURL = diskBaseURL;
      return true;
    },
    'managed preset baseURL sync',
    'using runtime provider settings',
  );
}

/**
 * Applies an optional on-disk migration to config.yaml, keeping comments and
 * formatting. `mutate` edits the parsed document and reports whether it
 * changed anything; nothing is written otherwise.
 */
function rewriteConfigOnDisk(
  configPath: string,
  mutate: (document: Record<string, unknown>) => boolean,
  label: string,
  fallbackNote = 'using the current settings',
): void {
  if (!fs.existsSync(configPath)) return;
  // `originalContent` is the byte-level snapshot the integrity check below
  // compares against, so the document has to be serialized from those same
  // bytes: read the text once and diff against its parse.
  let originalContent: Buffer;
  try {
    originalContent = fs.readFileSync(configPath);
  } catch {
    // An unreadable config falls back to defaults on read; never rewrite it.
    return;
  }
  const originalText = originalContent.toString('utf-8');
  const document = parseConfigText(originalText);
  if (!mutate(document)) return;
  try {
    writePrivateConfigFileSync(
      configPath,
      serializeConfigPreservingComments(originalText, parseConfigText(originalText), document),
    );
  } catch (error) {
    // These on-disk migrations are optional, but a failure after truncation is
    // not safe to hide. Only continue when the original document is still intact.
    let unchanged = false;
    try {
      unchanged = fs.readFileSync(configPath).equals(originalContent);
    } catch {
      // Preserve the original write error if integrity cannot be verified.
    }
    if (!unchanged) throw error;
    // Do not include the error message: config errors may contain credentials.
    console.warn(`[config] ${label} skipped; config file unchanged, ${fallbackNote}`);
  }
}

function buildPresetEntry(key: PresetKey) {
  const provider: ProviderConfig = {
    name: 'MiniMax',
    npm: '@ai-sdk/anthropic',
    options: {
      authMode: 'managed-login',
      apiKey: 'sk-xxx',
      baseURL: PRESET_BASE_URLS[key],
    },
    models: MINIMAX_MODELS,
  };
  return {
    provider: { minimax: provider } as ModelsConfig,
    defaultModel: `minimax/${MINIMAX_FIRST_RUN_DEFAULT_MODEL_ID}`,
  };
}

export const DEFAULT_MODEL_PRESETS: Record<
  PresetKey,
  { provider: ModelsConfig; defaultModel: string }
> = {
  'cn-test': buildPresetEntry('cn-test'),
  'cn-dev': buildPresetEntry('cn-dev'),
  'cn-staging': buildPresetEntry('cn-staging'),
  'cn-prod': buildPresetEntry('cn-prod'),
  'en-test': buildPresetEntry('en-test'),
  'en-dev': buildPresetEntry('en-dev'),
  'en-staging': buildPresetEntry('en-staging'),
  'en-prod': buildPresetEntry('en-prod'),
} as const;

const DEFAULTS: Omit<
  Config,
  | 'dataDir'
  | 'agentsDir'
  | 'sessionsDir'
  | 'memoryDir'
  | 'skillsDir'
  | 'builtinSkillsDir'
  | 'logsDir'
  | 'pluginsDir'
  | 'plansDir'
  | 'harnessesDir'
  | 'subAgentsDir'
  | 'provider'
  | 'permission'
> = {
  logLevel: 'info',
  devPort: DEFAULT_UI_PORT,
  permissionMode: 'auto',
  skipWindowsHardSafetyChecks: false,
  skipParentDeathGuard: false,
  sseErrorPush: {
    history: true,
    stream: true,
  },
  beta: Object.fromEntries(
    (Object.keys(BETA_FEATURE_DEFS) as (keyof BetaConfig)[]).map((key) => [
      key,
      resolveBetaFeature(key, undefined, { buildEnv: 'dev' }),
    ]),
  ) as unknown as BetaConfig,
  agents: { default: {} },
  // 记忆配置的唯一缺省值：所有渠道默认使用 V2，生成与使用开启。只填补缺失字段：配置里写了版本或开关的，
  // 按所写的值解析，设置页关闭后不会被缺省值重新打开；配置没有显式选择版本（`explicitMemoryVersion`）时取这里的版本。
  // 新安装与升级前已关闭旧版记忆的用户由 ensureConfigFile 显式写入关闭。
  memory: {
    // 已有配置缺少此字段时保留历史行为；新安装由 ensureConfigFile 显式关闭。
    enabled: true,
    v2_enabled: true,
    proactive: false,
    dailyDigest: {
      enabled: false,
    },
    v2: { ...MEMORY_V2_DEFAULTS, writeEnabled: true, recallEnabled: true },
  },
  subagent: { ...SUBAGENT_CONFIG_DEFAULTS },
  skillEvolve: SKILL_EVOLVE_CONFIG_DEFAULTS,
  sessionRotate: {
    enabled: true,
    activeSessionLookbackHours: 12,
  },
  agentStop: { ...AGENT_STOP_DETECTOR_DEFAULTS },
  asr: { ...ASR_DEFAULTS }, // Cloud ASR master switch only. Seed / Qwen client providers and their WS bridge were retired; Amadeus uses the authenticated HTTP+SSE proxy from Web/Electron. Legacy `asr.mode` / `asr.proxyBaseUrl` / `asr.primaryProvider` / `asr.fallbackProvider` / `asr.{seed,qwen}.*` are dropped on parse with a warn.
  skills: DEFAULT_SKILLS_CONFIG,
  askUser: { ...ASK_USER_CONFIG_DEFAULTS },
  dataContribution: { ...DATA_CONTRIBUTION_CONFIG_DEFAULTS },
  sessionTitle: {
    // Default ON. See `SessionTitleConfig`.
    enabled: true,
  },
  miniAppSuggestion: { enabled: true },
  promptSuggestion: {
    // Unset: the effective default is resolved with the remote policy.
  },
  quotaAutoResume: QUOTA_AUTO_RESUME_DEFAULTS,
  mergeRequests: parseMergeRequestsConfig({}),
  productionParity: false,
  nextStepBox: {},
  plugins: parsePluginsConfig(undefined),
  pluginRecommendation: parsePluginRecommendationConfig({}),
  cli: {
    spawn: {
      enabled: false,
    },
  },
  browser: { ...BROWSER_CONFIG_DEFAULTS },
  // No status line items by default: the TUI picks its build-specific default
  // when `tui.statusLine` is absent.
  tui: {},
  telemetry: { enabled: false, metrics: false, diagnostics: false },
  opencode: {
    xdg: {
      dataIsolation: false,
      startupImport: 'off',
    },
    keepAlive: {
      enabled: false,
      maxProcesses: 5,
      maxLifetimeMs: 28_800_000,
      agents: ['mavis', 'main', 'verifier', 'code-reviewer'],
    },
    spawnConcurrency: 3,
  },
  contextManagement: {
    disableSystemReminderModels: [],
    cuMaxScreenshotsInContext: 2,
  },
  runawayGuard: { enabled: true, bunnyRoundBudgetBlock: false },
  toolResultCompaction: { ...TOOL_RESULT_COMPACTION_DEFAULTS },
  compaction: { modelMode: 'off', ...COMPACTION_CONFIG_DEFAULTS },
  requestMedia: { ...REQUEST_MEDIA_DEFAULTS },
  agentRuntime: {
    // Single source of truth lives in `./agent-runtime-config.ts` so the
    // default and the union type cannot drift.
    defaultFramework: DEFAULT_AGENT_RUNTIME_FRAMEWORK,
  },
  ...parseWorktreeConfig({}),
  review: {
    mode: 'inline',
    turnDiffCard: 'concise',
    modeSource: 'default',
  },
  goal: structuredClone(GOAL_CONFIG_DEFAULTS),
  sandbox: structuredClone(SANDBOX_CONFIG_DEFAULTS),
  goalWarnings: [],
  configIssues: [],
};

/** Creates or prepares config.yaml and reports what it wrote (see ConfigFileWrite). */
function ensureConfigFile(): ConfigFileWrite {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(configPath)) {
    const fromSha256 = fileSha256(configPath);
    prepareConfigFileForRead(configPath);
    // 只迁移本 profile 的 config.yaml；外部传入的配置文件按同一规则解析，不改写文件。
    rewriteConfigOnDisk(configPath, migrateLegacyMemoryOffToV2, 'legacy memory switch migration');
    const { text, sha256: toSha256 } = readConfigTextWithSha256(configPath);
    // Untouched defaults written before lifecycle tracking existed are not the user's.
    const matchesDefaults =
      text !== undefined &&
      isManagedRuntime() &&
      holdsOnlyDefaults(parseConfigText(text), defaultConfigDocuments());
    return {
      ...(toSha256 !== fromSha256 ? { rewrite: { fromSha256, toSha256 } } : {}),
      ...(matchesDefaults ? { matchesDefaultsSha256: toSha256 } : {}),
    };
  }

  // In non-managed runtime (pnpm dev / npm package), the UI onboarding flow
  // owns config.yaml generation — it walks the user through getting an API
  // key and writes the file. Daemon must NOT pre-seed a placeholder here,
  // otherwise the UI flow has no way to know whether the user has actually
  // configured anything.
  //
  // However, when a worktree daemon starts with a derived dataDir (e.g.
  // <dataDir>-feature-foo/), the developer's API keys live in the default
  // dataDir (<dataDir>/config.yaml). Copy it over so the worktree daemon
  // inherits the existing configuration.
  if (!isManagedRuntime()) {
    const defaultDataDir = resolveDataDir({ homeDir: os.homedir() });
    const defaultConfigPath = path.join(defaultDataDir, 'config.yaml');
    if (configPath !== defaultConfigPath && fs.existsSync(defaultConfigPath)) {
      restrictConfigFileSync(defaultConfigPath);
      writePrivateConfigFileSync(configPath, fs.readFileSync(defaultConfigPath), true);
      return { copied: true };
    }
    return {};
  }

  const defaults = yaml.dump(defaultConfigDocument());
  writePrivateConfigFileSync(configPath, defaults, true);
  return { generatedSha256: textSha256(defaults) };
}

/** Defaults of every build and region, with and without the preset provider, as parsed back. */
let cachedDefaultConfigDocuments: Record<string, unknown>[] | undefined;
function defaultConfigDocuments(): Record<string, unknown>[] {
  cachedDefaultConfigDocuments ??= (Object.keys(DEFAULT_MODEL_PRESETS) as PresetKey[]).flatMap(
    (key) => {
      const urls = defaultPresetBaseURLs(key);
      return [
        parseConfigText(yaml.dump(defaultConfigDocument(key, false))),
        ...urls.map((url) => parseConfigText(yaml.dump(defaultConfigDocument(key, true, url)))),
      ];
    },
  );
  return cachedDefaultConfigDocuments;
}

/** The config.yaml a managed runtime writes on first install. */
function defaultConfigDocument(
  presetKey = getRuntimePresetKey(),
  withProvider = managedPresetBaseUrlSyncEnabled,
  baseURL = ON_DISK_PRESET_BASE_URLS[presetKey],
): Record<string, unknown> {
  const preset = DEFAULT_MODEL_PRESETS[presetKey];
  const provider =
    withProvider && preset.provider.minimax
      ? ({
          ...preset.provider,
          minimax: {
            ...preset.provider.minimax,
            options: { ...preset.provider.minimax.options, baseURL },
          },
        } as ModelsConfig)
      : preset.provider;
  return {
    logLevel: DEFAULTS.logLevel,
    provider: withProvider ? provider : undefined,
    defaultModel: preset.defaultModel,
    // 首装即写出 "数据用于优化体验" 开关，让 Desktop / TUI 全新安装都有一份可见、
    // 可编辑的显式默认值(开启),而不是隐式依赖 `DEFAULTS`。只写 `enabled`——
    // `enabledSource` 是解析时生成的,落进文件只会变成一个没人读的死字段。
    dataContribution: { enabled: DATA_CONTRIBUTION_CONFIG_DEFAULTS.enabled },
    // 仅新安装写入，避免改变已有用户缺省开启的选择；V2 的生成与使用同样默认关闭。
    memory: freshInstallMemoryConfig(),
    // 首装写出可编辑的安全默认值；已有文件不补写、不覆盖用户选择。
    skipWindowsHardSafetyChecks: DEFAULTS.skipWindowsHardSafetyChecks,
    skipParentDeathGuard: DEFAULTS.skipParentDeathGuard,
  };
}

function readConfigFile(configPath = getConfigPath()): Record<string, unknown> {
  try {
    return parseConfigText(fs.readFileSync(configPath, 'utf-8'));
  } catch {
    return {};
  }
}

let _cached: Config | null = null;

// ── BYOK config parsing + required provider overrides: see ./byok-config.ts ──

const REQUIRED_PROVIDER_OVERRIDE_DEPS: RequiredProviderOverrideDeps = {
  isManagedRuntime,
  shouldEnforceManagedProviderProtection,
  getManagedPreset: () => DEFAULT_MODEL_PRESETS[getRuntimePresetKey()],
  isManagedPresetBaseUrl,
};

let legacyByokProviderMigrationEnabled = true;
let managedPresetBaseUrlSyncEnabled = true;

export function setLegacyByokProviderMigrationEnabled(enabled: boolean): void {
  legacyByokProviderMigrationEnabled = enabled;
}

/** Hosts sharing config with older clients can use the current preset without persisting it. */
export function setManagedPresetBaseUrlSyncEnabled(enabled: boolean): void {
  managedPresetBaseUrlSyncEnabled = enabled;
}

export function prepareConfigFileForRead(configPath: string): void {
  restrictConfigFileSync(configPath);
  restrictLegacyByokBackups(configPath);
  if (legacyByokProviderMigrationEnabled) {
    migrateLegacyByokProvidersOnDisk(configPath, REQUIRED_PROVIDER_OVERRIDE_DEPS);
  }
  if (managedPresetBaseUrlSyncEnabled) syncManagedPresetBaseUrl(configPath);
}

export function resetConfig(): void {
  _cached = null;
}

let cachedConfigSignature: string | undefined;
export function getConfig(): Config {
  const signature = configFileSignature(getConfigPath());
  if (_cached && signature === cachedConfigSignature) return _cached;
  _cached = null;

  const before = snapshotConfigFile(getConfigPath());
  const write = ensureConfigFile();
  // The signature is taken before the content (as Magpie's filememo stats before it reads): a
  // write by another runtime landing between the two pairs the old signature with whatever was
  // read, and the next call reads again. The other order could pair new content's signature
  // with old content and keep it until the file changed again.
  const readSignature = configFileSignature(getConfigPath());
  const file = readConfigFileForResolve(getConfigPath());
  const fileIssues = [
    ...trackConfigFileLifecycle(getConfigPath(), before, write, file),
    ...file.issues,
  ];
  const resolved = withWholeFileFallback(resolveConfigFromRaw(file.raw, getDataDir()), file);
  _cached =
    fileIssues.length > 0
      ? { ...resolved, configIssues: [...fileIssues, ...resolved.configIssues] }
      : resolved;
  cachedConfigSignature = readSignature;
  reportConfigIssues(_cached.configIssues);
  return _cached;
}

export function resolveConfigFromRaw(raw: Record<string, unknown>, dataDir: string): Config {
  const storageRetention = parseStorageRetentionConfig(raw);
  // A section parser that rejects its input must not take the whole config down:
  // a single bad value would otherwise stop every runtime from starting, and a
  // restart reads the same file again. The section falls back to its default and
  // the problem is reported through `configIssues` instead.
  const configIssues: ConfigIssue[] = [];
  const section = createSectionFallback(raw, configIssues);
  // Sections whose default would undo the user's intent: when invalid, a
  // stricter value replaces the default (plugins: official only; skillEvolve: off)
  // and the issue says so, which is what the notice copy goes by.
  const failClosed = <T>(
    name: string,
    parse: (source: Record<string, unknown>) => T,
    strict: (value: T) => T,
    fallback?: () => T,
  ): T => {
    const start = configIssues.length;
    const value = section(name, parse, fallback);
    if (configIssues.length === start) return value;
    for (let index = start; index < configIssues.length; index += 1) {
      configIssues[index] = { ...configIssues[index]!, failClosed: true };
    }
    return strict(value);
  };
  const rawSSEErrorPush = raw.sseErrorPush;
  const sseErrorPush =
    rawSSEErrorPush != null &&
    typeof rawSSEErrorPush === 'object' &&
    !Array.isArray(rawSSEErrorPush)
      ? (rawSSEErrorPush as Record<string, unknown>)
      : undefined;

  // devPort resolution (kept in Config for UI dev server)
  let devPort = typeof raw.devPort === 'number' ? raw.devPort : DEFAULTS.devPort;
  if (shouldUseGitAutoConfig() && !shouldPreferExplicitPort()) {
    const gitInfo = detectGitPortInfo();
    if (gitInfo.autoDetected) {
      devPort = gitInfo.uiPort;
    }
  }
  const goalParsed = section('goal', (source) => parseGoalConfig(source.goal));
  const managedProvider = section(['provider', 'defaultModel'], (source) =>
    applyRequiredProviderOverrides(
      {
        provider:
          source.provider != null &&
          typeof source.provider === 'object' &&
          !Array.isArray(source.provider)
            ? normalizeLegacyThinkingEfforts(source.provider as ModelsConfig)
            : {},
        defaultModel: typeof source.defaultModel === 'string' ? source.defaultModel : undefined,
      },
      REQUIRED_PROVIDER_OVERRIDE_DEPS,
    ),
  );
  const managedContext = section(
    'minimaxModelContextLimits',
    (source) => {
      const limits = parseModelContextLimits(source.minimaxModelContextLimits);
      return {
        limits,
        provider: applyManagedMinimaxContextLimits(managedProvider.provider, limits),
      };
    },
    () => ({ limits: undefined, provider: managedProvider.provider }),
  );
  const minimaxModelContextLimits = managedContext.limits;
  const { explicitPtc, ...beta } = section('beta', (source) => parseBetaConfig(source));

  return {
    logLevel: typeof raw.logLevel === 'string' ? raw.logLevel : DEFAULTS.logLevel,
    devPort,
    ...managedProvider,
    provider: managedContext.provider,
    defaultModelVariant:
      typeof raw.defaultModelVariant === 'string' ? raw.defaultModelVariant : undefined,
    defaultModelThinking:
      raw.defaultModelThinking &&
      typeof raw.defaultModelThinking === 'object' &&
      typeof (raw.defaultModelThinking as Record<string, unknown>).effort === 'string'
        ? { effort: (raw.defaultModelThinking as { effort: string }).effort }
        : undefined,
    defaultModelContextWindow:
      Number.isSafeInteger(raw.defaultModelContextWindow) &&
      Number(raw.defaultModelContextWindow) > 0 &&
      Number(raw.defaultModelContextWindow) <= 2_147_483_647
        ? Number(raw.defaultModelContextWindow)
        : undefined,
    ...section(['advisor', 'defaultAdvisor'], (source) => parseAdvisorConfigFields(source)),
    minimax_api: section('minimax_api', (source) => parseMinimaxApiConfig(source.minimax_api)),
    minimaxModelContextLimits,
    custom_provider: section('custom_provider', (source) =>
      parseCustomProvidersConfig(source.custom_provider),
    ),
    minimaxModelSource:
      typeof raw.minimaxModelSource === 'string' &&
      (raw.minimaxModelSource === 'token_plan' || raw.minimaxModelSource === 'minimax_api_key')
        ? raw.minimaxModelSource
        : undefined,
    nexus:
      raw.nexus != null && typeof raw.nexus === 'object' && !Array.isArray(raw.nexus)
        ? (() => {
            const parsed: NexusConfig = {};
            if (typeof Reflect.get(raw.nexus, 'enabled') === 'boolean') {
              parsed.enabled = Reflect.get(raw.nexus, 'enabled') as boolean;
            }

            const rawModel = Reflect.get(raw.nexus, 'model');
            if (
              rawModel != null &&
              typeof rawModel === 'object' &&
              !Array.isArray(rawModel) &&
              typeof Reflect.get(rawModel, 'providerID') === 'string' &&
              typeof Reflect.get(rawModel, 'modelID') === 'string'
            ) {
              parsed.model = {
                providerID: Reflect.get(rawModel, 'providerID') as string,
                modelID: Reflect.get(rawModel, 'modelID') as string,
                ...(typeof Reflect.get(rawModel, 'variant') === 'string'
                  ? {
                      variant: Reflect.get(rawModel, 'variant') as string,
                    }
                  : {}),
              };
            }

            return Object.keys(parsed).length > 0 ? parsed : undefined;
          })()
        : undefined,
    defaultLightModel:
      typeof raw.defaultLightModel === 'string' ? raw.defaultLightModel : undefined,
    ...(raw.offline === true ||
    (raw.telemetry != null &&
      typeof raw.telemetry === 'object' &&
      !Array.isArray(raw.telemetry) &&
      (raw.telemetry as Record<string, unknown>).offline === true)
      ? { offline: true }
      : typeof raw.offline === 'boolean'
        ? { offline: raw.offline }
        : {}),
    skipWindowsHardSafetyChecks: raw.skipWindowsHardSafetyChecks === true,
    skipParentDeathGuard: raw.skipParentDeathGuard === true,
    diagnostics: section('diagnostics', (source) => parseDiagnosticsConfig(source.diagnostics)),
    ...section('startupRecoveryFault', (source) =>
      parseStartupRecoveryFault(source.startupRecoveryFault),
    ),
    ...section('bunnyInboxFault', (source) =>
      parseTestFault('bunnyInboxFault', source.bunnyInboxFault),
    ),
    ...section('bunnyOutboxFault', (source) =>
      parseTestFault('bunnyOutboxFault', source.bunnyOutboxFault),
    ),
    ...section('pluginAppearanceStartupFault', (source) =>
      parsePluginAppearanceStartupFault(source.pluginAppearanceStartupFault),
    ),
    permissionMode:
      typeof raw.permissionMode === 'string' &&
      ['default', 'bypassPermissions', 'auto', 'off'].includes(raw.permissionMode)
        ? (raw.permissionMode as PermissionMode)
        : DEFAULTS.permissionMode,
    permission: section('permission', (source) => parsePermissionConfig(source)),
    sseErrorPush: {
      history:
        typeof sseErrorPush?.history === 'boolean'
          ? (sseErrorPush.history as boolean)
          : DEFAULTS.sseErrorPush.history,
      stream:
        typeof sseErrorPush?.stream === 'boolean'
          ? (sseErrorPush.stream as boolean)
          : DEFAULTS.sseErrorPush.stream,
    },
    notifications: section('notifications', (source) =>
      parseNotificationsConfig(source.notifications),
    ),
    dataDir,
    agentsDir: path.join(dataDir, 'agents'),
    sessionsDir: path.join(dataDir, 'sessions'),
    memoryDir: path.join(dataDir, 'memory'),
    skillsDir: path.join(dataDir, 'skills'),
    builtinSkillsDir: path.join(dataDir, '.builtin-skills'),
    logsDir: path.join(dataDir, 'logs'),
    pluginsDir: path.join(dataDir, 'plugins'),
    plansDir: path.join(dataDir, 'plans'),
    harnessesDir: path.join(dataDir, 'harnesses'),
    subAgentsDir: path.join(dataDir, 'subagents'),
    beta,
    explicitPtc,
    agents: section('agents', (source) => parseAgentsConfig(source.agents)),
    memory: section('memory', (source) => parseMemoryConfig(source, DEFAULTS.memory)),
    subagent: section('subagent', (source) => parseSubagentConfig(source.subagent)),
    skillEvolve: failClosed(
      'skillEvolve',
      (source) => parseSkillEvolveConfig(source, beta),
      // Sub-gates are derived from `enabled` when parsed: close them as well.
      (value) => ({
        ...structuredClone(value),
        enabled: false,
        builtinMrEnabled: false,
        proposal: { ...structuredClone(value.proposal), enabled: false },
      }),
      () => structuredClone(DEFAULTS.skillEvolve),
    ),
    sessionRotate: section('sessionRotate', (source) => parseSessionRotateConfig(source)),
    agentStop: section('agentStop', (source) => parseAgentStopDetectorConfig(source)),
    asr: section('asr', (source) => parseAsrConfig(source)),
    skills: section('skills', (source) => parseSkillsConfig(source)),
    askUser: section('askUser', (source) => parseAskUserConfig(source, DEFAULTS.askUser)),
    dataContribution: section('dataContribution', (source) =>
      parseDataContributionConfig(source, DEFAULTS.dataContribution),
    ),
    sessionTitle: section('sessionTitle', (source) => parseSessionTitleConfig(source)),
    promptSuggestion: section('promptSuggestion', (source) =>
      parseExplicitEnabled(source.promptSuggestion),
    ),
    quotaAutoResume: section('quotaAutoResume', (source) => parseQuotaAutoResumeConfig(source)),
    mergeRequests: section('mergeRequests', (source) => parseMergeRequestsConfig(source)),
    productionParity: raw.productionParity === true,
    nextStepBox: section('nextStepBox', (source) => parseExplicitEnabled(source.nextStepBox)),
    genUi: section('genUi', (source) => parseExplicitEnabled(source.genUi)),
    bunny: section('bunny', (source) => parseBunnyConfig(source)),
    plugins: failClosed(
      'plugins',
      (source) => parsePluginsConfig(source.plugins),
      () => ({ forbidden: readableForbiddenPlugins(raw.plugins), onlyOfficial: true }),
    ),
    pluginRecommendation: section('pluginRecommendation', (source) =>
      parsePluginRecommendationConfig(source),
    ),
    miniAppSuggestion: section('miniAppSuggestion', (source) =>
      parseMiniAppSuggestionConfig(source),
    ),
    cli: section('cli', (source) => parseCliConfig(source)),
    browser: section('browser', (source) => parseBrowserConfig(source.browser)),
    tui: section('tui', (source) => parseTuiConfig(source)),
    telemetry: section('telemetry', (source) => parseTelemetryConfig(source.telemetry)),
    opencode: section('opencode', (source) =>
      parseOpenCodeAdapterConfig(source, DEFAULTS.opencode),
    ),
    contextManagement: section('contextManagement', (source) =>
      parseContextManagementConfig(source, DEFAULTS.contextManagement),
    ),
    runawayGuard: section('runawayGuard', (source) =>
      resolveRunawayGuardConfig(source.runawayGuard),
    ),
    toolResultCompaction: section('toolResultCompaction', (source) =>
      parseToolResultCompactionConfig(source.toolResultCompaction),
    ),
    compaction: section('compaction', (source) =>
      parseCompactionConfig(source.compaction, {
        defaultModelMode: defaultCompactionModelMode(beta.compactionModel),
      }),
    ),
    requestMedia: section('requestMedia', (source) => parseRequestMediaConfig(source.requestMedia)),
    agentRuntime: section('agentRuntime', (source) => parseAgentRuntimeConfig(source.agentRuntime)),
    contentReview: section('contentReview', (source) => parseContentReviewConfig(source)),
    mcpToolSearch: section('mcpToolSearch', (source) => parseMcpToolSearchConfig(source)),
    review: section('review', (source) =>
      parseReviewConfig(source.review, structuredClone(DEFAULTS.review)),
    ),
    ...section(
      ['worktreeAutoCleanupEnabled', 'worktreeKeepCount', 'worktreeRefreshBeforeCreate'],
      (source) => parseWorktreeConfig(source),
    ),
    smartCleanup: section('smartCleanup', (source) => parseExplicitEnabled(source.smartCleanup)),
    ...(storageRetention ? { storageRetention } : {}),
    goal: goalParsed.config,
    goalWarnings: goalParsed.warnings,
    sandbox: section('sandbox', (source) => parseSandboxConfig(source.sandbox)),
    configIssues,
  };
}

/** The `compaction.modelMode` a build resolves to when config.yaml names none. */
function defaultCompactionModelMode(compactionModelEnabled: boolean): CompactionModelMode {
  return compactionModelEnabled ? 'cache_expired' : 'off';
}

function parseBetaConfig(raw: Record<string, unknown>): BetaConfig & PtcConfigFields {
  const obj =
    raw.beta != null && typeof raw.beta === 'object' && !Array.isArray(raw.beta)
      ? (raw.beta as Record<string, unknown>)
      : {};

  const context = betaResolutionContextFor(raw);
  const result = {} as BetaConfig;
  for (const key of Object.keys(BETA_FEATURE_DEFS) as (keyof BetaConfig)[]) {
    result[key] = resolveBetaFeature(key, obj[key], context);
  }
  return Object.assign(result, parseExplicitPtc(raw));
}

function parseSessionRotateConfig(raw: Record<string, unknown>): SessionRotateConfig {
  const defaults = DEFAULTS.sessionRotate;
  const sr = raw.sessionRotate;
  if (sr == null || typeof sr !== 'object' || Array.isArray(sr)) return { ...defaults };
  const obj = sr as Record<string, unknown>;
  const rawLookback = obj.activeSessionLookbackHours;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : defaults.enabled,
    activeSessionLookbackHours:
      typeof rawLookback === 'number' && Number.isFinite(rawLookback) && rawLookback > 0
        ? rawLookback
        : defaults.activeSessionLookbackHours,
  };
}

function parseSessionTitleConfig(raw: Record<string, unknown>): SessionTitleConfig {
  const defaults = DEFAULTS.sessionTitle;
  const rawSessionTitle = raw.sessionTitle;
  if (
    rawSessionTitle == null ||
    typeof rawSessionTitle !== 'object' ||
    Array.isArray(rawSessionTitle)
  ) {
    return { ...defaults };
  }
  const obj = rawSessionTitle as Record<string, unknown>;
  const rawModel = obj.model;
  let model: string | null | undefined;
  if (rawModel === null) {
    model = null;
  } else if (typeof rawModel === 'string') {
    const trimmed = rawModel.trim();
    model = trimmed.length > 0 ? trimmed : null;
  }
  const rawEffort = typeof obj.effort === 'string' ? obj.effort.trim() : '';
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : defaults.enabled,
    ...(model !== undefined ? { model } : {}),
    ...(rawEffort ? { effort: rawEffort } : {}),
  };
}

function parseCliConfig(raw: Record<string, unknown>): CliConfig {
  const defaults = DEFAULTS.cli;
  const rawCli = raw.cli;
  if (rawCli == null || typeof rawCli !== 'object' || Array.isArray(rawCli)) {
    return { spawn: { ...defaults.spawn } };
  }
  const rawSpawn = (rawCli as Record<string, unknown>).spawn;
  if (rawSpawn == null || typeof rawSpawn !== 'object' || Array.isArray(rawSpawn)) {
    return { spawn: { ...defaults.spawn } };
  }
  const spawnObj = rawSpawn as Record<string, unknown>;
  return {
    spawn: {
      enabled: typeof spawnObj.enabled === 'boolean' ? spawnObj.enabled : defaults.spawn.enabled,
    },
  };
}

function parseContentReviewConfig(
  raw: Record<string, unknown>,
): { enabled?: boolean; testBaseURL?: string } | undefined {
  const obj = raw.contentReview;
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const result: { enabled?: boolean; testBaseURL?: string } = {};
  const enabled = Reflect.get(obj, 'enabled');
  if (typeof enabled === 'boolean') result.enabled = enabled;
  const testBaseURL = Reflect.get(obj, 'testBaseURL');
  if (typeof testBaseURL === 'string' && testBaseURL.trim()) {
    result.testBaseURL = testBaseURL.trim();
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

// ---------------------------------------------------------------------------
// Port resolution — compute the target local runtime port from env / git / defaults
// ---------------------------------------------------------------------------

/**
 * Resolve on every call: explicit profile port → enabled git detection → env port → default.
 */
export function resolvePort(): number {
  const explicitPort = getExplicitPortEnv();

  if (shouldUseGitAutoConfig() && !shouldPreferExplicitPort()) {
    const gitInfo = detectGitPortInfo();
    if (gitInfo.autoDetected) {
      return gitInfo.runtimePort;
    }
  }

  return explicitPort ?? DEFAULT_PORT;
}

/**
 * Legacy OpenCode listens on a dedicated offset above the runtime port range.
 * New sessions do not use this; existing daemon callers still compile against it.
 */
export function getOpenCodePort(runtimePort = resolvePort()): number {
  const preferredPort = runtimePort + OPENCODE_PORT_OFFSET;
  if (preferredPort <= MAX_TCP_PORT) {
    return preferredPort;
  }

  const fallbackPort = runtimePort + OPENCODE_FALLBACK_OFFSET;
  if (fallbackPort <= MAX_TCP_PORT) {
    return fallbackPort;
  }

  throw new Error(
    `Cannot allocate an OpenCode sidecar port for runtime port ${String(runtimePort)}; choose a runtime port <= ${String(MAX_TCP_PORT - OPENCODE_FALLBACK_OFFSET)}.`,
  );
}

function parseTelemetryConfig(raw: unknown): TelemetryConfig {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULTS.telemetry };
  }
  const enabled = Reflect.get(raw, 'enabled');
  return {
    enabled: typeof enabled === 'boolean' ? enabled : DEFAULTS.telemetry.enabled,
    metrics: Reflect.get(raw, 'metrics') === true,
    diagnostics: Reflect.get(raw, 'diagnostics') === true,
  };
}

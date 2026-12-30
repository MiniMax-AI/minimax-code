import { existsSync, lstatSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { shellTokenizeWithMetadata } from '@mavis/permission';
import {
  NetworkConfigSchema,
  SandboxRuntimeConfigSchema,
  type NetworkConfig,
  type SandboxRuntimeConfig,
  type SandboxViolationEvent,
} from '@minimax/mcode-sandbox-runtime';
import {
  __getCommandTextMapSize,
  SandboxManager,
} from '@minimax/mcode-sandbox-runtime/dist/sandbox/sandbox-manager.js';

import { SandboxError } from '../sandbox-errors.js';
import {
  collectAllowedBrokerRunRoots,
  expandCanonicalTargetVariants,
  validateAuthBrokerEndpointCandidate,
} from './shared-path-utils.js';
import type {
  SandboxAllowedAuthBrokerEndpoint,
  SandboxBackendCapabilities,
  SandboxBackendHooks,
  SandboxEffectivePolicy,
  SandboxInvocationHandle,
  SandboxPlatformBackend,
  SandboxWrapInput,
  SandboxWrapResult,
} from './types.js';

interface SrtViolationStorePort {
  getTotalCount(): number;
  subscribe(listener: (violations: SandboxViolationEvent[]) => void): () => void;
}

interface SrtMacosManagerPort {
  initialize(
    config: SandboxRuntimeConfig,
    askCallback: undefined,
    enableLogMonitor: boolean,
  ): Promise<void>;
  getConfig(): SandboxRuntimeConfig | undefined;
  updateConfig(config: SandboxRuntimeConfig): void;
  wrapWithSandbox: typeof SandboxManager.wrapWithSandbox;
  getSandboxViolationStore(): SrtViolationStorePort;
  cleanupAfterCommand(): void;
  reset(): Promise<void>;
}

const SRT_MACOS_CAPABILITIES: SandboxBackendCapabilities = Object.freeze({
  perCallFilesystem: true,
  operationScopedDelete: 'source-unlink',
  liveNetworkRuleSwap: true,
  filesystemModes: ['read_only', 'workspace_write', 'delete_guard', 'full_access'] as const,
  networkModes: ['deny', 'allow_all'] as const,
  localAccessLevels: ['open', 'restricted'] as const,
  credentialFileMask: 'deny-only',
  cleanupGranularity: 'process-wide',
});

/**
 * Build-time constant for the bundled SRT runtime version. It must match the exact
 * `@minimax/mcode-sandbox-runtime` pin in `packages/local-runtime-v2/package.json`;
 * the srt-macos unit tests fail on drift. Reading the dependency's `package.json`
 * via `createRequire` at runtime is forbidden here: the published TUI bundle does
 * not ship that file, and the unhandled `MODULE_NOT_FOUND` fired before
 * `manager.initialize()` and left the whole sandbox in `failed`.
 */
const SRT_RUNTIME_VERSION = '0.0.74-mcode.2';

export function createSrtMacosBackend(
  manager: SrtMacosManagerPort = SandboxManager,
  runtimeVersion = SRT_RUNTIME_VERSION,
): SandboxPlatformBackend {
  const validatedPolicies = new WeakMap<SandboxEffectivePolicy, SandboxRuntimeConfig>();
  let publishedConfig = restrictiveRuntimeConfig();
  let publishedAllowGitConfig = true;
  let configRevision = 0;
  let preparedNetworkBase = publishedConfig.network;
  let unsubscribeViolations: (() => void) | undefined;

  return {
    id: 'srt-macos',
    capabilities: SRT_MACOS_CAPABILITIES,
    describeVersions: () => ({ backendVersion: runtimeVersion, upstreamVersion: '0.0.74' }),
    validatePolicy(policy) {
      const config = SandboxRuntimeConfigSchema.parse(runtimeConfig(policy));
      validatedPolicies.set(policy, config);
      preparedNetworkBase = config.network;
    },
    async initialize(policy, hooks) {
      const config =
        validatedPolicies.get(policy) ?? SandboxRuntimeConfigSchema.parse(runtimeConfig(policy));
      unsubscribeViolations?.();
      unsubscribeViolations = subscribeToViolations(manager.getSandboxViolationStore(), hooks);
      try {
        // macOS log stream scans system logs even while the runtime is idle.
        // Disable that diagnostic collector; sandbox enforcement is configured separately.
        await manager.initialize(config, undefined, false);
        publishedConfig = config;
        publishedAllowGitConfig = effectiveAllowGitConfig(policy);
        configRevision += 1;
        preparedNetworkBase = config.network;
      } catch (error) {
        unsubscribeViolations();
        unsubscribeViolations = undefined;
        throw error;
      }
    },
    updateConfig(policy) {
      publishedConfig = validatedPolicies.get(policy) ?? runtimeConfig(policy);
      publishedAllowGitConfig = effectiveAllowGitConfig(policy);
      preparedNetworkBase = publishedConfig.network;
      manager.updateConfig(publishedConfig);
      configRevision += 1;
    },
    async prepareNetworkPolicy(policy) {
      const network = NetworkConfigSchema.parse(networkConfig(policy, preparedNetworkBase));
      return { backendId: 'srt-macos', opaque: network };
    },
    publishNetworkPolicy(policy) {
      publishedConfig = { ...publishedConfig, network: policy.opaque as NetworkConfig };
      preparedNetworkBase = publishedConfig.network;
      manager.updateConfig(publishedConfig);
      configRevision += 1;
    },
    async wrap(input): Promise<SandboxWrapResult> {
      try {
        const gitTemplateDir = join(input.sandboxTempDir, 'git-templates-empty');
        await mkdir(gitTemplateDir, { recursive: true });
        const localAccess: 'open' | 'restricted' =
          publishedConfig.allowAppleEvents === true ? 'open' : 'restricted';
        const allowGitConfig =
          input.filesystem.allowGitConfig ?? (configRevision > 0 ? publishedAllowGitConfig : true);
        const observation = {
          sampling: 'wrap_requested',
          backend_config_revision: configRevision,
          local_access: localAccess,
          allow_git_config: allowGitConfig,
          network_decision_generation: null,
        };
        const rawCommand = await manager.wrapWithSandbox(
          input.command,
          undefined,
          perInvocationConfig(input),
          input.abortSignal,
          {
            commandId: input.commandId,
            commandText: input.commandText,
            baseEnv: input.baseEnv,
            sandboxTempDir: input.sandboxTempDir,
          },
        );
        const command = await injectTrailingSeatbeltProtections(rawCommand, {
          input,
          localAccess,
          allowGitConfig,
        });
        return {
          command,
          observation,
          env: {
            GIT_TEMPLATE_DIR: gitTemplateDir,
            ...input.baseEnv,
            MAVIS_TRASH_FORCE_MV: '1',
          },
          handle: { backendId: 'srt-macos', invocationId: input.commandId },
        };
      } catch (error) {
        throw new SandboxError(
          'SANDBOX_WRAP_FAILED',
          'pre-spawn',
          error instanceof Error ? error.message : 'SRT failed to wrap command',
        );
      }
    },
    async onInvocationEnd(_handle: SandboxInvocationHandle): Promise<void> {
      // SRT cleanup is process-wide; the service calls it only after all leases retire.
    },
    async onProcessCleanup() {
      manager.cleanupAfterCommand();
    },
    async reset() {
      unsubscribeViolations?.();
      unsubscribeViolations = undefined;
      await manager.reset();
      publishedConfig = restrictiveRuntimeConfig();
      publishedAllowGitConfig = true;
      preparedNetworkBase = publishedConfig.network;
    },
  };
}

function effectiveAllowGitConfig(policy: SandboxEffectivePolicy): boolean {
  return policy.filesystem.allowGitConfig ?? policy.filesystem.mode !== 'read_only';
}

function runtimeConfig(policy: SandboxEffectivePolicy): SandboxRuntimeConfig {
  const localOpen = policy.localAccess === 'open';
  return {
    network: networkConfig(
      policy.network,
      {
        allowedDomains: [],
        deniedDomains: [],
        strictAllowlist: true,
        allowAll: false,
      },
      policy.localAccess,
    ),
    filesystem: {
      disabled: false,
      denyRead: [...policy.filesystem.denyRead],
      allowRead: [],
      allowWrite: [],
      unlinkAllowOnly: [],
      denyWrite: [...policy.filesystem.denyWrite],
      // Upstream SRT's built-in `.git/config` rule is host-cwd-anchored and
      // blocks `git init` / `git clone` inside `sandboxTempDir`; keep SRT's
      // internal flag open and enforce `allowGitConfig` precisely via
      // `injectTrailingSeatbeltProtections` (excluding `sandboxTempDir`).
      allowGitConfig: true,
    },
    enableWeakerNetworkIsolation: localOpen,
    allowAppleEvents: localOpen,
    allowSecurityServer: localOpen,
    allowPty: localOpen,
  };
}

/**
 * SRT `network.disabled: true` turns the whole network subsystem off: no proxy
 * startup, unrestricted seatbelt network rules, zero proxy/cert env injection.
 * Local `AF_UNIX` socket tightening and workspace-anchored mandatory write /
 * unlink denies are appended at the tail of the generated Seatbelt profile by
 * {@link injectTrailingSeatbeltProtections}.
 */
function networkConfig(
  policy: SandboxEffectivePolicy['network'],
  previous: NetworkConfig,
  localAccess?: SandboxEffectivePolicy['localAccess'],
): NetworkConfig {
  return {
    ...previous,
    allowedDomains: [],
    deniedDomains: [...policy.deniedDomains],
    strictAllowlist: true,
    allowAll: policy.allowAll,
    ...localNetworkConfig(localAccess),
    ...(policy.enforce === false ? { disabled: true } : {}),
  };
}

function localNetworkConfig(
  localAccess: SandboxEffectivePolicy['localAccess'] | undefined,
): Partial<NetworkConfig> {
  if (localAccess === undefined) return {};
  if (localAccess === 'open') return { allowAllUnixSockets: true, allowLocalBinding: true };
  return {
    allowUnixSockets: [],
    allowAllUnixSockets: false,
    allowLocalBinding: false,
    allowMachLookup: [],
  };
}

function perInvocationConfig(input: SandboxWrapInput): Partial<SandboxRuntimeConfig> {
  return {
    filesystem: {
      disabled: false,
      allowRead: [...input.filesystem.allowRead],
      allowWrite: [...input.filesystem.allowWrite],
      unlinkAllowOnly: [...input.filesystem.unlinkAllowOnly],
      denyRead: [...input.filesystem.denyRead],
      denyWrite: [...input.filesystem.denyWrite],
      allowGitConfig: true,
    },
    git: { safeDirectories: [...input.gitSafeDirectories] },
  };
}

function extractSandboxExecProfileSpan(wrappedCommand: string):
  | {
      readonly start: number;
      readonly end: number;
      readonly profile: string;
    }
  | undefined {
  const tokens = shellTokenizeWithMetadata(wrappedCommand);
  const execIdx = tokens.findIndex((tok) => tok.value === '/usr/bin/sandbox-exec');
  if (execIdx === -1 || tokens[execIdx + 1]?.value !== '-p') return undefined;
  const prof = tokens[execIdx + 2];
  if (!prof || !prof.value.startsWith('(version 1)')) return undefined;
  return { start: prof.start, end: prof.end, profile: prof.value };
}

async function resolveOpenModeProtectedSocketRoots(input: SandboxWrapInput): Promise<string[]> {
  const envHome = input.baseEnv.HOME;
  const home = envHome && isAbsolute(envHome) ? envHome : homedir();
  const candidates = [
    ...(input.filesystem.protectedUnixSocketRoots ?? []),
    ...(input.baseEnv.MCODE_BROWSER_HOME ? [input.baseEnv.MCODE_BROWSER_HOME] : []),
    ...(process.env.MCODE_BROWSER_HOME ? [process.env.MCODE_BROWSER_HOME] : []),
    ...(home && isAbsolute(home)
      ? [join(home, '.local', 'share', 'mcode-browser'), join(home, '.minimax', 'run')]
      : []),
  ];
  return expandCanonicalTargetVariants(candidates);
}

async function buildTrailingUnixSocketRules(
  input: SandboxWrapInput,
  localAccess: 'open' | 'restricted',
): Promise<string[]> {
  if (localAccess === 'restricted') {
    // Block arbitrary local AF_UNIX IPC while preserving macOS system DNS
    // resolution (`/private/var/run/mDNSResponder`) when outbound network is open.
    return [
      '(deny network-outbound (remote unix-socket))',
      '(deny network-bind (local unix-socket))',
      '(allow system-socket (socket-domain AF_UNIX))',
      '(allow network-outbound',
      '  (remote unix-socket (path-literal "/private/var/run/mDNSResponder"))',
      '  (remote unix-socket (path-literal "/var/run/mDNSResponder"))',
      ')',
    ];
  }
  const socketSubpaths = await resolveOpenModeProtectedSocketRoots(input);
  if (socketSubpaths.length === 0) return [];
  return [
    '(deny network-outbound',
    ...socketSubpaths.map((p) => `  (remote unix-socket (subpath ${JSON.stringify(p)}))`),
    ')',
    '(deny network-bind',
    ...socketSubpaths.map((p) => `  (local unix-socket (subpath ${JSON.stringify(p)}))`),
    ')',
  ];
}

function isWorkspaceCandidateDir(candidate: string, sandboxTempDir: string): boolean {
  return (
    isAbsolute(candidate) &&
    candidate !== sandboxTempDir &&
    !candidate.endsWith('/.git') &&
    !candidate.includes('/.git/')
  );
}

async function collectNormalizedWorkspaceRoots(input: SandboxWrapInput): Promise<string[]> {
  const candidates = [input.cwd, ...input.gitSafeDirectories, ...input.filesystem.allowRead].filter(
    (dir) => isWorkspaceCandidateDir(dir, input.sandboxTempDir),
  );
  return expandCanonicalTargetVariants(candidates);
}

function addWorkspaceRepoDenyFilters(
  wsRoot: string,
  writeDenyFilters: Set<string>,
  unlinkDenyFilters: Set<string>,
): void {
  const mcpFilter = `(subpath ${JSON.stringify(join(wsRoot, '.mcp.json'))})`;
  writeDenyFilters.add(mcpFilter);
  unlinkDenyFilters.add(mcpFilter);
  const dotGit = join(wsRoot, '.git');
  let isGitDir = false;
  try {
    isGitDir = lstatSync(dotGit).isDirectory();
  } catch {
    return;
  }
  if (!isGitDir) return;
  unlinkDenyFilters.add(`(literal ${JSON.stringify(dotGit)})`);
  const hooksDir = join(dotGit, 'hooks');
  if (!existsSync(hooksDir)) return;
  const hooksFilter = `(subpath ${JSON.stringify(hooksDir)})`;
  writeDenyFilters.add(hooksFilter);
  unlinkDenyFilters.add(hooksFilter);
}

function isLiteralDenyPattern(pattern: string): boolean {
  return Boolean(pattern) && !/[*?[\]]/.test(pattern);
}

async function buildTrailingWriteAndUnlinkRules(
  input: SandboxWrapInput,
  allowGitConfig: boolean,
): Promise<string[]> {
  const writeDenyFilters = new Set<string>(['(regex #"(/|^)\\.git/hooks/.+$")']);
  const unlinkDenyFilters = new Set<string>(['(regex #"(/|^)\\.git/hooks/.+$")']);
  if (!allowGitConfig) {
    const tempVariants = input.sandboxTempDir
      ? await expandCanonicalTargetVariants([input.sandboxTempDir])
      : [];
    const tempExclusions = tempVariants
      .map((p) => ` (require-not (subpath ${JSON.stringify(p)}))`)
      .join('');
    const baseRegex = '(regex #"(/|^)\\.git/config(\\.lock)?$")';
    const gitCfgFilter =
      tempExclusions.length > 0 ? `(require-all ${baseRegex}${tempExclusions})` : baseRegex;
    writeDenyFilters.add(gitCfgFilter);
    unlinkDenyFilters.add(gitCfgFilter);
  }
  const [wsRoots, denyWrites, unlinkLiterals] = await Promise.all([
    collectNormalizedWorkspaceRoots(input),
    expandCanonicalTargetVariants(input.filesystem.denyWrite.filter(isLiteralDenyPattern)),
    expandCanonicalTargetVariants(input.filesystem.protectedUnlinkLiterals ?? []),
  ]);
  for (const wsRoot of wsRoots) {
    addWorkspaceRepoDenyFilters(wsRoot, writeDenyFilters, unlinkDenyFilters);
  }
  for (const norm of denyWrites) {
    const filter = `(subpath ${JSON.stringify(norm)})`;
    writeDenyFilters.add(filter);
    unlinkDenyFilters.add(filter);
  }
  for (const norm of unlinkLiterals) {
    unlinkDenyFilters.add(`(literal ${JSON.stringify(norm)})`);
  }
  return [
    '(deny file-write* file-write-create file-write-data',
    ...[...writeDenyFilters].map((f) => `  ${f}`),
    ')',
    '(deny file-write-unlink',
    ...[...unlinkDenyFilters].map((f) => `  ${f}`),
    ')',
  ];
}

async function readBaseEnvBrokerEndpoint(
  input: SandboxWrapInput,
): Promise<SandboxAllowedAuthBrokerEndpoint | undefined> {
  const envSock = input.baseEnv.__MAVIS_MCODE_TOOLS_BROKER_ENDPOINT?.trim() ?? '';
  const envCap = input.baseEnv.__MAVIS_MCODE_TOOLS_BROKER_CAPABILITY_FILE?.trim() ?? '';
  if (!envSock || !envCap) return undefined;
  const protectedRunDirs = (input.filesystem.protectedUnixSocketRoots ?? [])
    .filter((root) => basename(root) === 'run')
    .map((root) => dirname(root));
  const allowedRunRoots = await collectAllowedBrokerRunRoots(
    [...protectedRunDirs, process.env.MINIMAX_DATA_DIR],
    input.baseEnv.HOME,
  );
  return validateAuthBrokerEndpointCandidate(
    { socketPath: envSock, capabilityFile: envCap },
    allowedRunRoots,
  );
}

async function buildTrailingAuthBrokerAllowRules(input: SandboxWrapInput): Promise<string[]> {
  const fromEnv = await readBaseEnvBrokerEndpoint(input);
  const endpoints: SandboxAllowedAuthBrokerEndpoint[] = [
    ...(input.filesystem.allowedAuthBrokerEndpoints ?? []),
    ...(fromEnv ? [fromEnv] : []),
  ];
  if (endpoints.length === 0) return [];
  const [sockLiterals, capLiterals] = await Promise.all([
    expandCanonicalTargetVariants(endpoints.map((ep) => ep.socketPath)),
    expandCanonicalTargetVariants(endpoints.map((ep) => ep.capabilityFile)),
  ]);
  if (sockLiterals.length === 0 || capLiterals.length === 0) return [];
  return [
    '(allow system-socket (socket-domain AF_UNIX))',
    '(allow network-outbound',
    ...sockLiterals.map((p) => `  (remote unix-socket (path-literal ${JSON.stringify(p)}))`),
    ')',
    '(allow file-read*',
    ...capLiterals.map((p) => `  (literal ${JSON.stringify(p)})`),
    ')',
  ];
}

async function injectTrailingSeatbeltProtections(
  wrappedCommand: string,
  options: {
    readonly input: SandboxWrapInput;
    readonly localAccess: 'open' | 'restricted';
    readonly allowGitConfig: boolean;
  },
): Promise<string> {
  const span = extractSandboxExecProfileSpan(wrappedCommand);
  if (!span) return wrappedCommand;
  const [socketRules, writeRules, brokerRules] = await Promise.all([
    buildTrailingUnixSocketRules(options.input, options.localAccess),
    buildTrailingWriteAndUnlinkRules(options.input, options.allowGitConfig),
    buildTrailingAuthBrokerAllowRules(options.input),
  ]);
  const lines = [
    '',
    '; MCode mandatory post-profile protections (CHAIN-4 & W-01/W-03)',
    ...socketRules,
    ...writeRules,
    ...brokerRules,
  ];
  const nextProfile = `${span.profile}\n${lines.join('\n')}`;
  const singleQuotedProfile = `'${nextProfile.replaceAll("'", "'\\''")}'`;
  return `${wrappedCommand.slice(0, span.start)}${singleQuotedProfile}${wrappedCommand.slice(span.end)}`;
}

function restrictiveRuntimeConfig(): SandboxRuntimeConfig {
  return {
    network: {
      allowedDomains: [],
      deniedDomains: ['*'],
      strictAllowlist: true,
      allowAll: false,
      allowUnixSockets: [],
      allowAllUnixSockets: false,
      allowLocalBinding: false,
      allowMachLookup: [],
    },
    filesystem: {
      disabled: false,
      allowRead: [],
      allowWrite: [],
      unlinkAllowOnly: [],
      denyRead: [],
      denyWrite: [],
      allowGitConfig: false,
    },
    enableWeakerNetworkIsolation: false,
    allowAppleEvents: false,
    allowSecurityServer: false,
    allowPty: false,
  };
}

function subscribeToViolations(
  store: SrtViolationStorePort,
  hooks: SandboxBackendHooks,
): () => void {
  let seen = store.getTotalCount();
  return store.subscribe((violations) => {
    const total = store.getTotalCount();
    const added = Math.max(0, total - seen);
    if (added === 0) {
      seen = total;
      return;
    }
    for (const violation of violations.slice(-Math.min(added, violations.length))) {
      hooks.reportViolation({
        ...classifyViolationLine(violation.line),
        ...(violation.command ? { commandId: violation.command } : {}),
        timestampMs: violation.timestamp.getTime(),
      });
    }
    seen = total;
  });
}

/** Proxy-produced heads, emitted by SRT as `deny <head> <target> (<reason>)`. */
const PROXY_OPERATIONS = ['http-request', 'network-outbound'] as const;
const SEATBELT_HEAD = /^[^\s()]+\(\d+\) deny\(\d+\) ([a-z][a-z0-9-]*)/;
const SEATBELT_LOCAL_PREFIX = /^(?:mach|ipc|authorization|appleevent)-/;
const SEATBELT_LOCAL_OPERATIONS = new Set(['system-socket', 'pseudo-tty']);

/**
 * Seatbelt monitor and network-proxy denials land in one untagged SRT store, so
 * the producer can only be recovered from the line itself. Classification is
 * therefore anchored on the two stable heads SRT emits and never reads the path
 * or URL tail: that tail is command-controlled, and scanning it would let a file
 * name decide the reported source, operation and target. The returned category
 * and operation tokens are the closed vocabulary `SandboxObservability` maps
 * onto its coarse enums.
 *
 * Limits, deliberately accepted here rather than abstracted away: this couples
 * the adapter to SRT's line prefixes (a producer tag on the event would replace
 * it), a seatbelt operation outside the three known families falls back to the
 * stable unknown/backend bucket instead of claiming one, and seatbelt file
 * targets stay coarse because the concrete path is never inspected.
 */
function classifyViolationLine(line: string): { category: string; operation?: string } {
  const proxyOperation = PROXY_OPERATIONS.find((operation) =>
    line.startsWith(`deny ${operation} `),
  );
  if (proxyOperation) return { category: 'proxy-network', operation: proxyOperation };
  const seatbeltOperation = SEATBELT_HEAD.exec(line)?.[1];
  const category = seatbeltOperation ? seatbeltCategory(seatbeltOperation) : undefined;
  if (!seatbeltOperation || !category) return { category: 'unknown' };
  return { category, operation: seatbeltOperation };
}

function seatbeltCategory(operation: string): string | undefined {
  if (operation.startsWith('file-')) return 'seatbelt-file';
  if (operation.startsWith('network-')) return 'seatbelt-network';
  if (SEATBELT_LOCAL_PREFIX.test(operation) || SEATBELT_LOCAL_OPERATIONS.has(operation)) {
    return 'seatbelt-local';
  }
  return undefined;
}

/** @internal Test-only probe for the fork's command-text retention invariant. */
export function __getSrtCommandTextMapSizeForTest(): number {
  return __getCommandTextMapSize();
}

/** @internal Intentionally permits omitting commandText for the reverse regression case. */
export async function __probeSrtCommandTextRegistrationForTest(input: {
  readonly commandId: string;
  readonly commandText?: string;
}): Promise<void> {
  try {
    await SandboxManager.wrapWithSandbox(
      'printf mcode-sandbox-command-text-probe',
      undefined,
      {
        filesystem: {
          disabled: true,
          denyRead: [],
          allowRead: [],
          allowWrite: [],
          unlinkAllowOnly: [],
          denyWrite: [],
          allowGitConfig: false,
        },
      },
      undefined,
      {
        commandId: input.commandId,
        ...(input.commandText ? { commandText: input.commandText } : {}),
        baseEnv: {},
        sandboxTempDir: '/tmp',
      },
    );
  } catch {
    // Registration happens before platform wrapping; unsupported CI hosts may reject later.
  }
}

import { settleInBackground as settleDetached } from '../../infra/async/settle.js';
import { pluginIdKey, type PluginId, type PluginSelector } from '@mavis/shared';

import { logger } from '../../infra/logging/logger.js';

import type { OfficialPluginMutationState } from './plugin/runtime/official-reconciler.js';
import type { AgentHostTurnCapabilityView } from '../turn-system/index.js';
import { PluginSystemError } from './errors.js';
import type { CachedPluginPackage, PluginRepositoryScope } from './plugin/runtime/repository.js';
import type { PluginSnapshot } from './plugin/runtime/snapshot-builder.js';

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export async function runAfter<T>(prior: Promise<void>, operation: () => Promise<T>): Promise<T> {
  await prior;
  return operation();
}

/**
 * Apps are discovered and called through mcode-tools. Turn admission never resolves a Connector
 * catalog, so a slow or failed discovery cannot delay the turn or change its tool prefix.
 */
export function capturePluginSystemTurnCapabilities(
  snapshot: AgentHostTurnCapabilityView,
): AgentHostTurnCapabilityView {
  const toolNames = new Set<string>();
  const bindingNames = new Set<string>();
  return freeze({
    ...snapshot,
    runtimeTools: freeze(
      snapshot.runtimeTools.filter((tool) => keepFirstName(tool.def.name, toolNames)),
    ),
    runtimeToolBindings: freeze(
      snapshot.runtimeToolBindings.filter((binding) =>
        keepFirstName(binding.tool.def.name, bindingNames),
      ),
    ),
  });
}

function keepFirstName(name: string, names: Set<string>): boolean {
  const key = name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
  if (names.has(key)) return false;
  names.add(key);
  return true;
}

export function assertPluginSystemPublicationAttached(attached: boolean): void {
  if (!attached) {
    throw new PluginSystemError('NOT_ATTACHED', 'PluginSystem publication port is not attached');
  }
}

export async function ignoreFailure(promise: Promise<unknown> | undefined): Promise<void> {
  try {
    await promise;
  } catch {
    // Queue and shutdown cleanup deliberately continue after an operation fails.
  }
}

export async function runAllFinally(
  operations: readonly (() => Promise<unknown> | undefined)[],
): Promise<void> {
  let hasError = false;
  let firstError: unknown;
  for (const operation of operations) {
    try {
      await operation();
    } catch (error) {
      if (!hasError) firstError = error;
      hasError = true;
    }
  }
  if (hasError) throw firstError;
}

/** Waits for best-effort background work without allowing it to block admission forever. */
export async function waitUntilSettledOrDeadline(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([promise, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function waitForScopedOperation(
  operation: { readonly scopeKey: string; readonly operation: Promise<void> } | undefined,
  currentScopeKey: string,
  timeoutMs = 20_000,
): Promise<void> {
  if (!operation || operation.scopeKey !== currentScopeKey) return Promise.resolve();
  return waitUntilSettledOrDeadline(ignoreFailure(operation.operation), timeoutMs);
}

export function settleInBackground(promise: Promise<unknown> | undefined): void {
  if (promise) settleDetached(promise);
}

/** Lets accepted official Mini App roots outlive cache pruning when the reconciler retains them. */
export function officialPackageRetentionOption(
  reconciler: { retainPackageRoot?(packageRoot: string): () => Promise<void> } | undefined,
): { readonly retainOfficialPackage?: (packageRoot: string) => () => Promise<void> } {
  const retain = reconciler?.retainPackageRoot?.bind(reconciler);
  return retain ? { retainOfficialPackage: retain } : {};
}

export function findEnabledCachedPackage(
  installations: ReadonlyMap<
    string,
    {
      readonly installed: boolean;
      readonly enabled: boolean;
      readonly cachedPackages: readonly CachedPluginPackage[];
    }
  >,
  contentDigest: string,
): CachedPluginPackage | undefined {
  for (const installation of installations.values()) {
    if (!installation.installed || !installation.enabled) continue;
    const cached = installation.cachedPackages.find((item) => item.contentDigest === contentDigest);
    if (cached) return cached;
  }
  return undefined;
}

export function resolvePluginRepositoryScope(input: {
  authContextGetter(): { realUserID?: string } | undefined;
  deploymentGetter(): string;
}) {
  const principalId = input.authContextGetter()?.realUserID?.trim();
  const target = input.deploymentGetter().trim();
  return principalId && target ? { principalId, deployment: target } : undefined;
}

export function scopeKey(scope: { principalId: string; deployment: string } | undefined): string {
  return scope ? `${scope.principalId}\0${scope.deployment}` : 'custom-only';
}

export function toSelector(selector: PluginSelector | string): PluginSelector {
  return typeof selector === 'string' ? { name: selector } : selector;
}

export function normalizedPluginName(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/**
 * Resolves an installed local Plugin. A selector with a marketplace addresses
 * exactly one PluginId. A bare name matches the name part of every installed
 * PluginId and is rejected when more than one Plugin shares it.
 */
export function findLocalPlugin(
  snapshot: PluginSnapshot,
  selector: PluginSelector,
): PluginSnapshot['localPlugins'][number] | undefined {
  if (selector.marketplace !== undefined) {
    return findInstalledLocalPlugin(snapshot, {
      name: selector.name,
      marketplace: selector.marketplace,
    });
  }
  const key = normalizedPluginName(selector.name);
  const matches = snapshot.localPlugins.filter(
    (plugin) => normalizedPluginName(plugin.id.name) === key,
  );
  if (matches.length > 1) {
    throw new PluginSystemError(
      'PLUGIN_ID_AMBIGUOUS',
      'Plugin name matches several installed Plugins; specify its marketplace',
    );
  }
  return matches[0];
}

export function findInstalledLocalPlugin(
  snapshot: PluginSnapshot,
  id: PluginId,
): PluginSnapshot['localPlugins'][number] | undefined {
  const key = pluginIdKey(id);
  return snapshot.localPlugins.find((plugin) => pluginIdKey(plugin.id) === key);
}

function freeze<T extends object>(value: T): Readonly<T> {
  return Object.freeze(value);
}

/** Explicit disable/uninstall revokes persisted selections before publishing the new snapshot. */
export async function revokeOfficialPluginSelection(
  onRevoked:
    | ((input: {
        readonly pluginName: string;
        readonly reason?: 'disabled' | 'uninstalled';
        readonly scope: PluginRepositoryScope;
      }) => Promise<void>)
    | undefined,
  mutation: OfficialPluginMutationState,
  scope: PluginRepositoryScope,
): Promise<void> {
  if (!mutation.installExists || !mutation.enabled) {
    await onRevoked?.({
      pluginName: mutation.pluginName,
      scope,
      reason: mutation.installExists ? 'disabled' : 'uninstalled',
    });
  }
}

/** Fence explicit mutations against both the active publication and current identity. */
export function assertOfficialMutationScope(
  expected: PluginRepositoryScope,
  desiredKey: string,
  current: PluginRepositoryScope | undefined,
): void {
  if (scopeKey(expected) !== desiredKey || scopeKey(expected) !== scopeKey(current)) {
    throw new PluginSystemError('SCOPE_CHANGED', 'official Plugin identity changed');
  }
}

/**
 * 封控状态源：同步读当前封控标记，订阅变化。
 *
 * `userKey` 标的是这次变化属于哪个登录身份（登出后为 `undefined`）。门控靠它区分
 * 「同一个身份解封」和「换了个身份 / 登出后重登」，只有前者才补对账。
 *
 * `subscribe` 的契约：实现方如果此前已经发布过状态，必须在订阅时同步把最近一次的
 * `{ userKey, hold }` 补发给这个新监听器（只发给它，不广播给已有监听器）；还没发布过
 * 就什么都不补发。门控依赖这一点处理「封控发生在门控挂上之前」——PluginSystem 在
 * `initializeOnce` 里先 `await localDirectoryWatcher.start()` 才 `attach()`，而启动时那次
 * 状态查询是异步的，结果完全可能先于订阅回来。没有这次补发，门控不会知道当前身份被封控，
 * 解封时也就不会补对账，官方插件要等下次启动或手动刷新才更新。
 * 真的实现见 `AccountHoldService.subscribe`。
 */
export interface PluginAccountHoldSource {
  currentHold(): unknown;
  subscribe(
    listener: (change: { readonly userKey: string | undefined; readonly hold: unknown }) => void,
  ): () => void;
}

/** 封控期插件侧的接线：官方同步整段跳过，解封后补一次。 */
export interface PluginAccountHoldGate {
  readonly active: boolean;
  attach(): void;
  detach(): void;
  /**
   * The already-resolved promise an official sync returns while the gate is active, after
   * recording that the sync did not happen. The interface still answers `accepted`, so this
   * log line is the only trace that a refresh was skipped. Carries the trigger, never content.
   */
  skipSync(trigger: string): Promise<void>;
}

/**
 * Official reconciliation is skipped whole while the account is on hold, and caught up once
 * the hold is released.
 *
 * What is actually blocked locally is narrower than "every official route": only the six
 * POST classes in `isAccountHoldBlockedPluginRequest` (plugin actions, download
 * authorization, the Connector tool call). The full-state GET that reconciliation reads is
 * let through both here and by the server. Skipping the whole segment is the v5/v6
 * trade-off: a package missing from the local cache needs download authorization, which is
 * refused, and a reconciler that cannot get one retries forever (30s, then every 5min,
 * unbounded). The cost is that an official Plugin the server revokes during a hold only
 * disappears locally after the release catch-up — Installed Plugins keep loading from the
 * local repository and cache until then.
 */
export function createPluginAccountHoldGate(
  options: {
    readonly accountHold?: PluginAccountHoldSource;
    readonly officialReconciler?: unknown;
  },
  hooks: {
    readonly isDisposed: () => boolean;
    readonly readScope: () => unknown;
    readonly synchronizeAfterRelease: () => Promise<void>;
  },
): PluginAccountHoldGate {
  let unsubscribe: (() => void) | undefined;
  /**
   * Which login the most recent held notification belonged to, or `undefined` while no hold
   * is being tracked. A catch-up is owed only to that same login.
   */
  let heldUserKey: string | undefined;
  const held = (): boolean => options.accountHold?.currentHold() !== undefined;
  return {
    get active(): boolean {
      return held();
    },
    attach(): void {
      unsubscribe ??= options.accountHold?.subscribe((change) => {
        if (change.hold) {
          heldUserKey = change.userKey;
          return;
        }
        // Only "this same login went from held to not held" owes a catch-up. Every other
        // no-hold notification — a first answer for a login that was never held, a switch to
        // another login, a logout — clears the tracking and runs none, so a re-login does
        // not pay for a second forced official reconciliation on top of the normal one.
        const released = heldUserKey !== undefined && heldUserKey === change.userKey;
        heldUserKey = undefined;
        if (!released) return;
        // One reconciliation per release. A hold that never lifts runs none; a hold
        // that lifts while this Runtime is disposed runs none either. On logout readScope()
        // is empty and the gate does nothing — that is a dependency this gate relies on
        // deliberately, not an incidental early return: without it a release that lands
        // while signed out would reconcile the previous login's scope.
        if (hooks.isDisposed() || held()) return;
        if (!options.officialReconciler || !hooks.readScope()) return;
        // 'recovery' is the existing "reconcile again after the obstacle cleared"
        // trigger: it bypasses the in-flight de-duplication and, if the catch-up
        // itself fails, re-arms the bounded recovery schedule.
        settleInBackground(ignoreFailure(hooks.synchronizeAfterRelease()));
      });
    },
    detach(): void {
      unsubscribe?.();
      unsubscribe = undefined;
    },
    skipSync(trigger: string): Promise<void> {
      logger.info({ trigger }, 'official plugin sync skipped: account on hold');
      return Promise.resolve();
    },
  };
}

/** Every effective installed extension, whatever its package source. */
/** Every effective installed extension, whatever its package source. */
function installedExtensionsOf(snapshot: PluginSnapshot): PluginSnapshot['extensions'] {
  return snapshot.extensions;
}

/** Extension modules of the published snapshot's effective Plugins, whatever their source. */
export function createInstalledExtensionSource(
  currentSnapshot: () => PluginSnapshot,
  snapshotListeners: Set<(snapshot: PluginSnapshot) => void>,
): {
  current(): PluginSnapshot['extensions'];
  subscribe(listener: (extensions: PluginSnapshot['extensions']) => void): () => void;
} {
  return {
    current: () => installedExtensionsOf(currentSnapshot()),
    subscribe: (listener: (extensions: PluginSnapshot['extensions']) => void) => {
      const notify = (snapshot: PluginSnapshot) => listener(installedExtensionsOf(snapshot));
      snapshotListeners.add(notify);
      return () => {
        snapshotListeners.delete(notify);
      };
    },
  };
}

import { createHash, randomUUID } from 'node:crypto';
import { watchFile, unwatchFile } from 'node:fs';
import { lstat, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import {
  MCODE_OAUTH_AUDIENCE,
  MCODE_OAUTH_CLIENT_ID,
  MCODE_OAUTH_SCOPES,
  type AccessTokenLease,
  type UnauthorizedContext,
} from './contracts.js';
import { CrossProcessAuthLock } from './cross-process-lock.js';
import {
  requiresLocalCredentialReset,
  type CredentialStore,
  type StoredCredential,
} from './credential-store/types.js';
import { FileStore } from './credential-store/file-store.js';
import {
  AuthCredentialSaveError,
  persistAuth,
  reportAuthDiagnostic,
  type AuthDiagnosticObserver,
  type AuthPersistenceContext,
} from './diagnostics.js';
import { prepareAuthDirectory } from './fs/owned-directory.js';
import { toPosixPermissionError } from './fs/permission-error.js';
import {
  AuthRefreshTrace,
  runWithAuthRefreshTrace,
  type AuthRefreshDecisionReason,
  type AuthRefreshDiagnosticEvent,
  type AuthRefreshDiagnosticObserver,
} from './refresh-diagnostics.js';
import type { AuthNamespace } from './namespace.js';
import { currentRefreshOwner, isRefreshOwnerAlive } from './refresh-owner.js';
import {
  OAuthProtocolError,
  type DeviceAuthorization,
  type OAuthClient,
  type OAuthTokenGrant,
} from './oauth-client.js';
import {
  AUTH_STATE_SCHEMA_VERSION,
  AuthStateStore,
  type AuthState,
  type AuthStatus,
} from './state-store.js';

const DEFAULT_AUTHORIZATION_LEASE_MS = 10 * 60 * 1_000;
const DEFAULT_STATE_POLL_INTERVAL_MS = 250;
// Refreshes are serialized by auth.lock; the cap only bounds diagnostic memory.
const MAX_ACTIVE_REFRESH_TRACES = 8;
/** Minimum free space required on the auth volume before starting a refresh. */
export const DEFAULT_MIN_REFRESH_FREE_DISK_BYTES = 1024 * 1024;
export const DEFAULT_CONCURRENT_ROTATION_MIN_DELAY_MS = 3_500;
export const DEFAULT_CONCURRENT_ROTATION_JITTER_MS = 1_000;
export const DEFAULT_REFRESH_BACKOFF_BASE_MS = 2_000;
export const DEFAULT_REFRESH_BACKOFF_MAX_MS = 30_000;
/** Matches CrossProcessAuthLock's ~24.8s lock-wait ceiling without aborting the active rotation. */
export const DEFAULT_IN_FLIGHT_WAIT_TIMEOUT_MS = 24_800;
const MAX_REVOKED_RT_DIGESTS = 64;

type CheckAccessLogin = (credential: StoredCredential) => void;

interface AccessRefreshRequest {
  kind: 'access';
  options: AccessTokenOptions;
  checkLogin: CheckAccessLogin;
  waitDeadlineMs: number;
}

type RefreshRequest =
  | AccessRefreshRequest
  | { kind: 'unauthorized'; context: UnauthorizedContext; waitDeadlineMs: number }
  | { kind: 'login'; signal: AbortSignal; waitDeadlineMs: number };

type RefreshResult =
  | { kind: 'lease'; lease: AccessTokenLease; rotatedFrom?: number }
  | { kind: 'logout' };

interface RefreshInvalidation {
  state: AuthState;
  refreshResponseSucceeded: false | null;
}

/** Storage/recovery failure, never evidence that Account rejected the login. */
export class AuthRefreshCommitPendingError extends Error {
  readonly code = 'AUTH_REFRESH_COMMIT_PENDING';

  constructor() {
    super(
      'OAuth refresh recovery is pending. Retry, or explicitly sign in again if recovery is unavailable.',
    );
    this.name = 'AuthRefreshCommitPendingError';
  }
}

export class AuthRequiredError extends Error {
  readonly code = 'AUTH_REQUIRED';

  constructor(options?: ErrorOptions) {
    super('MCode authentication is required.', options);
    this.name = 'AuthRequiredError';
  }
}

export class AuthLoginCancelledError extends Error {
  readonly code = 'AUTH_LOGIN_CANCELLED';

  constructor() {
    super('MCode OAuth device authorization was cancelled.');
    this.name = 'AuthLoginCancelledError';
  }
}

/** Rejects only the stale request; the current shared account remains signed in. */
export class AuthSessionChangedError extends Error {
  readonly code = 'AUTH_SESSION_CHANGED';

  constructor() {
    super('The login changed while this request was in progress.');
    this.name = 'AuthSessionChangedError';
  }
}

export function assertSameLoginEpoch(
  expected: string | undefined,
  current: string | undefined,
): void {
  if (!expected || expected !== current) throw new AuthSessionChangedError();
}

// The caller may already hold a request body. Keep only its login identity across
// unlocked waits, including when another request owns the refresh transaction.
function createAccessLoginCheck(): CheckAccessLogin {
  let initial: UnauthorizedContext | undefined;
  return ({ loginEpoch, generation }) => {
    if (!initial) {
      initial = { loginEpoch, generation };
    } else if (initial.loginEpoch) {
      assertSameLoginEpoch(initial.loginEpoch, loginEpoch);
    } else if (loginEpoch || generation !== initial.generation) {
      // A legacy credential cannot prove continuity across an observed rotation.
      throw new AuthSessionChangedError();
    }
  };
}

export class AuthScopeUpgradeRequiredError extends Error {
  readonly code = 'AUTH_SCOPE_UPGRADE_REQUIRED';

  constructor(readonly missingScopes: string[]) {
    super('The current MCode authorization does not include the required scope.');
    this.name = 'AuthScopeUpgradeRequiredError';
  }
}

export class AuthResourceContractMismatchError extends Error {
  readonly code = 'AUTH_RESOURCE_CONTRACT_MISMATCH';

  constructor() {
    super('The stored credential does not match the MCode resource contract.');
    this.name = 'AuthResourceContractMismatchError';
  }
}

export function requiresInteractiveLogin(error: unknown): boolean {
  return (
    error instanceof AuthRequiredError ||
    error instanceof AuthScopeUpgradeRequiredError ||
    error instanceof AuthResourceContractMismatchError
  );
}

export class AuthDomainConflictError extends Error {
  readonly code = 'AUTH_DOMAIN_CONFLICT';

  constructor(
    readonly active: Pick<AuthNamespace, 'buildEnv' | 'region'>,
    readonly requested: Pick<AuthNamespace, 'buildEnv' | 'region'>,
  ) {
    super(
      `MCode is signed in to ${active.buildEnv}/${active.region}; sign out before using ${requested.buildEnv}/${requested.region}.`,
    );
    this.name = 'AuthDomainConflictError';
  }
}

/** Retryable pre-flight rejection when the host reports offline status. */
export class AuthRefreshOfflineError extends Error {
  readonly code = 'AUTH_REFRESH_OFFLINE';

  constructor() {
    super('Skipped OAuth token refresh while offline.');
    this.name = 'AuthRefreshOfflineError';
  }
}

/** Retryable pre-flight rejection while non-invalid_grant failure backoff is active. */
export class AuthRefreshBackoffError extends Error {
  readonly code = 'AUTH_REFRESH_BACKOFF';

  constructor(readonly retryAfterMs: number) {
    super(`OAuth token refresh is cooling down; retry after ${retryAfterMs} ms.`);
    this.name = 'AuthRefreshBackoffError';
  }
}

/** Retryable pre-flight rejection when free disk space is too low to commit a rotated grant. */
export class AuthInsufficientDiskSpaceError extends Error {
  readonly code = 'AUTH_INSUFFICIENT_DISK_SPACE';

  constructor(
    readonly availableBytes: number,
    readonly requiredBytes: number,
  ) {
    super(
      `Insufficient disk space to safely refresh OAuth credentials (${availableBytes} bytes available, ${requiredBytes} bytes required).`,
    );
    this.name = 'AuthInsufficientDiskSpaceError';
  }
}

export interface AuthRefreshGuard {
  /** Return false when the host knows the device is offline. */
  isOnline?: () => boolean;
  /**
   * Remaining post-wake cooldown in ms (<= 0 when not cooling down).
   * Core waits outside auth.lock and re-checks disk state before refreshing.
   */
  getWakeCooldownRemainingMs?: () => number;
  /** Optional subscription notified on network recovery to clear failure backoff. */
  onNetworkRecovered?: (listener: () => void) => () => void;
}

export interface MCodeOAuthCoreOptions {
  namespace: AuthNamespace;
  credentialStore: CredentialStore;
  oauthClient: OAuthClient;
  initialize?: () => Promise<void>;
  now?: () => number;
  sleep?: (durationMs: number) => Promise<void>;
  authorizationLeaseMs?: number;
  statePollIntervalMs?: number;
  createLeaseId?: () => string;
  onDiagnostic?: AuthDiagnosticObserver;
  /** Read-only `auth.refresh_start` / `auth.refresh_summary` events; never affects a refresh. */
  onRefreshDiagnostic?: AuthRefreshDiagnosticObserver;
  /** Optional host-provided online/wake guards applied right before issuing a refresh. */
  refreshGuard?: AuthRefreshGuard;
  /** Minimum free disk bytes required before writing prepare_refresh; defaults to 1 MiB. */
  minRefreshFreeDiskBytes?: number;
  /** Optional override for available disk space probe (defaults to fs/promises statfs). */
  checkAvailableDiskSpace?: (directoryPath: string) => Promise<number | undefined>;
  /** Delay before re-reading shared credentials after concurrent rotation (defaults to 3.5-4.5s). */
  concurrentRotationDelayMs?: () => number;
  /** Base delay (ms) for exponential backoff after non-invalid_grant failures (defaults to 2000). */
  refreshBackoffBaseMs?: number;
  /** Maximum delay (ms) for exponential backoff after non-invalid_grant failures (defaults to 30000). */
  refreshBackoffMaxMs?: number;
  /** Maximum time (ms) a concurrent in-process waiter waits on an active refresh (defaults to 24800). */
  inFlightWaitTimeoutMs?: number;
}

export interface LoginOptions {
  onDeviceAuthorization?: (authorization: DeviceAuthorizationPrompt) => void;
}

export interface DeviceAuthorizationPrompt {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresInSec: number;
}

export interface LoginResult {
  status: 'authenticated';
  generation: number;
}

export interface LogoutResult {
  status: 'anonymous' | 'logout_pending';
  generation: number;
}

export interface AccessTokenOptions {
  requiredScopes: string[];
  minValidityMs: number;
}

export interface AuthStatusSnapshot {
  status: AuthStatus;
  /** Refreshing reserves a generation that may roll back; it is not a committed floor. */
  generation: number;
  scopes: string[];
  buildEnv?: AuthNamespace['buildEnv'];
  region?: AuthNamespace['region'];
  expiresAtMs?: number;
}

export class MCodeOAuthCore {
  private readonly stateStore: AuthStateStore;
  private readonly lock: CrossProcessAuthLock;
  private readonly now: () => number;
  private readonly backoffNow: () => number;
  private readonly sleep: (durationMs: number) => Promise<void>;
  private readonly authorizationLeaseMs: number;
  private readonly statePollIntervalMs: number;
  private readonly createLeaseId: () => string;
  private activeLogin:
    | {
        promise: Promise<LoginResult>;
        controller: AbortController;
        listeners: Set<(authorization: DeviceAuthorizationPrompt) => void>;
        latestPrompt?: {
          prompt: Omit<DeviceAuthorizationPrompt, 'expiresInSec'>;
          expiresAtMs: number;
        };
      }
    | undefined;
  private initializePromise: Promise<void> | undefined;
  private readonly refreshStore: FileStore;
  private pendingRefresh: { id: string; credential: StoredCredential } | undefined;
  private pendingRefreshRollback: { id: string; state: AuthState } | undefined;
  private pendingRefreshInvalidation: RefreshInvalidation | undefined;
  private inFlightRefresh?: Promise<RefreshResult>;
  private currentRefreshLockHold?: Promise<void>;
  // A 401 can arrive while a proactive refresh owns auth.lock. Its rollback and
  // low-validity waiters must already know that the old access token was rejected.
  private readonly pendingRejections = new Set<UnauthorizedContext>();
  private unsavedRejection?: UnauthorizedContext;
  /** Bounded in-memory SHA-256 digests of refresh tokens rejected with invalid_grant_400. */
  private readonly revokedRefreshTokenDigests = new Set<string>();
  private consecutiveRefreshFailures = 0;
  private refreshBackoffUntilMs = 0;
  private lastObservedOnline: boolean | undefined;
  private readonly minRefreshFreeDiskBytes: number;
  private readonly checkAvailableDiskSpace: (directoryPath: string) => Promise<number | undefined>;
  private readonly concurrentRotationDelayMs: () => number;
  private readonly refreshBackoffBaseMs: number;
  private readonly refreshBackoffMaxMs: number;
  private readonly inFlightWaitTimeoutMs: number;
  private readonly refreshTraces = new Map<string, AuthRefreshTrace>();
  /** Tee existing diagnostics into the matching refresh trace, then forward unchanged. */
  private readonly diagnosticObserver: AuthDiagnosticObserver = (event) => {
    try {
      this.refreshTraces.get(event.correlationId)?.observeDiagnostic(event);
    } catch {
      /* Diagnostics must never affect the refresh. */
    }
    try {
      this.options.onDiagnostic?.(event);
    } catch {
      /* Logging must not change credential commits. */
    }
  };

  constructor(private readonly options: MCodeOAuthCoreOptions) {
    this.stateStore = new AuthStateStore(options.namespace.statePath, options.namespace.authHome);
    this.lock = new CrossProcessAuthLock(options.namespace.lockPath, {
      root: options.namespace.authHome,
    });
    // Keep the existing auth.json privacy/exclusion contract for this journal.
    this.refreshStore = new FileStore({
      authHome: join(options.namespace.namespaceHome, 'refresh'),
      root: options.namespace.authHome,
    });
    this.now = options.now ?? Date.now;
    // An injected clock controls both timelines. In production only persisted expiry
    // uses wall time; changing the system clock must not stretch a short retry delay.
    this.backoffNow = options.now ?? (() => performance.now());
    this.sleep =
      options.sleep ?? ((durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs)));
    this.authorizationLeaseMs = options.authorizationLeaseMs ?? DEFAULT_AUTHORIZATION_LEASE_MS;
    this.statePollIntervalMs = options.statePollIntervalMs ?? DEFAULT_STATE_POLL_INTERVAL_MS;
    this.createLeaseId = options.createLeaseId ?? randomUUID;
    this.minRefreshFreeDiskBytes =
      options.minRefreshFreeDiskBytes ?? DEFAULT_MIN_REFRESH_FREE_DISK_BYTES;
    this.checkAvailableDiskSpace =
      options.checkAvailableDiskSpace ??
      ((directoryPath) => probeAvailableDiskBytes(directoryPath, this.options.namespace.authHome));
    this.concurrentRotationDelayMs =
      options.concurrentRotationDelayMs ??
      (() =>
        DEFAULT_CONCURRENT_ROTATION_MIN_DELAY_MS +
        Math.floor(Math.random() * DEFAULT_CONCURRENT_ROTATION_JITTER_MS));
    this.refreshBackoffBaseMs = options.refreshBackoffBaseMs ?? DEFAULT_REFRESH_BACKOFF_BASE_MS;
    this.refreshBackoffMaxMs = options.refreshBackoffMaxMs ?? DEFAULT_REFRESH_BACKOFF_MAX_MS;
    this.inFlightWaitTimeoutMs = options.inFlightWaitTimeoutMs ?? DEFAULT_IN_FLIGHT_WAIT_TIMEOUT_MS;
    options.refreshGuard?.onNetworkRecovered?.(() => {
      this.resetRefreshBackoff();
    });
  }

  private async readCredentialSnapshot(checkLogin?: CheckAccessLogin) {
    let state = await this.stateStore.read();
    let credential: StoredCredential | null = null;
    // Recheck state after reading auth.json: a peer can expire the same generation.
    // If a rotation committed between reads, retry once without waiting on the
    // writer's HTTP request. Only token consumers need to wait for a usable lease.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A token waiter must capture the predecessor's login even while a writer
      // holds the lock. Status observers can follow the latest login freely.
      const refreshing = state?.status === 'refreshing' && checkLogin !== undefined;
      if (state?.status !== 'authenticated' && state?.status !== 'expired' && !refreshing) break;
      credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
      if (credential) checkLogin?.(credential);
      if (refreshing) break;
      state = await this.stateStore.read();
      if (state?.generation === credential?.generation) break;
    }
    return { state, credential };
  }

  async getStatus(): Promise<AuthStatusSnapshot> {
    await this.initialize();
    let { state, credential } = await this.readCredentialSnapshot();
    if (
      state &&
      (state.status === 'authorizing' ||
        state.status === 'refreshing' ||
        this.matchesPendingInvalidation(state))
    ) {
      const recovered = await this.recoverInterruptedCredentialCommit(state);
      if (recovered && recovered.status !== 'authenticated') return toStatusSnapshot(recovered);
      // A different rotation may already hold the lock. Observe its latest state
      // without waiting for HTTP or recursively attempting another recovery.
      ({ state, credential } = await this.readCredentialSnapshot());
      if (state && this.matchesPendingInvalidation(state)) {
        return toStatusSnapshot(this.refreshInvalidatedState(state));
      }
    }
    if (!state) return { status: 'anonymous', generation: 0, scopes: [] };
    if (state.status === 'authenticated' || state.status === 'expired') {
      if (!credential || credential.generation !== state.generation) {
        return toStatusSnapshot({ ...state, status: 'error' });
      }
      try {
        assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
      } catch (error) {
        if (error instanceof AuthScopeUpgradeRequiredError) {
          return toStatusSnapshot({
            ...authenticatedState(
              credential,
              this.options.credentialStore.kind,
              this.options.namespace,
            ),
            status: 'scope_upgrade_required',
          });
        }
        if (error instanceof AuthResourceContractMismatchError) {
          return toStatusSnapshot({ ...state, status: 'error' });
        }
        throw error;
      }
      const current = authenticatedState(
        credential,
        this.options.credentialStore.kind,
        this.options.namespace,
      );
      if (
        state.status === 'expired' ||
        this.isRejected(credential) ||
        credential.expiresAtMs <= this.now()
      ) {
        return toStatusSnapshot({ ...current, status: 'expired' });
      }
      return toStatusSnapshot(current);
    }
    return toStatusSnapshot(state);
  }

  login(options: LoginOptions = {}): Promise<LoginResult> {
    const existing = this.activeLogin;
    if (existing && !existing.controller.signal.aborted) {
      if (options.onDeviceAuthorization) {
        existing.listeners.add(options.onDeviceAuthorization);
        if (existing.latestPrompt) {
          options.onDeviceAuthorization({
            ...existing.latestPrompt.prompt,
            expiresInSec: Math.max(
              1,
              Math.ceil((existing.latestPrompt.expiresAtMs - this.now()) / 1_000),
            ),
          });
        }
      }
      return existing.promise;
    }

    const previous = existing?.promise;
    const controller = new AbortController();
    const listeners = new Set<(authorization: DeviceAuthorizationPrompt) => void>();
    if (options.onDeviceAuthorization) {
      listeners.add(options.onDeviceAuthorization);
    }
    const entry: NonNullable<MCodeOAuthCore['activeLogin']> = {
      promise: Promise.resolve({ status: 'authenticated', generation: 0 }),
      controller,
      listeners,
    };
    const promise = (async () => {
      if (previous) {
        await previous.catch(() => undefined);
      }
      assertLoginNotCancelled(controller.signal);
      await this.initialize();
      return await this.runLogin(
        {
          onDeviceAuthorization: (prompt) => {
            const { expiresInSec, ...rest } = prompt;
            entry.latestPrompt = {
              prompt: rest,
              expiresAtMs: this.now() + expiresInSec * 1_000,
            };
            for (const listener of entry.listeners) {
              listener(prompt);
            }
          },
        },
        controller.signal,
      );
    })().finally(() => {
      if (this.activeLogin === entry) {
        this.activeLogin = undefined;
      }
    });
    entry.promise = promise;
    this.activeLogin = entry;
    return promise;
  }

  async cancelLogin(): Promise<void> {
    const active = this.activeLogin;
    if (!active) return;
    active.controller.abort();
    try {
      await active.promise;
    } catch (error) {
      if (!(error instanceof AuthLoginCancelledError)) throw error;
    }
  }

  async getAccessToken(options: AccessTokenOptions): Promise<AccessTokenLease> {
    await this.initialize();
    validateRequestedScopes(options.requiredScopes);
    const checkLogin = createAccessLoginCheck();
    const cached = await this.readValidLease(options, checkLogin);
    if (cached) return cached;
    const waitDeadlineMs = performance.now() + this.inFlightWaitTimeoutMs;
    const result = await this.runRefresh({ kind: 'access', options, checkLogin, waitDeadlineMs });
    if (result.kind === 'logout') throw new AuthRequiredError();
    return result.lease;
  }

  private async readValidLease(
    options: AccessTokenOptions,
    checkLogin?: CheckAccessLogin,
  ): Promise<AccessTokenLease | undefined> {
    const { state, credential } = await this.readCredentialSnapshot(checkLogin);
    // A writer may be between credential and state commits. Recheck under auth.lock.
    if (!state || !credential || state.generation !== credential.generation) return undefined;
    if (!this.satisfiesMinValidity({ state, credential }, options.minValidityMs)) return undefined;
    assertCredentialContract(credential, options.requiredScopes);
    return toAccessTokenLease(credential);
  }

  private isRejected(credential: StoredCredential): boolean {
    const matches = (context: UnauthorizedContext) =>
      context.generation === credential.generation &&
      (context.loginEpoch === undefined || context.loginEpoch === credential.loginEpoch);
    if (this.unsavedRejection && matches(this.unsavedRejection)) return true;
    for (const pending of this.pendingRejections) {
      if (matches(pending)) return true;
    }
    return this.isRefreshTokenRevoked(credential.refreshToken);
  }

  private satisfiesMinValidity(
    current: { state: AuthState; credential: StoredCredential },
    minValidityMs: number,
  ): boolean {
    if (current.state.status !== 'authenticated' || this.isRejected(current.credential))
      return false;
    const remainingMs = current.credential.expiresAtMs - this.now();
    return remainingMs > 0 && remainingMs >= minValidityMs;
  }

  async handleUnauthorized(context: UnauthorizedContext): Promise<'retry' | 'logout'> {
    const rejection = { ...context };
    this.pendingRejections.add(rejection);
    try {
      await this.initialize();
      const waitDeadlineMs = performance.now() + this.inFlightWaitTimeoutMs;
      await this.fenceRejectedCredentialIfUnlocked(rejection, waitDeadlineMs);
      const result = await this.runRefresh({
        kind: 'unauthorized',
        context: rejection,
        waitDeadlineMs,
      });
      return result.kind === 'logout' ? 'logout' : 'retry';
    } catch (error) {
      if (requiresInteractiveLogin(error)) return 'logout';
      throw error;
    } finally {
      this.pendingRejections.delete(rejection);
    }
  }

  /**
   * When an in-flight refresh is sleeping outside auth.lock (or releasing a
   * restored authenticated state), persist a matching 401 immediately so peer
   * processes cannot reuse a rejected access token during the wait window.
   */
  private async fenceRejectedCredentialIfUnlocked(
    rejection: UnauthorizedContext,
    waitDeadlineMs: number,
  ): Promise<void> {
    if (!this.inFlightRefresh) return;
    const lockHold = this.currentRefreshLockHold;
    if (lockHold) {
      const state = await this.stateStore.read().catch(() => null);
      if (state?.status === 'refreshing' && this.currentRefreshLockHold) {
        // The active lock holder has not rolled back yet and will execute
        // fencePendingRejectionsUnderLock() before releasing auth.lock.
        return;
      }
      if (this.currentRefreshLockHold) {
        await awaitInFlightWithLimits(
          this.currentRefreshLockHold,
          undefined,
          Math.max(0, waitDeadlineMs - performance.now()),
          createInFlightWaitTimeoutError(),
        );
      }
    }
    if (!this.inFlightRefresh || this.currentRefreshLockHold) return;
    await this.lock.withLock(
      async () => {
        const current = await this.readCredentialUnderLock([...MCODE_OAUTH_SCOPES]);
        const { credential } = current;
        if (rejection.loginEpoch !== undefined) {
          assertSameLoginEpoch(rejection.loginEpoch, credential.loginEpoch);
        } else if (credential.generation > rejection.generation) {
          throw new AuthSessionChangedError();
        }
        if (
          credential.generation === rejection.generation &&
          current.state.status === 'authenticated'
        ) {
          await this.persistExpiredRejection(current);
        }
      },
      { deadlineMs: waitDeadlineMs },
    );
  }

  /**
   * Caller holds auth.lock. Catches any 401 that arrived while restore_state was
   * writing authenticated, ensuring auth.lock never releases an authenticated
   * state on disk for a generation already rejected in pendingRejections.
   */
  private async fencePendingRejectionsUnderLock(): Promise<void> {
    if (this.pendingRejections.size === 0 && !this.unsavedRejection) return;
    const state = await this.stateStore.read();
    if (state?.status !== 'authenticated') return;
    const credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
    if (!credential || credential.generation !== state.generation) return;
    if (!this.isRejected(credential)) return;
    await this.persistExpiredRejection({ state, credential });
  }

  private async persistExpiredRejection(current: {
    state: AuthState;
    credential: StoredCredential;
  }): Promise<void> {
    this.unsavedRejection = {
      generation: current.credential.generation,
      loginEpoch: current.credential.loginEpoch,
    };
    current.state = { ...current.state, status: 'expired' };
    await this.persistRefresh(current.state, 'invalidate_state', 'auth-state.json', null, () =>
      this.stateStore.write(current.state),
    );
    this.unsavedRejection = undefined;
  }

  /**
   * Completes any recoverable local persistence commit/rollback (pendingRefresh,
   * pendingRefreshRollback, or a peer-committed credential awaiting commit_state)
   * under auth.lock using the caller's remaining wait deadline (leaving zero
   * lingering lock retry timers on timeout). If a rotated grant was committed
   * cleanly but its remaining validity is shorter than `options.minValidityMs`,
   * returns `needs_refresh` so the caller rotates that new grant instead of
   * receiving the stale save error.
   */
  private async recoverAfterSaveFailure(
    request: AccessRefreshRequest,
    saveError: AuthCredentialSaveError,
  ): Promise<{ kind: 'lease'; lease: AccessTokenLease } | { kind: 'needs_refresh' }> {
    return this.lock.withLock(
      async () => {
        const current = await this.readCredentialUnderLock(request.options.requiredScopes);
        request.checkLogin(current.credential);
        if (this.satisfiesMinValidity(current, request.options.minValidityMs)) {
          return { kind: 'lease', lease: toAccessTokenLease(current.credential) };
        }
        if (saveError.authDiagnostic.refreshResponseSucceeded === true) {
          return { kind: 'needs_refresh' };
        }
        throw saveError;
      },
      { deadlineMs: request.waitDeadlineMs },
    );
  }

  private async runRefresh(request: RefreshRequest): Promise<RefreshResult> {
    const signal = request.kind === 'login' ? request.signal : undefined;
    const remainingWaitMs = () => Math.max(0, request.waitDeadlineMs - performance.now());

    while (this.inFlightRefresh) {
      const activeRefresh = this.inFlightRefresh;
      const waitTimeoutError = createInFlightWaitTimeoutError();
      let shared: RefreshResult;
      try {
        shared = await awaitInFlightWithLimits(
          activeRefresh,
          signal,
          remainingWaitMs(),
          waitTimeoutError,
        );
      } catch (error) {
        if (error === waitTimeoutError) throw error;
        if (signal?.aborted && error instanceof AuthLoginCancelledError) throw error;
        // A stale caller's identity error or an earlier leader's exhausted
        // lock-wait deadline belongs only to that caller. A waiting 401 must also
        // record its own rejection before applying any backoff.
        if (
          error instanceof AuthSessionChangedError ||
          error instanceof AuthLoginCancelledError ||
          request.kind !== 'access' ||
          ((error as NodeJS.ErrnoException | undefined)?.code === 'ELOCKED' &&
            remainingWaitMs() > 0)
        )
          continue;
        if (
          error instanceof AuthCredentialSaveError &&
          error.authDiagnostic.phase !== 'prepare_refresh'
        ) {
          const recovered = await this.recoverAfterSaveFailure(request, error);
          if (recovered.kind === 'lease') return recovered;
          continue;
        }
        if (!requiresInteractiveLogin(error)) {
          const lease = await this.readValidLease(request.options, request.checkLogin);
          if (lease) return { kind: 'lease', lease };
        }
        throw error;
      }
      if (request.kind === 'access') {
        const lease = await this.readValidLease(request.options, request.checkLogin).catch(
          (error) => {
            if (error instanceof AuthSessionChangedError) throw error;
            return undefined;
          },
        );
        if (lease) return { kind: 'lease', lease };
      } else if (
        request.kind === 'unauthorized' &&
        request.context.loginEpoch !== undefined &&
        shared.kind === 'lease' &&
        shared.rotatedFrom === request.context.generation
      ) {
        // Only callers carrying loginEpoch can prove a rotated generation still
        // belongs to their login; generation-only callers re-evaluate under
        // auth.lock and reject newer generations with AuthSessionChangedError.
        const lease = await this.readValidLease({
          requiredScopes: [...MCODE_OAUTH_SCOPES],
          minValidityMs: 0,
        }).catch(() => undefined);
        if (
          lease &&
          lease.generation === shared.lease.generation &&
          lease.loginEpoch === shared.lease.loginEpoch
        ) {
          assertSameLoginEpoch(request.context.loginEpoch, lease.loginEpoch);
          return shared;
        }
      }
    }

    const operation = this.refreshWithWait(request).finally(() => {
      this.inFlightRefresh = undefined;
    });
    this.inFlightRefresh = operation;
    return operation;
  }

  private async refreshWithWait(request: RefreshRequest): Promise<RefreshResult> {
    const signal = request.kind === 'login' ? request.signal : undefined;
    let conflict: OAuthProtocolError | undefined;
    for (;;) {
      const attempt = { refreshRequestFailed: false };
      try {
        let releaseLockHold!: () => void;
        this.currentRefreshLockHold = new Promise<void>((resolve) => {
          releaseLockHold = resolve;
        });
        const step = await this.lock
          .withLock(
            async () => {
              let result: RefreshResult | { kind: 'cooldown'; remainingMs: number };
              try {
                result = await this.refreshUnderLock(request, attempt, conflict);
              } catch (error) {
                await this.fencePendingRejectionsUnderLock().catch(() => undefined);
                throw error;
              }
              // Skip disk re-read once a rotation committed a new generation; on
              // unrotated paths, never let an auxiliary read probe fail a succeeded
              // step or record a fake refresh failure backoff.
              if (
                result.kind === 'cooldown' ||
                (result.kind === 'lease' && result.rotatedFrom === undefined)
              ) {
                await this.fencePendingRejectionsUnderLock().catch(() => undefined);
              }
              return result;
            },
            {
              ...(!conflict ? { deadlineMs: request.waitDeadlineMs } : {}),
              ...(signal ? { signal, createAbortError: () => new AuthLoginCancelledError() } : {}),
            },
          )
          .finally(() => {
            this.currentRefreshLockHold = undefined;
            releaseLockHold();
          });
        if (step.kind !== 'cooldown') return step;
        await sleepWithSignal(this.sleep, step.remainingMs, signal);
      } catch (error) {
        if (attempt.refreshRequestFailed && isConcurrentRotationError(error)) {
          conflict = error;
          await sleepWithSignal(this.sleep, this.concurrentRotationDelayMs(), signal);
          continue;
        }
        if (attempt.refreshRequestFailed && shouldRecordRefreshBackoff(error)) {
          this.recordRefreshFailureBackoff();
        }
        throw error;
      }
    }
  }

  private async refreshUnderLock(
    request: RefreshRequest,
    attempt: { refreshRequestFailed: boolean },
    conflict?: OAuthProtocolError,
  ): Promise<RefreshResult | { kind: 'cooldown'; remainingMs: number }> {
    if (request.kind === 'login') assertLoginNotCancelled(request.signal);
    const scopes =
      request.kind === 'access' ? request.options.requiredScopes : [...MCODE_OAUTH_SCOPES];
    const current = await this.readCredentialUnderLock(scopes);
    const { credential } = current;
    if (request.kind === 'access') request.checkLogin(credential);
    if (request.kind === 'unauthorized') {
      const { generation, loginEpoch } = request.context;
      if (loginEpoch !== undefined) assertSameLoginEpoch(loginEpoch, credential.loginEpoch);
      else if (credential.generation > generation) throw new AuthSessionChangedError();
      if (credential.generation < generation) return { kind: 'logout' };
      if (credential.generation > generation) {
        return { kind: 'lease', lease: toAccessTokenLease(credential) };
      }
    } else if (
      this.satisfiesMinValidity(
        current,
        request.kind === 'access' ? request.options.minValidityMs : 1,
      )
    ) {
      return { kind: 'lease', lease: toAccessTokenLease(credential) };
    }

    // Persist rejection before any guard can defer or refuse refresh. Keep a local
    // marker if even this write fails, so reopening login cannot reuse the AT.
    if (current.state.status === 'authenticated' && this.isRejected(credential)) {
      await this.persistExpiredRejection(current);
    }
    // A 409 permits a locked re-read only. The other rotation may have consumed
    // the RT even if its replacement never reached this credential store.
    if (conflict) throw conflict;
    if (current.state.rotationConflictGeneration === credential.generation) {
      throw new OAuthProtocolError('concurrent_rotation', undefined, 409);
    }
    const remainingMs = this.readWakeCooldownRemainingMs();
    if (remainingMs > 0) return { kind: 'cooldown', remainingMs };

    try {
      const lease = await this.refreshCredential(current, {
        rejected: request.kind === 'unauthorized',
        bypassBackoff: request.kind === 'login',
        attempt,
      });
      return { kind: 'lease', lease, rotatedFrom: credential.generation };
    } catch (error) {
      if (
        error instanceof AuthInsufficientDiskSpaceError &&
        current.state.status === 'authenticated' &&
        this.isRejected(credential)
      ) {
        await this.persistExpiredRejection(current).catch(() => undefined);
      }
      throw error;
    }
  }

  async logout(options: { revoke: boolean }): Promise<LogoutResult> {
    try {
      return await this.logoutStoredCredential(options);
    } catch (error) {
      // An unreadable or corrupt auth.json must not block signing out.
      if (!requiresLocalCredentialReset(error)) throw error;
      return this.resetStoredCredentials({ revoke: options.revoke, requireJournalRemoved: false });
    }
  }

  /**
   * Local recovery for a credential file that cannot be read, repaired or parsed.
   * Removes the stored records without reading them and commits anonymous. The
   * server grant is not revoked because its refresh token is not readable. Rejects
   * when the refresh journal cannot be removed either: a broken one would fail the
   * next refresh and bring the user back here after signing in.
   */
  async resetLocalCredentials(): Promise<LogoutResult> {
    return this.resetStoredCredentials({ revoke: false, requireJournalRemoved: true });
  }

  /**
   * Runs the logout steps (pick the credential, bound the generation, commit
   * anonymous) but tolerates every read failure, so a broken store cannot block
   * signing out. A logout that falls back here still revokes a refresh token it
   * can read, best effort. The explicit reset leaves auth.json unread.
   */
  private async resetStoredCredentials(options: {
    revoke: boolean;
    requireJournalRemoved: boolean;
  }): Promise<LogoutResult> {
    const result = await this.lock.withLock(async () => {
      const state = await this.stateStore.read().catch(() => undefined);
      const credential = options.revoke
        ? await this.readLogoutCredential(state, { bestEffort: true })
        : undefined;
      if (credential) {
        await this.options.oauthClient.revokeToken(credential.refreshToken).catch(() => undefined);
      }
      // Each cleanup can be retried, including after a partially completed reset.
      await this.options.credentialStore.clear();
      if (options.requireJournalRemoved) await this.removeRefreshJournal();
      return this.commitAnonymous(this.publishedGeneration(state, credential) + 1);
    });
    // Run the store health check again on the next request.
    this.initializePromise = undefined;
    return result;
  }

  private async logoutStoredCredential(options: { revoke: boolean }): Promise<LogoutResult> {
    await this.initialize();
    return this.lock.withLock(async () => {
      const state = await this.stateStore.read();
      const credential = await this.readLogoutCredential(state, { bestEffort: false });
      const currentGeneration = this.publishedGeneration(state, credential);
      if (!credential && (!state || state.status === 'anonymous')) {
        return { status: 'anonymous', generation: currentGeneration };
      }

      const logoutGeneration = currentGeneration + 1;
      await this.stateStore.write({
        ...baseState(
          {
            status: 'logging_out',
            generation: logoutGeneration,
            storeKind: this.options.credentialStore.kind,
          },
          this.options.namespace,
        ),
        ...(state?.refresh ? { refresh: state.refresh } : {}),
      });

      if (options.revoke && credential) {
        try {
          await this.options.oauthClient.revokeToken(credential.refreshToken);
        } catch {
          await this.stateStore.write({
            ...baseState(
              {
                status: 'logout_pending',
                generation: logoutGeneration,
                storeKind: this.options.credentialStore.kind,
              },
              this.options.namespace,
            ),
            ...(state?.refresh ? { refresh: state.refresh } : {}),
          });
          return { status: 'logout_pending', generation: logoutGeneration };
        }
      }

      await this.options.credentialStore.delete(this.options.namespace.credentialKey);
      return this.commitAnonymous(logoutGeneration);
    });
  }

  /**
   * Caller holds auth.lock. Logout revokes the newest refresh token, so a pending
   * refresh grant supersedes the committed record. With bestEffort a failed read
   * is not thrown; when nothing was found and a read failed the result is
   * undefined, so the generation is never bounded by a record nobody could see.
   */
  private readLogoutCredential(
    state: AuthState | null,
    options: { bestEffort: false },
  ): Promise<StoredCredential | null>;
  private readLogoutCredential(
    state: AuthState | null | undefined,
    options: { bestEffort: true },
  ): Promise<StoredCredential | null | undefined>;
  private async readLogoutCredential(
    state: AuthState | null | undefined,
    options: { bestEffort: boolean },
  ): Promise<StoredCredential | null | undefined> {
    let unreadable = false;
    const read = (load: Promise<StoredCredential | null>) =>
      options.bestEffort
        ? load.catch(() => {
            unreadable = true;
            return null;
          })
        : load;
    const committed = await read(
      this.options.credentialStore.get(this.options.namespace.credentialKey),
    );
    const pending = state ? await read(this.readPendingRefresh(state)) : null;
    return pending ?? committed ?? (unreadable ? undefined : null);
  }

  /**
   * Highest generation the stored session may have handed out. Leaving the
   * session commits a larger one because callers holding an older lease compare
   * generations (handleUnauthorized, the mcode-tools lease broker). undefined
   * marks a record that was not read or could not be read. auth-state.json
   * bounds the value; without a state file a read auth.json does. Otherwise the
   * clock is the floor so the next login still outranks every earlier generation.
   */
  private publishedGeneration(
    state: AuthState | null | undefined,
    credential: StoredCredential | null | undefined,
  ): number {
    const bounded = state !== undefined && (state !== null || credential !== undefined);
    return Math.max(bounded ? 0 : this.now(), state?.generation ?? 0, credential?.generation ?? 0);
  }

  /** Caller holds auth.lock and has already removed the stored credential. */
  private async commitAnonymous(generation: number): Promise<LogoutResult> {
    await this.stateStore.write(
      baseState(
        { status: 'anonymous', generation, storeKind: this.options.credentialStore.kind },
        this.options.namespace,
      ),
    );
    this.resetRefreshBackoff();
    await this.clearPendingRefresh();
    return { status: 'anonymous', generation };
  }

  watch(listener: (status: AuthStatusSnapshot) => void): () => void {
    let sequence = 0;
    let deliveredSequence = 0;
    let stopped = false;
    const onChange = () => {
      const observation = ++sequence;
      void this.getStatus()
        .then((status) => {
          if (stopped || observation < deliveredSequence) return;
          deliveredSequence = observation;
          listener(status);
        })
        .catch(() => undefined);
    };
    watchFile(this.options.namespace.statePath, { interval: this.statePollIntervalMs }, onChange);
    return () => {
      stopped = true;
      unwatchFile(this.options.namespace.statePath, onChange);
    };
  }

  private initialize(): Promise<void> {
    this.initializePromise ??= (async () => {
      await this.options.initialize?.();
      await this.options.credentialStore.healthCheck();
    })().catch((error) => {
      this.initializePromise = undefined;
      throw error;
    });
    return this.initializePromise;
  }

  private async runLogin(options: LoginOptions, signal: AbortSignal): Promise<LoginResult> {
    while (true) {
      assertLoginNotCancelled(signal);
      const lockWaitDeadlineMs = performance.now() + this.inFlightWaitTimeoutMs;
      while (this.currentRefreshLockHold) {
        const lockHold = this.currentRefreshLockHold;
        const waitTimeoutError = createInFlightWaitTimeoutError();
        await awaitInFlightWithLimits(
          lockHold,
          signal,
          Math.max(0, lockWaitDeadlineMs - performance.now()),
          waitTimeoutError,
        );
      }
      const leaseId = this.createLeaseId();
      const decision = await this.lock.withLock(
        async () => {
          let state = await this.stateStore.read();
          assertLoginStateDomain(state, this.options.namespace);
          if (state?.status === 'refreshing' && state.refresh) {
            try {
              state = await this.resumeRefreshCommit(state);
            } catch (error) {
              // Explicit login can replace a lost grant or failed invalidation.
              // New-login writes still have to succeed; never replay the old RT.
              if (
                !(error instanceof AuthRefreshCommitPendingError) &&
                !(error instanceof AuthRequiredError)
              )
                throw error;
            }
          }
          const credential = await this.options.credentialStore.get(
            this.options.namespace.credentialKey,
          );
          if (
            state?.status === 'authorizing' &&
            credential &&
            credential.generation > state.generation
          ) {
            try {
              assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
              state = authenticatedState(
                credential,
                this.options.credentialStore.kind,
                this.options.namespace,
              );
              await this.stateStore.write(state);
            } catch (error) {
              if (
                !(error instanceof AuthScopeUpgradeRequiredError) &&
                !(error instanceof AuthResourceContractMismatchError)
              ) {
                throw error;
              }
            }
          }
          if (
            state &&
            credential &&
            state.generation === credential.generation &&
            (state.status === 'authenticated' ||
              state.status === 'expired' ||
              state.status === 'refreshing')
          ) {
            try {
              assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
              if (this.satisfiesMinValidity({ state, credential }, 1)) {
                return { kind: 'authenticated' as const, generation: credential.generation };
              }
              // A later explicit login can replace a stranded generation via Device Flow.
              // While the local rotation is still settling, let it observe the peer's grant.
              if (
                state.rotationConflictGeneration !== credential.generation ||
                this.inFlightRefresh
              ) {
                return { kind: 'refresh' as const };
              }
            } catch (error) {
              if (
                !(error instanceof AuthScopeUpgradeRequiredError) &&
                !(error instanceof AuthResourceContractMismatchError)
              ) {
                throw error;
              }
            }
          }
          const now = this.now();
          if (hasLiveAuthorizationLease(state, now)) {
            return {
              kind: 'wait' as const,
              leaseExpiresAtMs: state.authorization.leaseExpiresAtMs,
            };
          }
          const generation = Math.max(state?.generation ?? 0, credential?.generation ?? 0);
          await this.stateStore.write({
            ...baseState(
              {
                status: 'authorizing',
                generation,
                storeKind: this.options.credentialStore.kind,
              },
              this.options.namespace,
            ),
            authorization: {
              leaseId,
              leaseExpiresAtMs: now + this.authorizationLeaseMs,
              owner: currentRefreshOwner(),
            },
          });
          await this.clearPendingRefresh();
          return { kind: 'owner' as const };
        },
        {
          deadlineMs: lockWaitDeadlineMs,
          signal,
          createAbortError: () => new AuthLoginCancelledError(),
        },
      );

      if (decision.kind === 'authenticated') {
        return { status: 'authenticated', generation: decision.generation };
      }
      if (decision.kind === 'refresh') {
        try {
          await this.runRefresh({
            kind: 'login',
            signal,
            waitDeadlineMs: lockWaitDeadlineMs,
          });
        } catch (error) {
          // The credential changed or vanished concurrently; re-evaluate.
          if (requiresInteractiveLogin(error)) continue;
          throw error;
        }
        // Recheck the credential under the lock, including any intervening 401.
        continue;
      }
      if (decision.kind === 'wait') {
        const result = await this.waitForAuthorization(
          decision.leaseExpiresAtMs,
          options.onDeviceAuthorization,
          signal,
        );
        if (result) return result;
        continue;
      }

      try {
        const authorization = await this.options.oauthClient.startDeviceAuthorization({ signal });
        await this.publishAuthorizationProgress(leaseId, authorization);
        options.onDeviceAuthorization?.(toAuthorizationPrompt(authorization));
        const grant = await this.options.oauthClient.pollDeviceToken(authorization, { signal });
        return await this.commitLogin(leaseId, grant, signal);
      } catch (error) {
        const cancelled = signal.aborted;
        await this.releaseAuthorizationLease(leaseId, cancelled ? 'anonymous' : 'error');
        if (cancelled) throw new AuthLoginCancelledError();
        throw error;
      }
    }
  }

  private async commitLogin(
    leaseId: string,
    grant: OAuthTokenGrant,
    signal: AbortSignal,
  ): Promise<LoginResult> {
    return this.lock.withLock(async () => {
      assertLoginNotCancelled(signal);
      const state = await this.stateStore.read();
      if (state?.status !== 'authorizing' || state.authorization?.leaseId !== leaseId) {
        throw new AuthRequiredError();
      }
      const credential = await this.options.credentialStore.get(
        this.options.namespace.credentialKey,
      );
      assertLoginNotCancelled(signal);
      const generation = Math.max(state.generation, credential?.generation ?? 0) + 1;
      const stored = credentialFromGrant(grant, generation, this.now(), randomUUID());
      await this.options.credentialStore.put(this.options.namespace.credentialKey, stored);
      try {
        assertLoginNotCancelled(signal);
        await this.stateStore.write(
          authenticatedState(stored, this.options.credentialStore.kind, this.options.namespace),
        );
        assertLoginNotCancelled(signal);
      } catch (error) {
        if (error instanceof AuthLoginCancelledError) {
          // Roll back under the same lock; another client's login cannot be erased.
          await this.stateStore.write(state);
          if (credential) {
            await this.options.credentialStore.put(
              this.options.namespace.credentialKey,
              credential,
            );
          } else {
            await this.options.credentialStore.delete(this.options.namespace.credentialKey);
          }
        }
        throw error;
      }
      this.resetRefreshBackoff();
      return { status: 'authenticated', generation };
    });
  }

  private async waitForAuthorization(
    leaseExpiresAtMs: number,
    onDeviceAuthorization?: (authorization: DeviceAuthorizationPrompt) => void,
    signal?: AbortSignal,
  ): Promise<LoginResult | undefined> {
    let progressPublished = false;
    let deadlineMs = leaseExpiresAtMs;
    while (this.now() < deadlineMs) {
      assertLoginNotCancelled(signal);
      const state = await this.stateStore.read();
      if (state?.status === 'authenticated') {
        const credential = await this.options.credentialStore.get(
          this.options.namespace.credentialKey,
        );
        if (credential && credential.generation === state.generation) {
          assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
          return { status: 'authenticated', generation: state.generation };
        }
      }
      const now = this.now();
      if (!hasLiveAuthorizationLease(state, now)) return undefined;
      deadlineMs = Math.min(deadlineMs, state.authorization.leaseExpiresAtMs);
      if (
        !progressPublished &&
        state.authorization.userCode &&
        state.authorization.verificationUri
      ) {
        onDeviceAuthorization?.({
          userCode: state.authorization.userCode,
          verificationUri: state.authorization.verificationUri,
          ...(state.authorization.verificationUriComplete
            ? { verificationUriComplete: state.authorization.verificationUriComplete }
            : {}),
          expiresInSec: Math.max(
            1,
            Math.ceil((state.authorization.leaseExpiresAtMs - now) / 1_000),
          ),
        });
        progressPublished = true;
      }
      await sleepWithSignal(this.sleep, this.statePollIntervalMs, signal);
    }
    return undefined;
  }

  private async publishAuthorizationProgress(
    leaseId: string,
    authorization: DeviceAuthorization,
  ): Promise<void> {
    await this.lock.withLock(async () => {
      const state = await this.stateStore.read();
      if (state?.status !== 'authorizing' || state.authorization?.leaseId !== leaseId) {
        throw new AuthRequiredError();
      }
      const deviceExpiresAtMs = this.now() + authorization.expiresInSec * 1_000;
      await this.stateStore.write({
        ...state,
        authorization: {
          ...state.authorization,
          leaseExpiresAtMs: Math.min(state.authorization.leaseExpiresAtMs, deviceExpiresAtMs),
          userCode: authorization.userCode,
          verificationUri: authorization.verificationUri,
          ...(authorization.verificationUriComplete
            ? { verificationUriComplete: authorization.verificationUriComplete }
            : {}),
        },
      });
    });
  }

  private async releaseAuthorizationLease(
    leaseId: string,
    status: Extract<AuthStatus, 'anonymous' | 'error'>,
  ): Promise<void> {
    await this.lock.withLock(async () => {
      const state = await this.stateStore.read();
      if (state?.status !== 'authorizing' || state.authorization?.leaseId !== leaseId) return;
      await this.stateStore.write(
        baseState(
          {
            status,
            generation: state.generation,
            storeKind: this.options.credentialStore.kind,
          },
          this.options.namespace,
        ),
      );
    });
  }

  private async recoverInterruptedCredentialCommit(
    observedState: AuthState,
  ): Promise<AuthState | undefined> {
    if (this.matchesPendingInvalidation(observedState)) {
      return this.lock.tryWithLock(async () => {
        const state = await this.stateStore.read();
        const pending = this.pendingRefreshInvalidation;
        if (!state || !pending || !this.matchesPendingInvalidation(state))
          return state ?? observedState;
        return this.observeRefreshInvalidation(pending);
      });
    }
    if (observedState.status === 'refreshing' && observedState.refresh) {
      const credential = await this.options.credentialStore.get(
        this.options.namespace.credentialKey,
      );
      // Status remains a non-blocking observation while the HTTP request is in
      // flight. Token consumers still wait/recover under the shared lock.
      if (
        credential?.generation !== observedState.generation &&
        !(await this.readPendingRefresh(observedState)) &&
        this.pendingRefreshRollback?.id !== observedState.refresh.id &&
        isRefreshOwnerAlive(observedState.refresh.owner)
      ) {
        return observedState;
      }
      return this.lock.tryWithLock(async () => {
        const state = await this.stateStore.read();
        if (state?.status !== 'refreshing' || !state.refresh) return state ?? observedState;
        try {
          return await this.resumeRefreshCommit(state);
        } catch (error) {
          if (error instanceof AuthRequiredError && this.matchesPendingInvalidation(state)) {
            return this.refreshInvalidatedState(state);
          }
          throw error;
        }
      });
    }
    const observedCredential = await this.options.credentialStore.get(
      this.options.namespace.credentialKey,
    );
    if (!observedCredential || observedCredential.generation <= observedState.generation) {
      if (
        observedState.status === 'authorizing' &&
        !hasLiveAuthorizationLease(observedState, this.now())
      ) {
        return this.lock.tryWithLock(async () => {
          const state = await this.stateStore.read();
          if (!state || state.status !== 'authorizing') return state ?? observedState;
          const credential = await this.options.credentialStore.get(
            this.options.namespace.credentialKey,
          );
          if (credential && credential.generation > state.generation) {
            assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
            const recovered = authenticatedState(
              credential,
              this.options.credentialStore.kind,
              this.options.namespace,
            );
            await this.stateStore.write(recovered);
            return recovered;
          }
          if (hasLiveAuthorizationLease(state, this.now())) return state;
          const anonymous = baseState(
            {
              status: 'anonymous',
              generation: state.generation,
              storeKind: this.options.credentialStore.kind,
            },
            this.options.namespace,
          );
          await this.stateStore.write(anonymous);
          return anonymous;
        });
      }
      return observedState;
    }
    assertCredentialContract(observedCredential, [...MCODE_OAUTH_SCOPES]);
    return this.lock.tryWithLock(async () => {
      const state = await this.stateStore.read();
      const credential = await this.options.credentialStore.get(
        this.options.namespace.credentialKey,
      );
      if (
        !state ||
        !credential ||
        (state.status !== 'authorizing' && state.status !== 'refreshing') ||
        credential.generation <= state.generation
      ) {
        return state ?? observedState;
      }
      assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
      const recovered = authenticatedState(
        credential,
        this.options.credentialStore.kind,
        this.options.namespace,
      );
      await this.stateStore.write(recovered);
      return recovered;
    });
  }

  private async readCredentialUnderLock(requiredScopes: string[]): Promise<{
    state: AuthState;
    credential: StoredCredential;
  }> {
    let state = await this.stateStore.read();
    const pending = this.pendingRefreshInvalidation;
    if (state && pending && this.matchesPendingInvalidation(state)) {
      await this.finishRefreshInvalidation(pending);
      throw new AuthRequiredError();
    }
    if (
      !state ||
      (state.status !== 'authenticated' &&
        state.status !== 'expired' &&
        state.status !== 'refreshing')
    ) {
      throw new AuthRequiredError();
    }
    let credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
    if (state.status === 'refreshing' && state.refresh) {
      state = await this.resumeRefreshCommit(state);
      if (state.status === 'anonymous') throw new AuthRequiredError();
      credential = await this.options.credentialStore.get(this.options.namespace.credentialKey);
    }
    if (!credential || state.generation !== credential.generation) throw new AuthRequiredError();
    assertCredentialContract(credential, requiredScopes);
    return { state, credential };
  }

  private async refreshCredential(
    current: { state: AuthState; credential: StoredCredential },
    options: {
      rejected?: boolean;
      bypassBackoff?: boolean;
      attempt?: { refreshRequestFailed: boolean };
    } = {},
  ): Promise<AccessTokenLease> {
    const revoked = this.isRefreshTokenRevoked(current.credential.refreshToken);
    if (!revoked) {
      this.assertOnlineForRefresh();
      if (!options.bypassBackoff) this.assertNotInRefreshBackoff();
      await this.assertSufficientDiskSpaceForRefresh();
    }

    const transactionId = randomUUID();
    // Observation only: the transaction below runs identically with or without a trace.
    const trace = this.startRefreshTrace(transactionId, current, options);
    try {
      const lease = await this.refreshCredentialTransaction(
        transactionId,
        current,
        revoked,
        trace,
        options.attempt,
      );
      this.resetRefreshBackoff();
      this.finishRefreshTrace(trace, 'success');
      return lease;
    } catch (error) {
      this.finishRefreshTrace(trace, 'failure', error);
      throw error;
    }
  }

  private async refreshCredentialTransaction(
    transactionId: string,
    current: { state: AuthState; credential: StoredCredential },
    revoked: boolean,
    trace: AuthRefreshTrace | undefined,
    attempt?: { refreshRequestFailed: boolean },
  ): Promise<AccessTokenLease> {
    const refreshing: AuthState = {
      ...current.state,
      status: 'refreshing',
      generation: Math.max(current.state.generation, current.credential.generation) + 1,
      refresh: { id: transactionId, owner: currentRefreshOwner() },
    };
    // Reserve the next generation before Account can consume the old RT. Even
    // an older Core cannot reuse a credential behind this durable fence.
    await this.persistRefresh(refreshing, 'prepare_refresh', 'auth-state.json', null, () =>
      this.stateStore.write(refreshing),
    );
    if (revoked) {
      trace?.recordDecision('invalid_grant_circuit_open');
      this.resetRefreshBackoff();
      this.pendingRefreshInvalidation = { state: refreshing, refreshResponseSucceeded: false };
      await this.finishRefreshInvalidation(this.pendingRefreshInvalidation);
      throw new AuthRequiredError();
    }
    let grant: OAuthTokenGrant;
    try {
      grant = await runWithAuthRefreshTrace(trace, () =>
        this.options.oauthClient.refreshToken(current.credential.refreshToken),
      );
      reportAuthDiagnostic(
        {
          phase: 'refresh_response',
          file: 'oauth',
          correlationId: transactionId,
          generation: refreshing.generation,
          refreshResponseSucceeded: true,
        },
        this.diagnosticObserver,
        'success',
      );
    } catch (error) {
      reportAuthDiagnostic(
        {
          phase: 'refresh_response',
          file: 'oauth',
          correlationId: transactionId,
          generation: refreshing.generation,
          refreshResponseSucceeded: false,
        },
        this.diagnosticObserver,
        'failure',
        error,
      );
      if (isInvalidRefreshGrant(error)) {
        this.recordRevokedRefreshToken(current.credential.refreshToken);
        this.resetRefreshBackoff();
        trace?.recordDecision('invalid_grant_400');
        // Account already rejected this login. Storage failure must not turn it
        // back into an apparently recoverable refresh or lose the cleanup task.
        this.pendingRefreshInvalidation = { state: refreshing, refreshResponseSucceeded: false };
        await this.finishRefreshInvalidation(this.pendingRefreshInvalidation);
        throw new AuthRequiredError({ cause: error });
      } else {
        if (attempt) attempt.refreshRequestFailed = true;
        const preserveSession = this.satisfiesMinValidity(current, 1);
        const concurrentRotation = isConcurrentRotationError(error);
        trace?.recordDecision(
          concurrentRotation ? 'concurrent_rotation_409' : 'refresh_exception_non_invalid_grant',
          preserveSession ? 'authenticated' : 'expired',
        );
        // Keep the unsaved rollback in the original owner. A failed state write
        // must not strand this known failed request behind the refresh fence.
        // This is never set for a successful grant or invalid_grant.
        this.pendingRefreshRollback = {
          id: transactionId,
          state: {
            ...current.state,
            status: preserveSession ? 'authenticated' : 'expired',
            ...(concurrentRotation
              ? { rotationConflictGeneration: current.credential.generation }
              : {}),
          },
        };
        await this.resumeRefreshCommit(refreshing);
      }
      throw error;
    }
    const stored = credentialFromGrant(
      grant,
      refreshing.generation,
      this.now(),
      current.credential.loginEpoch,
    );
    this.pendingRefresh = { id: transactionId, credential: stored };
    await this.resumeRefreshCommit(refreshing);
    return toAccessTokenLease(stored);
  }

  private readWakeCooldownRemainingMs(): number {
    try {
      const value = this.options.refreshGuard?.getWakeCooldownRemainingMs?.();
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.ceil(value)
        : 0;
    } catch {
      return 0;
    }
  }

  private assertOnlineForRefresh(): void {
    const readOnline = this.options.refreshGuard?.isOnline;
    if (!readOnline) return;
    let online = true;
    try {
      const value = readOnline();
      if (typeof value === 'boolean') online = value;
    } catch {
      return;
    }
    if (!online) {
      this.lastObservedOnline = false;
      throw new AuthRefreshOfflineError();
    }
    if (this.lastObservedOnline === false) {
      this.resetRefreshBackoff();
    }
    this.lastObservedOnline = true;
  }

  private assertNotInRefreshBackoff(): void {
    const remainingMs = this.refreshBackoffUntilMs - this.backoffNow();
    if (remainingMs > 0) {
      throw new AuthRefreshBackoffError(Math.ceil(remainingMs));
    }
  }

  private recordRefreshFailureBackoff(): void {
    if (this.refreshBackoffBaseMs <= 0 || this.refreshBackoffMaxMs <= 0) return;
    this.consecutiveRefreshFailures += 1;
    const delayMs = Math.min(
      this.refreshBackoffMaxMs,
      this.refreshBackoffBaseMs * 2 ** Math.min(10, this.consecutiveRefreshFailures - 1),
    );
    this.refreshBackoffUntilMs = this.backoffNow() + delayMs;
  }

  private resetRefreshBackoff(): void {
    this.consecutiveRefreshFailures = 0;
    this.refreshBackoffUntilMs = 0;
  }

  private async assertSufficientDiskSpaceForRefresh(): Promise<void> {
    if (this.minRefreshFreeDiskBytes <= 0) return;
    const availableBytes = await this.checkAvailableDiskSpace(
      this.options.namespace.namespaceHome,
    ).catch(() => undefined);
    if (
      typeof availableBytes === 'number' &&
      Number.isFinite(availableBytes) &&
      availableBytes < this.minRefreshFreeDiskBytes
    ) {
      throw new AuthInsufficientDiskSpaceError(availableBytes, this.minRefreshFreeDiskBytes);
    }
  }

  private recordRevokedRefreshToken(refreshToken: string): void {
    const digest = digestRefreshToken(refreshToken);
    if (this.revokedRefreshTokenDigests.has(digest)) return;
    if (this.revokedRefreshTokenDigests.size >= MAX_REVOKED_RT_DIGESTS) {
      const oldest = this.revokedRefreshTokenDigests.values().next().value;
      if (oldest !== undefined) this.revokedRefreshTokenDigests.delete(oldest);
    }
    this.revokedRefreshTokenDigests.add(digest);
  }

  private isRefreshTokenRevoked(refreshToken: string): boolean {
    return (
      this.revokedRefreshTokenDigests.size > 0 &&
      this.revokedRefreshTokenDigests.has(digestRefreshToken(refreshToken))
    );
  }

  private async readPendingRefresh(state: AuthState): Promise<StoredCredential | null> {
    if (!state.refresh) return null;
    return this.pendingRefresh?.id === state.refresh.id
      ? this.pendingRefresh.credential
      : this.refreshStore.get({
          ...this.options.namespace.credentialKey,
          account: state.refresh.id,
        });
  }

  /** Caller holds auth.lock. Only the fenced transaction may publish its grant. */
  private async resumeRefreshCommit(state: AuthState): Promise<AuthState> {
    const transactionId = state.refresh?.id;
    if (!transactionId) throw new AuthRefreshCommitPendingError();
    await this.assertRefreshCurrent(state);
    const invalidation = this.pendingRefreshInvalidation;
    if (invalidation?.state.refresh?.id === transactionId) {
      return this.finishRefreshInvalidation(invalidation);
    }
    const rollback = this.pendingRefreshRollback;
    if (rollback?.id === transactionId) {
      await this.persistRefresh(state, 'restore_state', 'auth-state.json', false, () =>
        this.stateStore.write(rollback.state),
      );
      this.pendingRefreshRollback = undefined;
      return rollback.state;
    }
    const committed = await this.options.credentialStore.get(this.options.namespace.credentialKey);
    const credential =
      committed?.generation === state.generation ? committed : await this.readPendingRefresh(state);
    if (!credential || credential.generation !== state.generation) {
      if (!isRefreshOwnerAlive(state.refresh?.owner)) {
        // The owner cannot have a surviving memory-only grant. Keep the fence
        // until anonymous is durable; never retry the uncertain predecessor RT.
        this.pendingRefreshInvalidation = { state, refreshResponseSucceeded: null };
        return this.finishRefreshInvalidation(this.pendingRefreshInvalidation);
      }
      throw new AuthRefreshCommitPendingError();
    }
    assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
    if (committed?.generation !== state.generation) {
      // Journal first: another process/restart can finish the canonical replace.
      // Keep the in-memory grant as well if even the journal cannot be written.
      this.pendingRefresh = { id: transactionId, credential };
      const recoveryKey = { ...this.options.namespace.credentialKey, account: transactionId };
      const staged = await this.refreshStore.get(recoveryKey);
      if (
        staged?.generation !== credential.generation ||
        staged.accessToken !== credential.accessToken ||
        staged.refreshToken !== credential.refreshToken ||
        staged.loginEpoch !== credential.loginEpoch
      ) {
        await this.persistRefresh(state, 'stage_credentials', 'refresh/auth.json', true, () =>
          this.refreshStore.put(recoveryKey, credential),
        );
      }
      await this.assertRefreshCurrent(state);
      await this.persistRefresh(state, 'commit_credentials', 'auth.json', true, () =>
        this.options.credentialStore.put(this.options.namespace.credentialKey, credential),
      );
    }
    const authenticated = authenticatedState(
      credential,
      this.options.credentialStore.kind,
      this.options.namespace,
    );
    await this.assertRefreshCurrent(state);
    await this.persistRefresh(state, 'commit_state', 'auth-state.json', true, () =>
      this.stateStore.write(authenticated),
    );
    await this.clearPendingRefresh();
    return authenticated;
  }

  private refreshInvalidatedState(state: AuthState): AuthState {
    return baseState(
      {
        status: 'anonymous',
        generation: state.generation,
        storeKind: this.options.credentialStore.kind,
      },
      this.options.namespace,
    );
  }

  private matchesPendingInvalidation(state: AuthState): boolean {
    const pending = this.pendingRefreshInvalidation?.state;
    return (
      pending !== undefined &&
      state.generation === pending.generation &&
      (state.status === 'anonymous' ||
        (state.status === 'refreshing' && state.refresh?.id === pending.refresh?.id))
    );
  }

  /** Caller holds auth.lock; a later login must never be cleared by old cleanup. */
  private async finishRefreshInvalidation(invalidation: RefreshInvalidation): Promise<AuthState> {
    const { state: expected, refreshResponseSucceeded } = invalidation;
    const anonymous = this.refreshInvalidatedState(expected);
    try {
      const current = await this.stateStore.read();
      if (!current || !this.matchesPendingInvalidation(current))
        throw new AuthSessionChangedError();
      if (current.status !== 'anonymous') {
        await this.persistRefresh(
          expected,
          'invalidate_state',
          'auth-state.json',
          refreshResponseSucceeded,
          () => this.stateStore.write(anonymous),
        );
      }
      const latest = await this.stateStore.read();
      if (latest?.status !== 'anonymous' || latest.generation !== expected.generation) {
        throw new AuthSessionChangedError();
      }
      await this.persistRefresh(
        expected,
        'delete_credentials',
        'auth.json',
        refreshResponseSucceeded,
        () => this.options.credentialStore.delete(this.options.namespace.credentialKey),
      );
    } catch (cause) {
      if (cause instanceof AuthSessionChangedError) throw cause;
      throw new AuthRequiredError({ cause });
    }
    await this.clearPendingRefresh();
    return anonymous;
  }

  private async observeRefreshInvalidation(expected: RefreshInvalidation): Promise<AuthState> {
    try {
      return await this.finishRefreshInvalidation(expected);
    } catch (error) {
      if (error instanceof AuthRequiredError) return this.refreshInvalidatedState(expected.state);
      throw error;
    }
  }

  private persistRefresh<T>(
    state: AuthState,
    phase: AuthPersistenceContext['phase'],
    file: AuthPersistenceContext['file'],
    refreshResponseSucceeded: boolean | null,
    operation: () => Promise<T>,
  ): Promise<T> {
    return persistAuth(
      {
        phase,
        file,
        correlationId: state.refresh?.id ?? randomUUID(),
        generation: state.generation,
        refreshResponseSucceeded,
      },
      this.diagnosticObserver,
      operation,
    );
  }

  private startRefreshTrace(
    correlationId: string,
    current: { state: AuthState; credential: StoredCredential },
    options: { rejected?: boolean },
  ): AuthRefreshTrace | undefined {
    try {
      const trace = new AuthRefreshTrace({
        correlationId,
        trigger: options.rejected ? 'unauthorized_response' : 'min_validity',
        stateBefore: current.state.status,
        generationBefore: current.state.generation,
        credentialGenerationBefore: current.credential.generation,
        generationAttempted: Math.max(current.state.generation, current.credential.generation) + 1,
        // Wall clock on purpose: diagnostics must not consume the injected clock.
        credentialRemainingMs: current.credential.expiresAtMs - Date.now(),
      });
      if (this.refreshTraces.size >= MAX_ACTIVE_REFRESH_TRACES) {
        const oldest = this.refreshTraces.keys().next().value;
        if (oldest !== undefined) this.refreshTraces.delete(oldest);
      }
      this.refreshTraces.set(correlationId, trace);
      this.emitRefreshDiagnostic(trace.startEvent());
      return trace;
    } catch {
      return undefined;
    }
  }

  private finishRefreshTrace(
    trace: AuthRefreshTrace | undefined,
    outcome: 'success' | 'failure',
    error?: unknown,
  ): void {
    if (!trace) return;
    try {
      this.refreshTraces.delete(trace.correlationId);
      const summary = trace.finish(outcome, {
        thrownError: error,
        fallbackDecision: refreshFailureFallbackDecision(error),
        pendingCommitPresent: Boolean(
          this.pendingRefresh || this.pendingRefreshRollback || this.pendingRefreshInvalidation,
        ),
      });
      if (summary) this.emitRefreshDiagnostic(summary);
    } catch {
      /* Diagnostics must never affect the refresh. */
    }
  }

  private emitRefreshDiagnostic(event: AuthRefreshDiagnosticEvent): void {
    try {
      this.options.onRefreshDiagnostic?.(event);
    } catch {
      /* Logging must not change the refresh outcome. */
    }
  }

  private async assertRefreshCurrent(expected: AuthState): Promise<void> {
    const state = await this.stateStore.read();
    if (
      state?.status !== 'refreshing' ||
      state.generation !== expected.generation ||
      state.refresh?.id !== expected.refresh?.id
    ) {
      throw new AuthSessionChangedError();
    }
  }

  private async clearPendingRefresh(): Promise<void> {
    this.pendingRefresh = undefined;
    this.pendingRefreshRollback = undefined;
    this.pendingRefreshInvalidation = undefined;
    // State is authoritative; an undeletable stale journal is never adopted by
    // a later login/refresh because each transaction has a distinct random id. One
    // that cannot be read still fails the next refresh; resetLocalCredentials()
    // removes it or reports that it cannot.
    await this.removeRefreshJournal().catch(() => undefined);
  }

  /**
   * Never deletes through a directory link: a linked or foreign namespace fails
   * closed, and for a linked refresh directory only the link is removed.
   */
  private async removeRefreshJournal(): Promise<void> {
    const { namespaceHome, authHome } = this.options.namespace;
    if (!(await prepareAuthDirectory(namespaceHome, { root: authHome }))) return;
    const refreshHome = join(namespaceHome, 'refresh');
    const entry = await lstat(refreshHome).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw toPosixPermissionError(error);
    });
    if (!entry) return;
    if (entry.isSymbolicLink()) {
      await unlink(refreshHome).catch((error: unknown) => {
        throw toPosixPermissionError(error);
      });
      return;
    }
    await this.refreshStore.clear();
  }
}

function assertLoginNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AuthLoginCancelledError();
}

function hasLiveAuthorizationLease(
  state: AuthState | null | undefined,
  now: number,
): state is AuthState & {
  status: 'authorizing';
  authorization: NonNullable<AuthState['authorization']>;
} {
  return (
    state?.status === 'authorizing' &&
    state.authorization !== undefined &&
    state.authorization.leaseExpiresAtMs > now &&
    isRefreshOwnerAlive(state.authorization.owner)
  );
}

function isInvalidRefreshGrant(error: unknown): boolean {
  return (
    error instanceof OAuthProtocolError &&
    error.code === 'invalid_grant' &&
    error.httpStatus === 400
  );
}

function isConcurrentRotationError(error: unknown): error is OAuthProtocolError {
  if (!(error instanceof OAuthProtocolError) || error.httpStatus !== 409) return false;
  // A lost or incomplete 409 body cannot rule out rotation. HttpOAuthClient
  // uses these fallback codes when it cannot read a specific OAuth error.
  return (
    error.code === 'concurrent_rotation' ||
    error.code === 'invalid_json_response' ||
    error.code === 'oauth_request_failed'
  );
}

function shouldRecordRefreshBackoff(error: unknown): boolean {
  if (
    error instanceof AuthRequiredError ||
    error instanceof AuthLoginCancelledError ||
    error instanceof AuthRefreshOfflineError ||
    error instanceof AuthRefreshBackoffError ||
    error instanceof AuthInsufficientDiskSpaceError ||
    error instanceof AuthSessionChangedError ||
    error instanceof AuthRefreshCommitPendingError ||
    error instanceof AuthScopeUpgradeRequiredError ||
    error instanceof AuthResourceContractMismatchError
  ) {
    return false;
  }
  if (error instanceof AuthCredentialSaveError) {
    return false;
  }
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ELOCKED') {
    return false;
  }
  return true;
}

function digestRefreshToken(refreshToken: string): string {
  return createHash('sha256').update(refreshToken, 'utf8').digest('hex');
}

async function probeAvailableDiskBytes(
  directoryPath: string,
  fallbackPath: string,
): Promise<number | undefined> {
  for (const candidate of [directoryPath, fallbackPath]) {
    try {
      const stats = await statfs(candidate);
      const available = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(available) && available >= 0) return available;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') continue;
      return undefined;
    }
  }
  return undefined;
}

/** Diagnostic label for failures that did not pass the refresh-response decision. */
function refreshFailureFallbackDecision(error: unknown): AuthRefreshDecisionReason | undefined {
  if (error instanceof AuthCredentialSaveError) return 'credential_write_failed';
  if (error instanceof AuthSessionChangedError) return 'session_changed';
  if (error instanceof AuthRefreshCommitPendingError) return 'commit_pending';
  return undefined;
}

function createInFlightWaitTimeoutError(): Error & { code: 'ELOCKED' } {
  return Object.assign(new Error('Timed out waiting for an in-flight OAuth token refresh.'), {
    code: 'ELOCKED' as const,
  });
}

async function awaitInFlightWithLimits<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  timeoutError: Error,
): Promise<T> {
  if (signal) assertLoginNotCancelled(signal);
  if (timeoutMs <= 0) throw timeoutError;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError), timeoutMs);
  });
  try {
    return await awaitWithLoginSignal(() => Promise.race([promise, timedOut]), signal);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function awaitWithLoginSignal<T>(
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return operation();
  assertLoginNotCancelled(signal);
  let rejectCancellation!: (error: AuthLoginCancelledError) => void;
  const onAbort = () => rejectCancellation(new AuthLoginCancelledError());
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([operation(), cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function sleepWithSignal(
  sleep: (durationMs: number) => Promise<void>,
  durationMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  await awaitWithLoginSignal(() => sleep(durationMs), signal);
}

function toAuthorizationPrompt(authorization: DeviceAuthorization): DeviceAuthorizationPrompt {
  return {
    userCode: authorization.userCode,
    verificationUri: authorization.verificationUri,
    ...(authorization.verificationUriComplete
      ? { verificationUriComplete: authorization.verificationUriComplete }
      : {}),
    expiresInSec: authorization.expiresInSec,
  };
}

function baseState(
  input: {
    status: AuthStatus;
    generation: number;
    storeKind: CredentialStore['kind'];
  },
  namespace: AuthNamespace,
): AuthState {
  return {
    schemaVersion: AUTH_STATE_SCHEMA_VERSION,
    status: input.status,
    storeKind: input.storeKind,
    clientId: MCODE_OAUTH_CLIENT_ID,
    scopes: [...MCODE_OAUTH_SCOPES],
    audience: MCODE_OAUTH_AUDIENCE,
    buildEnv: namespace.buildEnv,
    region: namespace.region,
    generation: input.generation,
  };
}

function authenticatedState(
  credential: StoredCredential,
  storeKind: CredentialStore['kind'],
  namespace: AuthNamespace,
): AuthState {
  return {
    ...baseState(
      { status: 'authenticated', generation: credential.generation, storeKind },
      namespace,
    ),
    scopes: credential.scopes,
    expiresAtMs: credential.expiresAtMs,
  };
}

function credentialFromGrant(
  grant: OAuthTokenGrant,
  generation: number,
  now: number,
  loginEpoch: string = randomUUID(),
): StoredCredential {
  const credential: StoredCredential = {
    schemaVersion: 1,
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken,
    tokenType: grant.tokenType,
    clientId: MCODE_OAUTH_CLIENT_ID,
    scopes: grant.scopes,
    audience: MCODE_OAUTH_AUDIENCE,
    expiresAtMs: now + grant.expiresInSec * 1_000,
    generation,
    loginEpoch,
    ...(grant.subject ? { subject: grant.subject } : {}),
    ...(grant.accountId ? { accountId: grant.accountId } : {}),
  };
  assertCredentialContract(credential, [...MCODE_OAUTH_SCOPES]);
  if (grant.audience !== MCODE_OAUTH_AUDIENCE) throw new AuthResourceContractMismatchError();
  return credential;
}

function validateRequestedScopes(requiredScopes: string[]): void {
  const unsupported = requiredScopes.filter(
    (scope) => !MCODE_OAUTH_SCOPES.includes(scope as 'agent.default'),
  );
  if (unsupported.length > 0) throw new AuthScopeUpgradeRequiredError(unsupported);
}

function assertCredentialContract(credential: StoredCredential, requiredScopes: string[]): void {
  if (
    credential.clientId !== MCODE_OAUTH_CLIENT_ID ||
    credential.audience !== MCODE_OAUTH_AUDIENCE ||
    credential.tokenType !== 'Bearer'
  ) {
    throw new AuthResourceContractMismatchError();
  }
  const missing = requiredScopes.filter((scope) => !credential.scopes.includes(scope));
  if (missing.length > 0) throw new AuthScopeUpgradeRequiredError(missing);
}

function toStatusSnapshot(state: AuthState): AuthStatusSnapshot {
  return {
    status: state.status,
    generation: state.generation,
    scopes: state.scopes,
    ...(state.buildEnv === undefined ? {} : { buildEnv: state.buildEnv }),
    ...(state.region === undefined ? {} : { region: state.region }),
    ...(state.expiresAtMs === undefined ? {} : { expiresAtMs: state.expiresAtMs }),
  };
}

function assertLoginStateDomain(state: AuthState | null, namespace: AuthNamespace): void {
  if (
    !state ||
    state.status === 'anonymous' ||
    state.buildEnv === undefined ||
    state.region === undefined ||
    (state.buildEnv === namespace.buildEnv && state.region === namespace.region)
  ) {
    return;
  }
  throw new AuthDomainConflictError(
    { buildEnv: state.buildEnv, region: state.region },
    { buildEnv: namespace.buildEnv, region: namespace.region },
  );
}

function toAccessTokenLease(credential: StoredCredential): AccessTokenLease {
  return {
    accessToken: credential.accessToken,
    ...(credential.loginEpoch ? { loginEpoch: credential.loginEpoch } : {}),
    expiresAtMs: credential.expiresAtMs,
    generation: credential.generation,
    scopes: MCODE_OAUTH_SCOPES,
    audience: MCODE_OAUTH_AUDIENCE,
  };
}

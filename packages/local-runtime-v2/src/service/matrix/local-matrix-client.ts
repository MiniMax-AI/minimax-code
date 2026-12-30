import {
  accountHoldDisplayEndAt,
  accountOnHoldToolText,
  DesktopGatewayHttpError,
  DesktopMatrixAuthError,
  DesktopMatrixClient,
  isAccountHoldBlockedPath,
} from '@mavis/agent-tools/desktop';

import {
  accountHoldOf,
  accountHoldSenderOf,
  type AccountHoldSender,
} from '../account-hold/index.js';

import type { LocalRuntimeAuthContext } from '../../infra/config/auth-context.js';
import { managedBackendRoutingHeaders } from '../../infra/config/routing-headers.js';
import { logger } from '../../infra/logging/logger.js';
import type { LocalMatrixClientOptions } from './contracts.js';
import { getLocalMatrixEndpoint } from './matrix-env.js';

export type { LocalMatrixClientOptions } from './contracts.js';

const HTTP_UNAUTHORIZED = 401;

/** One gateway call, carried as a unit so it can be replayed after token recovery. */
interface GatewayRequest {
  readonly pathname: string;
  readonly signal: AbortSignal | undefined;
  readonly send: () => Promise<Record<string, unknown>>;
}

export class LocalMatrixClient extends DesktopMatrixClient {
  private readonly liveAuth: Pick<
    LocalMatrixClientOptions,
    'authContextGetter' | 'authContextInvalidator'
  >;
  /** Same source the request credential comes from, read for the hold marker. */
  private readonly holdAuth: () => LocalRuntimeAuthContext | undefined;
  private readonly accountHoldReporter: LocalMatrixClientOptions['accountHoldReporter'];

  constructor(options: LocalMatrixClientOptions = {}) {
    super({
      ...options,
      routingHeadersGetter: () => managedBackendRoutingHeaders(options.routingContextGetter?.()),
      ...(options.baseUrl ? {} : { endpoint: getLocalMatrixEndpoint() }),
    });
    this.liveAuth = {
      authContextGetter: options.authContextGetter,
      authContextInvalidator: options.authContextInvalidator,
    };
    this.holdAuth = options.authContextGetter ?? (() => options.authContext);
    this.accountHoldReporter = options.accountHoldReporter;
  }

  /**
   * The single choke point for every gateway call this client makes — the two
   * convenience wrappers and the Space backend's `requestGatewayJson` all land
   * here.
   *
   * While the account is on hold, a request the server intercepts is refused
   * before it is sent, so no bytes leave the device. Routes the server lets
   * through (reads, contraction operations) are untouched, and so is every
   * request that carries no hold marker.
   */
  override async requestGatewayJson(
    ...request: Parameters<DesktopMatrixClient['requestGatewayJson']>
  ): Promise<Record<string, unknown>> {
    const [{ method, pathname }] = request;
    // 这次请求带的登录态：既用来判断封控，也作为被动上报的发送者身份。
    const sentAuth = this.holdAuth();
    const hold = accountHoldOf(sentAuth);
    const sender = accountHoldSenderOf(sentAuth);
    if (hold && isAccountHoldBlockedPath(method, pathname)) {
      // 永封的 endAt 是占位值：文案和 details 都只认 accountHoldDisplayEndAt。
      const displayEndAt = accountHoldDisplayEndAt(hold);
      throw new DesktopMatrixAuthError(
        accountOnHoldToolText(displayEndAt),
        'account_on_hold',
        displayEndAt,
      );
    }
    try {
      const response = await super.requestGatewayJson(...request);
      this.reportAccountHold(response, sender);
      return response;
    } catch (error) {
      this.reportAccountHoldFromError(error, sender);
      throw error;
    }
  }

  private reportAccountHold(payload: unknown, sender: AccountHoldSender): void {
    this.accountHoldReporter?.(payload, sender);
  }

  private reportAccountHoldFromError(error: unknown, sender: AccountHoldSender): void {
    if (!this.accountHoldReporter || !(error instanceof DesktopGatewayHttpError)) return;
    this.accountHoldReporter(parseJson(error.responsePreview), sender);
  }

  /**
   * The host refreshes OAuth lazily: a token may already be expired before any request has
   * reported it. With a live getter and an invalidator, a 401 asks the host to recover the
   * rejected token and retries once with the refreshed one, the same recovery the LLM path
   * uses. Without both, or when an explicit token (MATRIX_TOKEN / accessToken) replaces the
   * managed login, the 401 is returned unchanged: the host token is not what was rejected.
   */
  override async postGatewayJson(
    ...request: Parameters<DesktopMatrixClient['postGatewayJson']>
  ): Promise<Record<string, unknown>> {
    const [pathname, , signal] = request;
    return this.withTokenRecovery({
      pathname,
      signal,
      send: () => super.postGatewayJson(...request),
    });
  }

  override async getGatewayJson(
    ...request: Parameters<DesktopMatrixClient['getGatewayJson']>
  ): Promise<Record<string, unknown>> {
    const [pathname, signal] = request;
    return this.withTokenRecovery({
      pathname,
      signal,
      send: () => super.getGatewayJson(...request),
    });
  }

  private async withTokenRecovery(request: GatewayRequest): Promise<Record<string, unknown>> {
    const { authContextGetter, authContextInvalidator } = this.liveAuth;
    if (!this.useManagedAuth || !authContextGetter || !authContextInvalidator) {
      return request.send();
    }

    // super reads the same getter synchronously before its first await, so this is the
    // auth the request carries.
    const sentAuth = authContextGetter();
    try {
      return await request.send();
    } catch (err) {
      const sentToken = sentAuth?.accessToken?.trim();
      if (!isUnauthorized(err) || !sentToken) throw err;
      return this.retryAfterTokenRecovery(err, sentToken, sentAuth?.loginEpoch, request);
    }
  }

  private async retryAfterTokenRecovery(
    unauthorized: unknown,
    sentToken: string,
    loginEpoch: string | undefined,
    request: GatewayRequest,
  ): Promise<Record<string, unknown>> {
    const { pathname, signal, send } = request;
    try {
      await this.liveAuth.authContextInvalidator?.(sentToken, loginEpoch);
    } catch {
      logRecovery(pathname, 'failed', 'invalidator_failed');
      throw unauthorized;
    }
    if (signal?.aborted) throw unauthorized;
    const freshAuth = this.liveAuth.authContextGetter?.();
    const freshToken = freshAuth?.accessToken?.trim();
    if (!freshToken || freshToken === sentToken || freshAuth?.loginEpoch !== loginEpoch) {
      logRecovery(pathname, 'failed', 'token_not_refreshed');
      throw unauthorized;
    }
    try {
      const response = await send();
      logRecovery(pathname, 'ok');
      return response;
    } catch (retryErr) {
      logRecovery(pathname, 'failed', 'retry_failed');
      throw retryErr;
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isUnauthorized(err: unknown): boolean {
  return err instanceof DesktopGatewayHttpError && err.statusCode === HTTP_UNAUTHORIZED;
}

function logRecovery(
  path: string,
  result: 'ok' | 'failed',
  errorType?: 'invalidator_failed' | 'token_not_refreshed' | 'retry_failed',
): void {
  // Only the route and outcome; never token or login values.
  const fields = {
    path,
    status_code: HTTP_UNAUTHORIZED,
    result,
    ...(errorType ? { error_type: errorType } : {}),
  };
  if (result === 'ok') logger.info(fields, 'matrix gateway retry after token refresh');
  else logger.warn(fields, 'matrix gateway retry after token refresh');
}

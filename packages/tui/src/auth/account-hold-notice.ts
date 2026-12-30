import { managedBackendRoutingHeaders } from '@mavis/agent-tools/desktop/managed-routing';
import { DesktopMatrixClient } from '@mavis/agent-tools/desktop/matrix-client';
import type { CreatedLocalRuntimeHost } from '@mavis/local-runtime-v2/process-local';
import { MCODE_OAUTH_SCOPES, type MCodeOAuthCore } from '@mavis/oauth-core';
import {
  ACCOUNT_APPEAL_PATH,
  ACCOUNT_HOLD_QUERY_TIMEOUT_MS,
  ACCOUNT_HOLD_STATUS_PATH,
  readAccountHoldStatusAnswer,
} from '@mavis/shared/account-hold-status';
import { getRuntimeLocaleLanguage } from '@mavis/shared/runtime-i18n';
import { webOrigin } from '../web-origins.js';
import type { CliAuthScope } from './types.js';

export function formatAccountHoldNotice(
  scope: CliAuthScope,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
): string {
  const message =
    getRuntimeLocaleLanguage(locale) === 'zh'
      ? '您的账号异常。请打开以下链接查看详情：'
      : 'Your account is on hold. Open this link to view the details:';
  return `${message}\n${webOrigin(scope)}${ACCOUNT_APPEAL_PATH}`;
}

async function queryActiveAccountHold(
  accessToken: string,
  scope: CliAuthScope,
  lane?: string,
): Promise<boolean> {
  try {
    const client = new DesktopMatrixClient({
      baseUrl: webOrigin(scope),
      authContext: { accessToken },
      routingHeadersGetter: () =>
        managedBackendRoutingHeaders({ bedrockLane: lane }, scope.buildEnv),
      fetchImpl: fetch,
    });
    const answer = readAccountHoldStatusAnswer(
      await client.getGatewayJson(
        ACCOUNT_HOLD_STATUS_PATH,
        undefined,
        ACCOUNT_HOLD_QUERY_TIMEOUT_MS,
      ),
    );
    return answer?.onHold === true && (answer.endAt === undefined || answer.endAt > Date.now());
  } catch {
    return false;
  }
}

/** Standalone `mcode login` has no embedded Runtime to perform the login-time status read. */
export async function readLoginAccountHoldNotice(
  auth: Pick<MCodeOAuthCore, 'getAccessToken' | 'getStatus'>,
  scope: CliAuthScope,
  lane?: string,
): Promise<string | undefined> {
  try {
    const lease = await auth.getAccessToken({
      requiredScopes: [...MCODE_OAUTH_SCOPES],
      minValidityMs: 0,
    });
    if (!(await queryActiveAccountHold(lease.accessToken, scope, lane))) return;
    const current = await auth.getStatus();
    if (current.status === 'authenticated' && current.generation === lease.generation) {
      return formatAccountHoldNotice(scope);
    }
  } catch {
    // The status check is advisory; a completed login stays successful.
  }
}

interface AccountHoldHost {
  readonly accountHold?: {
    currentHold(): any;
    subscribe(listener: (event: { userKey: string; hold: any }) => void): () => void;
  };
  readonly authContextGetter?: () => { readonly realUserID?: string; readonly authState?: string; readonly accessToken?: string; readonly loginEpoch?: string } | undefined;
}

/** Reuse the Runtime's login query when it has an account ID, including a result received before startup. */
export function watchTuiAccountHold(
  host: AccountHoldHost,
  scope: CliAuthScope,
  lane: string | undefined,
  show: (message: string) => void,
) {
  let checkedWithoutId: string | undefined;
  let warnedLogin: string | undefined;
  let disposed = false;
  const warn = (login: string) => {
    if (disposed || warnedLogin === login) return;
    warnedLogin = login;
    show(formatAccountHoldNotice(scope));
  };
  const sync = () => {
    host.accountHold?.currentHold();
    const auth = host.authContextGetter?.();
    if (!auth?.accessToken || auth.authState === 'logged_out') {
      checkedWithoutId = undefined;
      warnedLogin = undefined;
      return;
    }
    if (auth.realUserID?.trim() && host.accountHold) return;
    // Profile enrichment can fail after OAuth succeeds. The Bearer alone can query this endpoint.
    const login = auth.loginEpoch ?? auth.accessToken;
    if (checkedWithoutId === login) return;
    checkedWithoutId = login;
    void queryActiveAccountHold(auth.accessToken, scope, lane).then((held) => {
      if (!held || disposed) return;
      const current = host.authContextGetter?.();
      if (
        current?.accessToken &&
        current.authState !== 'logged_out' &&
        (current.loginEpoch ?? current.accessToken) === login
      ) {
        warn(login);
      }
    });
  };
  sync();
  const unsubscribe = host.accountHold?.subscribe(({ userKey, hold }) => {
    if (!hold || !userKey) return;
    const auth = host.authContextGetter?.();
    if (auth?.accessToken && auth.realUserID === userKey && host.accountHold?.currentHold()) {
      warn(auth.loginEpoch ?? auth.accessToken);
    }
  });
  return {
    sync,
    dispose() {
      disposed = true;
      unsubscribe?.();
    },
  };
}

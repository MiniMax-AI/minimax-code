import { createHash } from 'node:crypto';
import { resolveRuntimeApiLang } from '../../infra/config/locale.js';
import { record } from './projection.js';
import type { SubscriptionQuotaContext } from './contracts.js';

const MATRIX_ORIGINS = {
  cn: {
    prod: 'https://code.minimax.cn',
    staging: 'https://matrix-pre.example.invalid',
    test: 'https://matrix-test.example.invalid',
    dev: 'https://matrix-test.example.invalid',
  },
  en: {
    prod: 'https://code.minimax.io',
    staging: 'https://matrix-overseas-pre.example.invalid',
    test: 'https://matrix-overseas-test.example.invalid',
    dev: 'https://matrix-overseas-test.example.invalid',
  },
};
const OPEN_PLATFORM_ORIGINS = {
  cn: {
    prod: 'https://www.minimaxi.com',
    staging: 'https://open-platform-for-online-test.example.invalid',
    test: 'https://openplatform-test.example.invalid',
    dev: 'https://openplatform-test.example.invalid',
  },
  en: {
    prod: 'https://platform.minimax.io',
    staging: 'https://mmx-pre.example.invalid',
    test: 'https://mmx-test.example.invalid',
    dev: 'https://mmx-test.example.invalid',
  },
};

/** 只负责账户只读请求；响应与鉴权内容不进入诊断。 */
export class SubscriptionQuotaTransport {
  constructor(
    private readonly options: { readonly fetchImpl: typeof fetch; readonly nowMs: () => number },
  ) {}

  async matrix(context: SubscriptionQuotaContext, path: string, payload?: Record<string, unknown>) {
    const now = this.options.nowMs();
    const url = new URL(path, MATRIX_ORIGINS[context.region][context.buildEnv]);
    url.search = new URLSearchParams({
      device_platform: 'web',
      biz_id: '3',
      app_id: '3001',
      version_code: '22201',
      unix: String(now),
      timezone_offset: String(new Date(now).getTimezoneOffset() * -60),
      sys_language: context.region === 'cn' ? 'zh' : 'en',
      lang: resolveRuntimeApiLang(context.region),
      device_id: '0',
      user_id: context.auth.realUserID ?? '0',
      client: 'desktop',
      region: context.region,
      is_desktop: '1',
    }).toString();
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const second = Math.floor(now / 1000);
    return this.request(url, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        ...context.routingHeaders,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${context.auth.accessToken}`,
        yy: md5(
          `${encodeURIComponent(`${url.pathname}${url.search}`)}_${body || '{}'}${md5(String(now))}ooui`,
        ),
        'x-timestamp': String(second),
        'x-signature': md5(`${second}I*7Cf%WZ#S&%1RlZJ&C2${body}`),
      },
      ...(body ? { body } : {}),
    });
  }

  async remains(context: SubscriptionQuotaContext, groupId: string) {
    const origin = OPEN_PLATFORM_ORIGINS[context.region][context.buildEnv];
    const url = new URL('/v1/api/openplatform/coding_plan/remains', origin);
    url.searchParams.set('business', 'Agent');
    // Production Memory V2 is enabled only for the Electron-owned Runtime.
    url.searchParams.set('device_platform', 'desktop');
    return this.request(url, {
      method: 'GET',
      headers: {
        ...context.routingHeaders,
        Accept: 'application/json',
        Authorization: `Bearer ${context.auth.accessToken}`,
        'X-Group-Id': groupId,
      },
    });
  }

  private async request(url: URL, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await this.options.fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error('quota-http-unavailable');
    const body = record(await response.json());
    if (!body) throw new Error('quota-response-invalid');
    const code = record(body.statusInfo)?.code ?? record(body.base_resp)?.status_code;
    if (code !== undefined && code !== 0) throw new Error('quota-business-unavailable');
    return body;
  }
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

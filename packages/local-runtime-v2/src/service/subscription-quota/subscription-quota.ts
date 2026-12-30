import { createHash } from 'node:crypto';
import { getRuntimeBuildEnv, getRuntimeRegion } from '@mavis/config';
import {
  membership,
  mergePlanFields,
  personalWorkspace,
  projectQuotaWindows,
  record,
  text,
} from './projection.js';
import { SubscriptionQuotaTransport } from './transport.js';
import type {
  SubscriptionMembership,
  SubscriptionPlanReader,
  SubscriptionPlanResult,
  SubscriptionQuotaContext,
  SubscriptionQuotaOptions,
  SubscriptionQuotaReader,
  SubscriptionQuotaResult,
} from './contracts.js';

interface AccountState {
  readonly key: string;
  readonly context: SubscriptionQuotaContext;
  readonly membership: ShortCache<SubscriptionMembership>;
  readonly quota: ShortCache<Record<string, unknown>>;
}

/**
 * Signed-in account Token Plan quota, resolved from membership plus the
 * open-platform `coding_plan/remains` endpoint. Caches belong to one login and
 * environment snapshot, so a late response can only write its own snapshot back.
 */
export class SubscriptionQuotaClient implements SubscriptionQuotaReader, SubscriptionPlanReader {
  private state: AccountState | undefined;
  private readonly transport: SubscriptionQuotaTransport;

  constructor(private readonly options: SubscriptionQuotaOptions) {
    this.transport = new SubscriptionQuotaTransport(options);
  }

  async read(
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ): Promise<SubscriptionQuotaResult> {
    const state = this.currentState();
    if (!state) return { status: 'unknown', reason: 'account-unavailable' };
    try {
      const plan = await state.membership.read(() => this.readMembership(state));
      if (this.currentState() !== state) return { status: 'unknown', reason: 'account-changed' };
      if (plan.hasTokenPlan === false)
        return { status: 'not-applicable', reason: 'not-subscribed' };
      if (plan.hasTokenPlan !== true || !plan.groupId)
        return { status: 'unknown', reason: 'subscription-unavailable' };
      const groupId = plan.groupId;
      if (options?.bypassCache) state.quota.clear();
      const body = await state.quota.read(() => this.transport.remains(state.context, groupId));
      if (this.currentState() !== state) return { status: 'unknown', reason: 'account-changed' };
      const windows = projectQuotaWindows(body, modelName);
      if (!windows) return { status: 'unknown', reason: 'quota-windows-unavailable' };
      return { status: 'available', windows };
    } catch {
      return { status: 'unknown', reason: 'quota-request-unavailable' };
    }
  }

  async readPlan(): Promise<SubscriptionPlanResult> {
    const state = this.currentState();
    if (!state) return { status: 'unknown', reason: 'account-unavailable' };
    try {
      const plan = await state.membership.read(() => this.readMembership(state));
      if (this.currentState() !== state) return { status: 'unknown', reason: 'account-changed' };
      if (plan.hasTokenPlan === undefined && plan.subscriptionType === undefined)
        return { status: 'unknown', reason: 'subscription-unavailable' };
      return {
        status: 'known',
        ...(plan.hasTokenPlan === undefined ? {} : { hasTokenPlan: plan.hasTokenPlan }),
        ...(plan.subscriptionType ? { subscriptionType: plan.subscriptionType } : {}),
        ...(plan.tier ? { tier: plan.tier } : {}),
        ...(plan.comboId ? { comboId: plan.comboId } : {}),
      };
    } catch {
      return { status: 'unknown', reason: 'membership-request-unavailable' };
    }
  }

  private currentState(): AccountState | undefined {
    const auth = this.options.authContextGetter();
    const accessToken = auth?.accessToken?.trim();
    if (!accessToken || auth?.authState === 'logged_out' || auth?.authState === 'pending') {
      this.state = undefined;
      return undefined;
    }
    const environment = this.options.environmentGetter?.() ?? {
      region: getRuntimeRegion(),
      buildEnv: getRuntimeBuildEnv(),
    };
    const realUserID = auth?.realUserID?.trim();
    const loginEpoch = auth?.loginEpoch?.trim();
    const normalizedAuth = {
      accessToken,
      ...(realUserID ? { realUserID } : {}),
      ...(loginEpoch ? { loginEpoch } : {}),
      ...(auth?.authState ? { authState: auth.authState } : {}),
    };
    const context: SubscriptionQuotaContext = {
      region: environment.region,
      buildEnv: environment.buildEnv,
      auth: normalizedAuth,
      routingHeaders: { ...this.options.routingHeadersGetter() },
    };
    const key = createHash('sha256')
      .update(
        JSON.stringify({
          ...context,
          routingHeaders: Object.entries(context.routingHeaders).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        }),
      )
      .digest('hex');
    if (this.state?.key !== key) {
      this.state = {
        key,
        context,
        membership: new ShortCache(30_000, this.options.nowMs),
        quota: new ShortCache(5_000, this.options.nowMs),
      };
    }
    return this.state;
  }

  private async readMembership(state: AccountState): Promise<SubscriptionMembership> {
    const context = await this.withUserIdentity(state.context);
    const body = await this.transport.matrix(
      context,
      '/matrix/api/v1/user/get_user_extra_info',
      {},
    );
    const personal = personalWorkspace(body);
    if (!personal) return {};
    const scoped = membership(
      await this.transport.matrix(context, '/matrix/api/v1/commerce/get_membership_info', {
        workspace_id: personal.id,
      }),
    );
    // 任一个人订阅事实为 true 即确认订阅；账户组优先使用个人 workspace 的归属。
    const facts = [personal.membership.hasTokenPlan, scoped.hasTokenPlan];
    let hasTokenPlan: boolean | undefined;
    if (facts.includes(false)) hasTokenPlan = false;
    if (facts.includes(true)) hasTokenPlan = true;
    const groupId = personal.membership.groupId ?? scoped.groupId;
    state.quota.clear();
    // 订阅类型、档位与 combo ID 以会员接口为准，缺失时用个人 workspace 条目补齐。
    return { hasTokenPlan, groupId, ...mergePlanFields(scoped, personal.membership) };
  }

  private async withUserIdentity(
    context: SubscriptionQuotaContext,
  ): Promise<SubscriptionQuotaContext> {
    if (context.auth.realUserID) return context;
    const body = await this.transport.matrix(context, '/v1/api/user/info');
    const data = record(body.data) ?? body;
    const user = record(data.userInfo) ?? record(data.user_info);
    const realUserID = text(user?.realUserID ?? user?.real_user_id);
    if (!realUserID) throw new Error('quota-identity-unavailable');
    return { ...context, auth: { ...context.auth, realUserID } };
  }
}

/** 同身份在途合并，完成时起算 TTL；失败也短缓存，避免一轮多候选重复请求。 */
class ShortCache<T> {
  private cached: { readonly value: T; readonly expiresAtMs: number } | undefined;
  private pending: Promise<T> | undefined;
  private retryAtMs = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly nowMs: () => number,
  ) {}

  clear(): void {
    this.cached = undefined;
    this.pending = undefined;
    this.retryAtMs = 0;
  }

  async read(load: () => Promise<T>): Promise<T> {
    if (this.cached && this.cached.expiresAtMs > this.nowMs()) return this.cached.value;
    if (this.pending) return this.pending;
    if (this.retryAtMs > this.nowMs()) throw new Error('quota-request-backoff');
    const pending = load();
    this.pending = pending;
    try {
      const value = await pending;
      if (this.pending === pending) {
        this.cached = { value, expiresAtMs: this.nowMs() + this.ttlMs };
      }
      return value;
    } catch {
      if (this.pending === pending) {
        this.retryAtMs = this.nowMs() + 5000;
      }
      throw new Error('quota-request-unavailable');
    } finally {
      if (this.pending === pending) {
        this.pending = undefined;
      }
    }
  }
}

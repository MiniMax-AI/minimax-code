import type { MavisBuildEnv, MavisRegion } from '@mavis/config';

/** Subscription facts of the signed-in desktop account, as one read resolved them. */
export interface SubscriptionMembership {
  readonly hasTokenPlan?: boolean;
  readonly groupId?: string;
  /** `subscription_type`: `mplan` / `token_plan` / `agent_plan` / `none` / `unknown`. */
  readonly subscriptionType?: string;
  /** `token_plan_tier`: usually the plan label (M Plan `Go` / `Explore` / `Build`), sometimes only a SKU id. */
  readonly tier?: string;
  /** `token_plan_combo_id`: the effective open-platform combo id, e.g. `310001`. */
  readonly comboId?: string;
}

/** Plan facts of the signed-in personal workspace; `unknown` when they could not be read. */
export type SubscriptionPlanResult =
  | {
      readonly status: 'known';
      readonly hasTokenPlan?: boolean;
      readonly subscriptionType?: string;
      readonly tier?: string;
      readonly comboId?: string;
    }
  | { readonly status: 'unknown'; readonly reason: string };

/** Account-scoped reader of the membership plan, sharing the quota reader's membership cache. */
export interface SubscriptionPlanReader {
  readPlan(): Promise<SubscriptionPlanResult>;
}

/** Remaining share of one Token Plan window, or an explicit unlimited/unknown state. */
export type SubscriptionQuotaPercent = number | 'unlimited' | 'unknown';

export interface SubscriptionQuotaWindow {
  readonly remainingPercent: SubscriptionQuotaPercent;
  /**
   * Seconds until this window resets, as `remains_time` / `weekly_remains_time`
   * reported it. Absent when the endpoint omitted the field.
   */
  readonly resetSeconds?: number;
}

export interface SubscriptionQuotaWindows {
  readonly fiveHour: SubscriptionQuotaWindow;
  readonly weekly: SubscriptionQuotaWindow;
}

export type SubscriptionQuotaResult =
  | { readonly status: 'not-applicable'; readonly reason: 'not-subscribed' }
  | { readonly status: 'unknown'; readonly reason: string }
  | { readonly status: 'available'; readonly windows: SubscriptionQuotaWindows };

/** @internal Account auth snapshot; exported for the client regression tests. */
export interface SubscriptionQuotaAuth {
  readonly accessToken?: string;
  readonly realUserID?: string;
  readonly loginEpoch?: string;
  readonly authState?: 'authenticated' | 'pending' | 'logged_out';
}

export interface SubscriptionQuotaContext {
  readonly auth: SubscriptionQuotaAuth & { readonly accessToken: string };
  readonly region: MavisRegion;
  readonly buildEnv: MavisBuildEnv;
  readonly routingHeaders: Readonly<Record<string, string>>;
}

export interface SubscriptionQuotaOptions {
  readonly authContextGetter: () => SubscriptionQuotaAuth | undefined;
  readonly routingHeadersGetter: () => Readonly<Record<string, string>>;
  readonly fetchImpl: typeof fetch;
  readonly nowMs: () => number;
  readonly environmentGetter?: () => {
    readonly region: MavisRegion;
    readonly buildEnv: MavisBuildEnv;
  };
}

/** Account-scoped Token Plan quota reader shared by every Runtime consumer. */
export interface SubscriptionQuotaReader {
  read(
    modelName: string,
    options?: { readonly bypassCache?: boolean },
  ): Promise<SubscriptionQuotaResult>;
}

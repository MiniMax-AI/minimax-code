import type {
  SubscriptionMembership,
  SubscriptionQuotaPercent,
  SubscriptionQuotaWindow,
  SubscriptionQuotaWindows,
} from './contracts.js';

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

type PlanFields = Pick<SubscriptionMembership, 'subscriptionType' | 'tier' | 'comboId'>;

const PLAN_FIELD_SOURCES: Readonly<Record<keyof PlanFields, string>> = {
  subscriptionType: 'subscription_type',
  tier: 'token_plan_tier',
  comboId: 'token_plan_combo_id',
};

export function membership(value: Record<string, unknown>): SubscriptionMembership {
  const data = record(value.data) ?? value;
  const subscribed = value.has_token_plan ?? data.has_token_plan;
  return {
    hasTokenPlan: typeof subscribed === 'boolean' ? subscribed : undefined,
    groupId: text(value.op_group_id ?? data.op_group_id),
    ...mergePlanFields(
      Object.fromEntries(
        Object.entries(PLAN_FIELD_SOURCES).map(([key, source]) => [
          key,
          text(value[source] ?? data[source]),
        ]),
      ),
    ),
  };
}

/** 订阅类型、档位与 combo ID 逐项取第一个非空来源；都缺失的字段不出现在结果里。 */
export function mergePlanFields(...sources: readonly PlanFields[]): PlanFields {
  const fields: { -readonly [K in keyof PlanFields]: PlanFields[K] } = {};
  for (const key of Object.keys(PLAN_FIELD_SOURCES) as (keyof PlanFields)[]) {
    const found = sources.find((source) => source[key])?.[key];
    if (found) fields[key] = found;
  }
  return fields;
}

export function personalWorkspace(value: Record<string, unknown>) {
  const data = record(value.data) ?? value;
  if (!Array.isArray(data.workspaces)) return undefined;
  for (const item of data.workspaces) {
    const workspace = record(item);
    if (!workspace || workspace.workspace_type !== 0) continue;
    const id = workspace.workspace_id;
    if (text(id) !== undefined || (typeof id === 'number' && Number.isFinite(id) && id >= 0)) {
      return { id: id as string | number, membership: membership(workspace) };
    }
  }
  return undefined;
}

/** general 为文本共享额度；缺失时只接受模型精确匹配，避免把媒体额度当作文本额度。 */
export function projectQuotaWindows(
  body: Record<string, unknown>,
  modelName: string,
): SubscriptionQuotaWindows | undefined {
  const data = record(body.data) ?? body;
  const items = Array.isArray(data.model_remains) ? data.model_remains : [];
  const models = items.map(record).filter((item) => item !== undefined);
  const modelId = modelName.slice(modelName.indexOf('/') + 1).toLowerCase();
  const primary =
    models.find((item) => text(item.model_name)?.toLowerCase() === 'general') ??
    models.find(
      (item) => text(item.model_name)?.toLowerCase() === modelId && !/video/iu.test(modelId),
    );
  if (!primary) return undefined;
  const fiveHour = quotaWindow(primary, 'interval');
  const weekly = quotaWindow(primary, 'weekly');
  if (fiveHour.remainingPercent === 'unknown' && weekly.remainingPercent === 'unknown') {
    return undefined;
  }
  return { fiveHour, weekly };
}

function quotaWindow(
  value: Record<string, unknown>,
  kind: 'interval' | 'weekly',
): SubscriptionQuotaWindow {
  const prefix = `current_${kind}`;
  const resetSeconds = resetDurationSeconds(
    value[kind === 'interval' ? 'remains_time' : 'weekly_remains_time'],
  );
  if (value[`${prefix}_status`] === 3) {
    return {
      remainingPercent: 'unlimited',
      ...(resetSeconds === undefined ? {} : { resetSeconds }),
    };
  }
  const explicit = value[`${prefix}_remaining_percent`];
  const remainingPercent =
    explicit !== undefined ? percentage(explicit) : legacyPercentage(value, prefix);
  return { remainingPercent, ...(resetSeconds === undefined ? {} : { resetSeconds }) };
}

function legacyPercentage(
  value: Record<string, unknown>,
  prefix: string,
): SubscriptionQuotaPercent {
  const total = finite(value[`${prefix}_total_count`]);
  // 旧 remains 协议中的 usage_count 表示剩余量，与 SDK used_percent 语义相反。
  const remaining = finite(value[`${prefix}_usage_count`]);
  if (total === undefined || total <= 0 || remaining === undefined) return 'unknown';
  return percentage((remaining / total) * 100);
}

/**
 * `remains_time` / `weekly_remains_time` arrive in milliseconds (the open-platform
 * SDK normalizes them the same way before any consumer reads seconds).
 */
function resetDurationSeconds(value: unknown): number | undefined {
  const milliseconds = finite(value);
  if (milliseconds === undefined || milliseconds < 0) return undefined;
  return Math.floor(milliseconds / 1000);
}

function percentage(value: unknown): SubscriptionQuotaPercent {
  const number = finite(value);
  return number !== undefined && number >= 0 && number <= 100 ? number : 'unknown';
}

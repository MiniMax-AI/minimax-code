/**
 * 账号封控（account hold）在 Desktop 平台判断点上的共用判定。
 *
 * 标记随登录态下发（local-runtime 的 `LocalRuntimeAuthContext.accountHold`，`{ endAt }`，
 * Unix 毫秒），由 local-runtime 的封控状态服务维护。本模块是纯函数：只读内存里已有的标记，
 * 判断一个请求能不能离开本机，不持有状态、不做 IO、不发请求。
 *
 * 两条按路径判断的规则必须是服务端拦截清单的子集：服务端放行的接口，本地不拦。
 * 依据 `knowledge/proposals/mcode-account-hold-route-policy-2026-11-19.md` 的 biz-gateway
 * 一节和文末「dev 分支多出的路由」。
 */
import { ACCOUNT_ON_HOLD_ERROR_CODE } from '@mavis/shared/platform-error-codes';

/** 封控标记。过了 `endAt` 失效，判定交还服务端。 */
export interface AccountHoldMarker {
  /** Unix 毫秒。永久封禁时是占位值，不用于展示。 */
  readonly endAt: number;
  /** 永久封禁：服务端不给结束时间，文案里不能出现时间。 */
  readonly permanent?: boolean;
}

/** 本模块只读登录态上的这一个字段。 */
export interface AccountHoldAuthContext {
  readonly accountHold?: AccountHoldMarker | undefined;
}

/** 平台工具「需要登录」错误里表示封控的原因取值。 */
export const ACCOUNT_ON_HOLD_AUTH_REASON = 'account_on_hold';

/** 工具结果、space 错误码和画布错误码共用的字符串。 */
export const ACCOUNT_ON_HOLD_CODE = 'ACCOUNT_ON_HOLD';


/**
 * 展示用的封控结束时间：永久封禁返回 `undefined`。
 *
 * 标记里的 `endAt` 在永封时是占位值（`Number.MAX_SAFE_INTEGER`，或只活一次确认有效期的
 * 兜底时间）。所有把标记透传给文案或 `details.account_hold_end_at` 的入口都走这里，
 * 免得占位值被当成真时间写给模型。
 */
export function accountHoldDisplayEndAt(hold: AccountHoldMarker | undefined): number | undefined {
  if (!hold || hold.permanent) return undefined;
  return hold.endAt;
}

/**
 * 给模型看的说明。临时封禁带 UTC ISO-8601 结束时间，模型和日志都能直接读；
 * 永久封禁（或读不到有效结束时间）不带时间。
 *
 * 结束时间不合法（`undefined`、0、负数、超出 Date 范围）一律按永久封禁输出，
 * 不抛 `RangeError`，也不输出 1970-01-01 之类的时间。
 */
export function accountOnHoldToolText(endAtMs: number | undefined): string {
  const endTime = isoEndTime(endAtMs);
  return endTime === undefined
    ? `${ACCOUNT_ON_HOLD_CODE}: This MiniMax Code account has been permanently suspended. Tools are unavailable. Do not retry. Tell the user.`
    : `${ACCOUNT_ON_HOLD_CODE}: This MiniMax Code account is on hold until ${endTime}. Tools are unavailable during the hold. Do not retry. Tell the user.`;
}

/** 能格式化成 ISO-8601 的结束时间才返回，否则 `undefined`。 */
function isoEndTime(endAtMs: number | undefined): string | undefined {
  if (typeof endAtMs !== 'number' || !Number.isFinite(endAtMs) || endAtMs <= 0) return undefined;
  const date = new Date(endAtMs);
  // 超出 Date 范围的时间戳是 Invalid Date，toISOString() 会抛 RangeError。
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

// ─────────────────────────────────────────────────────────────────────────────
// 按路径判断：服务端拦截清单的子集
// ─────────────────────────────────────────────────────────────────────────────

const MCP_TOOL_PREFIXES = ['/mavis/api/v1/mcp/', '/matrix/api/v1/mcp/'] as const;
const WEBSITES_PREFIX = '/mavis/api/v1/drive/websites/';
const SPACE_DRIVE_PREFIX = '/minimax-cloud/api/v1/drive';

/** 网站管理的 6 条写接口；同前缀下的其余路由服务端放行。 */
const WEBSITE_WRITE_ROUTES: ReadonlySet<string> = new Set([
  'alias/set',
  'deployment/republish',
  'name/update',
  'publish_archive',
  'update_archive',
  'watermark/update',
]);

/**
 * 资料空间下读语义的 POST。服务端按「写方法默认拒绝」拦这一前缀，这两条在放行清单里。
 */
const SPACE_DRIVE_READ_POSTS: ReadonlySet<string> = new Set([
  'batch/download-url',
  'conflict/check',
]);

/**
 * 这条请求是否因为封控而不该发出。
 *
 * 覆盖三组：`/mavis/api/v1/mcp/` 下的 POST（24 条平台工具 + 4 条代码索引，取工具目录是
 * GET，服务端放行）、网站管理的 6 条写接口、`/minimax-cloud/api/v1/drive` 下除放行清单
 * 外的写方法。不在这三组里的请求一律放行。
 */
export function isAccountHoldBlockedPath(method: string, pathname: string): boolean {
  const route = stripQuery(pathname);
  const verb = method.toUpperCase();

  for (const prefix of MCP_TOOL_PREFIXES) {
    if (route.startsWith(prefix)) return verb === 'POST';
  }

  if (route.startsWith(WEBSITES_PREFIX)) {
    return verb === 'POST' && WEBSITE_WRITE_ROUTES.has(route.slice(WEBSITES_PREFIX.length));
  }

  if (route === SPACE_DRIVE_PREFIX || route.startsWith(`${SPACE_DRIVE_PREFIX}/`)) {
    if (verb === 'GET') return false;
    const suffix = route.slice(SPACE_DRIVE_PREFIX.length + 1);
    return !SPACE_DRIVE_READ_POSTS.has(suffix);
  }

  return false;
}

function stripQuery(pathname: string): string {
  const index = pathname.indexOf('?');
  return index === -1 ? pathname : pathname.slice(0, index);
}

// ─────────────────────────────────────────────────────────────────────────────
// 被动得知：认服务端回的 40321
// ─────────────────────────────────────────────────────────────────────────────

/** 平台错误码 40321，数字或字符串形态都认。 */
export function isAccountOnHoldErrorCode(code: unknown): boolean {
  if (typeof code === 'number') return code === ACCOUNT_ON_HOLD_ERROR_CODE;
  if (typeof code === 'string' && code.trim()) {
    return Number(code.trim()) === ACCOUNT_ON_HOLD_ERROR_CODE;
  }
  return false;
}

/**
 * 响应体是否带封控。
 *
 * 服务端产生封控拒绝的只有两处：biz-gateway `internal/middleware/account_hold.go` 和
 * archon_biz `internal/middleware/account_hold.go`。两处都同时写顶层 `errorCode: 40321` 和
 * `account_hold` 对象。HTTP 200 的形态另带 `base_resp`，它的 `status_code` 是
 * `STATUS_MATRIX_COMMON_ACCOUNT_ON_HOLD`（1400011471），不是 40321；模型代理形态是
 * HTTP 400，不带 `base_resp`。
 *
 * 下面的 `base_resp.status_code === 40321` 分支今天没有服务端会命中，留着是为了容忍
 * 中间层改写包体；识别范围本身不改。
 */
export function isAccountOnHoldPayload(payload: unknown): boolean {
  const record = asRecord(payload);
  if (!record) return false;
  for (const key of ['errorCode', 'error_code', 'code'] as const) {
    if (isAccountOnHoldErrorCode(record[key])) return true;
  }
  // 服务端两处都写 account_hold 对象；驼峰形态留给中间层改写过的包体。
  const hold = asRecord(record.account_hold) ?? asRecord(record.accountHold);
  if (hold && readString(hold, 'code') === 'account_on_hold') return true;
  const base = asRecord(record.base_resp) ?? asRecord(record.baseResp);
  if (base) {
    for (const key of ['status_code', 'statusCode'] as const) {
      if (isAccountOnHoldErrorCode(base[key])) return true;
    }
  }
  return false;
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

/** 40321 响应体里带的起止时间，用于被动更新本地标记。 */
export function readAccountHoldWindowFromPayload(
  payload: unknown,
): { startAt?: number; endAt?: number } | undefined {
  const record = asRecord(payload);
  if (!record) return undefined;
  const hold = asRecord(record.account_hold) ?? asRecord(record.accountHold);
  if (!hold) return undefined;
  const startAt = readTimestamp(hold.start_at ?? hold.startAt);
  const endAt = readTimestamp(hold.end_at ?? hold.endAt);
  if (startAt === undefined && endAt === undefined) return undefined;
  return {
    ...(startAt !== undefined ? { startAt } : {}),
    ...(endAt !== undefined ? { endAt } : {}),
  };
}

function readTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

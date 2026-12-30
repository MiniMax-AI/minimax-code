import {
  isAccountOnHoldPayload,
  readAccountHoldWindowFromPayload,
} from '@mavis/agent-tools/desktop';

import type { AccountHoldWindow } from './contracts.js';

/**
 * 从任意平台响应包体里认出封控拒绝。
 *
 * 识别规则只有一份：`@mavis/agent-tools` 的 `isAccountOnHoldPayload`，认 `errorCode` /
 * `error_code` / `code` 等于 40321、`account_hold` 或 `accountHold` 对象的
 * `code === 'account_on_hold'`，以及 `base_resp` / `baseResp` 的 `status_code` / `statusCode`。
 * 被动上报、出口映射和索引的策略暂停必须用同一个判定：两份实现会漂移，同一个包体在插件
 * 通道被判成封控、在代码索引却认不出来，Revision 就会按普通失败计数并落到 `failed_terminal`。
 *
 * 起止时间只在 `account_hold` 对象里，读不到就由调用方按一次确认的有效期兜底。时间戳按
 * agent-tools 的口径只接受数字——服务端 `start_at` / `end_at` 是 int64 毫秒，字符串形态不再认。
 *
 * 认不出返回 `undefined`，调用方照常处理这次响应。模型代理是 HTTP 400 包体，
 * 其余平台请求是 HTTP 200 包体，两种都走这里。
 */
export function readAccountHoldFromResponseBody(body: unknown): AccountHoldWindow | undefined {
  if (!isAccountOnHoldPayload(body)) return undefined;
  return readAccountHoldWindowFromPayload(body) ?? {};
}

export { readAccountHoldStatusAnswer } from '@mavis/shared/account-hold-status';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 一次模型请求失败时，原始材料可能嵌套的层数上限。 */
const MAX_ERROR_SOURCE_DEPTH = 3;
/** 包体可能挂在这些字段上：不同 SDK 和传输层叫法不一样。 */
const ERROR_BODY_FIELDS = [
  'responseBody',
  'data',
  'body',
  'text',
  'message',
  'cause',
  'error',
] as const;

/**
 * 从一次模型请求失败的原始材料里认出封控。
 *
 * 物理请求抛出的值形态不一：可能是已经解析好的包体、挂在 `responseBody` / `data` 上的
 * JSON 字符串，或者把包体嵌在 message 里。逐个试，认不出返回 `undefined`，调用方照常处理。
 */
export function readAccountHoldFromErrorSources(
  sources: readonly unknown[],
): AccountHoldWindow | undefined {
  for (const source of sources) {
    const found = readAccountHoldFromErrorSource(source, 0);
    if (found !== undefined) return found;
  }
  return undefined;
}

function readAccountHoldFromErrorSource(
  value: unknown,
  depth: number,
): AccountHoldWindow | undefined {
  if (depth > MAX_ERROR_SOURCE_DEPTH) return undefined;
  if (typeof value === 'string')
    return readAccountHoldFromErrorSource(parseEmbeddedJson(value), depth + 1);
  if (!isRecord(value)) return undefined;
  const direct = readAccountHoldFromResponseBody(value);
  if (direct !== undefined) return direct;
  for (const field of ERROR_BODY_FIELDS) {
    const nested = value[field];
    if (nested === undefined || nested === null) continue;
    const found = readAccountHoldFromErrorSource(nested, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 整串是 JSON 就整串解析；否则试一次最外层的 `{...}` 片段。都不是就返回 undefined。 */
function parseEmbeddedJson(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const parsed = tryParseJson(trimmed);
  if (parsed !== undefined) return parsed;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  return tryParseJson(trimmed.slice(start, end + 1));
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

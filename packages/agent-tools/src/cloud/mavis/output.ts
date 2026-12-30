import { BlockList, isIPv4, isIPv6 } from 'node:net';

import {
  classifyStructuredCommandErrorKind,
  markToolErrorKind,
  markToolRejection,
  type ToolErrorKind,
  type ToolResult,
} from '@mavis/agent-core/tools';

import { LocalMavisCronValidationError } from '../../shared/cron-schedule-input.js';
import { ENTITLEMENT_DENIED_PROTOCOL_KEY } from '../../shared/entitlement.js';
import { MavisBaseToolDef } from './mavis-tool-def.js';

/**
 * mavis tool 输出 wrap —— 所有 handler 返结构化对象,DofldTool.execute 用本
 * 文件的 `toToolResult` 把对象序列化成 ToolResult。
 *
 * 形态约定(见 mavis-tool-def description "OUTPUT" 段):
 *   - 成功:`{ ok: true, command, response }`
 *   - 失败:`{ ok: false, command, error: { kind, message, ... } }`
 *
 * `ok` flag 让 LLM 在 prompt 中分辨成功/失败更稳;archon-server 的
 * `base_resp.status_code != 0` 业务错误也走 `ok: false` 通道,跟 HTTP-level
 * 错误统一形态。
 */

export type DofldErrorKind = 'validation' | 'archon_server' | 'service' | 'workspace' | 'unknown';

export interface DofldSuccess {
  ok: true;
  command: string;
  response: unknown;
}

export interface DofldFailure {
  ok: false;
  command: string;
  error: {
    kind: DofldErrorKind;
    message: string;
    [extra: string]: unknown;
  };
}

export type DofldOutput = DofldSuccess | DofldFailure;

const ARCHON_CONTENT_VIOLATION_CODE = 1_406_010_081;

/**
 * Fallback set of registered NON_FATAL status codes in product/status_code for
 * mixed-version rollouts or unit tests where `X-Archon-Result-Status` is absent.
 */
const KNOWN_NON_FATAL_ARCHON_CODES: ReadonlySet<number> = new Set([
  1_400_010_361, // STORAGE_IS_FULL
  1_400_010_431, // CRON_TASK_NOT_FOUND
  1_400_010_901, // CRON_JOB_DUPLICATE
  1_406_010_011, // INVALID_PARAMS
  1_406_010_051, // SESSION_NOT_FOUND
  1_406_010_061, // SESSION_OWNERSHIP_DENIED
  ARCHON_CONTENT_VIOLATION_CODE, // CONTENT_VIOLATION
  1_406_010_091, // QUESTIONNAIRE_SESSION_NOT_RUNNING
  1_406_010_101, // HAS_QUEUED_MESSAGES
  1_406_010_111, // DRIVE_NODE_NOT_FOUND
  1_406_010_281, // DRIVE_NAME_CONFLICT
  1_406_010_291, // DRIVE_FILE_TOO_LARGE
  1_406_010_301, // DRIVE_OPERATION_NOT_ALLOWED
  1_406_010_321, // DRIVE_DEPTH_EXCEEDED
]);

export function isKnownNonFatalArchonStatusCode(code: unknown): boolean {
  return typeof code === 'number' && KNOWN_NON_FATAL_ARCHON_CODES.has(code);
}

export function classifyArchonRejectionReason(
  verdict: 'biz_reject' | 'error' | undefined,
  statusCode: unknown,
): 'business' | 'safety_block' | undefined {
  if (verdict === 'error') return undefined;
  if (verdict === 'biz_reject' || isKnownNonFatalArchonStatusCode(statusCode)) {
    return statusCode === ARCHON_CONTENT_VIOLATION_CODE ? 'safety_block' : 'business';
  }
  return undefined;
}

export function isArchonBusinessVerdict(
  verdict: 'biz_reject' | 'error' | undefined,
  statusCode: unknown,
): boolean {
  return classifyArchonRejectionReason(verdict, statusCode) !== undefined;
}

type ArchonResultVerdict = 'biz_reject' | 'error';
type DofldRejectionDecision = 'business' | 'safety_block' | 'fatal';

const archonResponseVerdicts = new WeakMap<object, ArchonResultVerdict>();
const dofldRejectionDecisions = new WeakMap<DofldFailure, DofldRejectionDecision>();

/** Records archon-server's authoritative X-Archon-Result-Status verdict on a parsed RPC body. */
export function markArchonResponseVerdict<T extends object>(
  response: T,
  verdict: ArchonResultVerdict,
): T {
  archonResponseVerdicts.set(response, verdict);
  const baseResp = (response as { base_resp?: unknown }).base_resp;
  if (baseResp !== null && typeof baseResp === 'object') {
    archonResponseVerdicts.set(baseResp, verdict);
  }
  return response;
}

export function readArchonResponseVerdict(response: unknown): ArchonResultVerdict | undefined {
  return response !== null && typeof response === 'object'
    ? archonResponseVerdicts.get(response)
    : undefined;
}

export function markDofldBusinessRejection(
  output: DofldFailure,
  reason: 'business' | 'safety_block' = 'business',
): DofldFailure {
  dofldRejectionDecisions.set(output, reason);
  return output;
}

export function markDofldFatalError(output: DofldFailure): DofldFailure {
  dofldRejectionDecisions.set(output, 'fatal');
  return output;
}

export function success(command: string, response: unknown): DofldSuccess {
  return { ok: true, command, response };
}

export function failure(
  command: string,
  kind: DofldErrorKind,
  message: string,
  extra: Record<string, unknown> = {},
): DofldFailure {
  return { ok: false, command, error: { kind, message, ...extra } };
}

/**
 * 业务错误:archon-server 返 `base_resp.status_code != 0` 时构造统一 failure。
 * 部分 RPC 把额外错误信息塞在 `base_resp.status_msg`,展平到 error 顶层方便
 * LLM 直接读。
 */
const INTERNAL_SERVICE_PREFIX_RE =
  /^(?:archon[-_]server|sandbox[-_]control|commerce[-_]facade|archon[-_]biz)\s+(?:\/\S+\s+)?(?:[A-Za-z0-9_]+\s+failed:\s*status=-?\d+(?:\s+sandbox=\d+)?\s+msg=\s*|(?:returned business error\s+-?\d+|failed:\s*HTTP\s+\d+|status\s+-?\d+)(?::\s*|\s+|$))/iu;
const INTERNAL_TRANSPORT_PREFIX_RE =
  /^(?:archon[-_]server|sandbox[-_]control|commerce[-_]facade|archon[-_]biz)\s+(?:\/\S+\s+)?request failed(?::\s*|\s+|$)/iu;
const RESIDUAL_INTERNAL_IDENTIFIER_RE =
  /(?:^|[^A-Za-z0-9])(?:archon[-_]server|sandbox[-_]control|commerce[-_]facade|archon[-_]biz)(?=$|[^A-Za-z0-9])|\/(?:matrix\/api\/v\d+|api\/v\d+|archon\/(?:internal|api))\//iu;
const LOW_LEVEL_NETWORK_DIAG_RE =
  /(?:^|(?<![A-Za-z0-9]))(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+|socket hang up|fetch failed)(?=$|(?![A-Za-z0-9]))/iu;
const SYMBOLIC_CODE_HOST_OR_PORT_RE =
  /(?:^|[^A-Za-z0-9])localhost(?=$|[^A-Za-z0-9])|(?<!\d)\d{1,3}(?:\.\d{1,3}){3}(?!\d)|:\d{2,5}(?!\d)/iu;
const IPV4_CANDIDATE_RE = /(?<![0-9]|\d\.)(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?![0-9]|\.\d)/gu;
const BRACKETED_IPV6_CANDIDATE_RE = /\[([0-9a-fA-F:.]+)(?:%[0-9A-Za-z_.-]+)?\](?::\d{1,5})?/gu;
const UNBRACKETED_IPV6_CANDIDATE_RE =
  /(?<![0-9A-Za-z:])([0-9a-fA-F:]*:[0-9a-fA-F:.]*:[0-9a-fA-F:.]*)(?:%[0-9A-Za-z_.-]+)?:?(?![0-9A-Za-z:])/gu;

const INTERNAL_IP_BLOCKLIST = (() => {
  const list = new BlockList();
  const internalIpv4Subnets: ReadonlyArray<readonly [string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
  ];
  for (const [net, prefix] of internalIpv4Subnets) {
    list.addSubnet(net, prefix, 'ipv4');
    list.addSubnet(`::ffff:${net}`, 96 + prefix, 'ipv6');
  }
  list.addAddress('::', 'ipv6');
  list.addAddress('::1', 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  list.addSubnet('fec0::', 10, 'ipv6');
  return list;
})();

function isInternalIpv4Literal(candidate: string): boolean {
  return isIPv4(candidate) && INTERNAL_IP_BLOCKLIST.check(candidate, 'ipv4');
}

function isInternalIpv6Literal(candidate: string): boolean {
  return isIPv6(candidate) && INTERNAL_IP_BLOCKLIST.check(candidate, 'ipv6');
}

function containsInternalIpAddress(text: string): boolean {
  if (text.includes('.')) {
    for (const match of text.matchAll(IPV4_CANDIDATE_RE)) {
      if (match[1] && isInternalIpv4Literal(match[1])) return true;
    }
  }
  if (!text.includes(':')) return false;
  for (const match of text.matchAll(BRACKETED_IPV6_CANDIDATE_RE)) {
    if (match[1] && isInternalIpv6Literal(match[1])) return true;
  }
  for (const match of text.matchAll(UNBRACKETED_IPV6_CANDIDATE_RE)) {
    const rawToken = match[1];
    if (!rawToken) continue;
    const token = rawToken.replace(/\.+$/u, '');
    if (isInternalIpv6Literal(token)) return true;
    const withoutColon = token.endsWith(':') ? token.slice(0, -1) : token;
    if (withoutColon !== token && isInternalIpv6Literal(withoutColon)) return true;
    const withoutPort = token.replace(/:\d{1,5}$/u, '');
    if (withoutPort !== token && isInternalIpv6Literal(withoutPort)) return true;
  }
  return false;
}

function hasLowLevelNetworkDiagnostics(text: string): boolean {
  return LOW_LEVEL_NETWORK_DIAG_RE.test(text) || containsInternalIpAddress(text);
}
const HTML_BODY_RE = /^\s*(?:<!doctype\s+html\b|<html\b)|<(?:html|head|body|title)\b[^>]*>/iu;
/** 覆盖 product/status_code 注册的全部 10 位业务码前缀（101/110/111/140/150/507，按非数字边界识别以覆盖下划线拼接如 RPC_1406010011）及显式 status_code=/[...] 标记。 */
const INTERNAL_TEN_DIGIT_CODE_RE =
  /(?:^|(?<!\d))(?:1(?:01|10|11|40|50)|507)\d{7}(?!\d)|(?:status_code\s*=\s*-?[1-9]\d{9}(?!\d))|\[\s*[1-9]\d{9}\s*\]:?/iu;
const TEN_OR_MORE_DIGIT_INTEGER_STRING_RE = /^-?[1-9]\d{9,}$/u;
const HTTP_STATUS_IN_MESSAGE_RE = /\bHTTP\s+(\d{3})\b/iu;

/**
 * Extracts an HTTP status code (100–599) from an `ArchonServerAdapter` error:
 * prefers a valid integer `error.httpStatus` in `[100, 599]`, falling back to
 * an `HTTP <3-digit>` token in `error.message` (ignoring non-HTTP numbers or
 * out-of-range `httpStatus` values such as `0`).
 */
export function readHttpStatusFromAdapterError(
  error: unknown,
  fallbackMessage?: string,
): number | undefined {
  if (error !== null && typeof error === 'object') {
    const direct = (error as { readonly httpStatus?: unknown }).httpStatus;
    if (
      typeof direct === 'number' &&
      Number.isInteger(direct) &&
      direct >= 100 &&
      direct <= 599
    ) {
      return direct;
    }
  }
  const candidate = error instanceof Error ? error.message : fallbackMessage;
  if (typeof candidate !== 'string') return undefined;
  const match = HTTP_STATUS_IN_MESSAGE_RE.exec(candidate);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return parsed >= 100 && parsed <= 599 ? parsed : undefined;
}

const PUBLIC_COMMUNICATE_DETAIL_KEYS: ReadonlySet<string> = new Set([
  'delivery_mode',
  'turn_id',
  'delivered_message_id',
  'child',
  'target_session_hint',
  'agent_name',
  'stage',
  'retryable',
]);

const PUBLIC_SYMBOLIC_ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u;

export function isInternalTenDigitStatusCode(code: unknown): boolean {
  if (typeof code === 'number') {
    return Number.isInteger(code) && Math.abs(code) >= 1_000_000_000;
  }
  if (typeof code === 'string') {
    return TEN_OR_MORE_DIGIT_INTEGER_STRING_RE.test(code.trim());
  }
  return false;
}

/**
 * Projects a raw RPC `status_code` to a safe public short integer code:
 * parses finite safe integers (numeric or numeric-string), drops `0`, 10-digit
 * internal codes (`|code| >= 1_000_000_000`), and any non-integer / non-scalar value.
 */
export function projectPublicNumericStatusCode(raw: unknown): number | undefined {
  const parsed = parseBaseRespStatusCode(raw);
  if (
    typeof parsed !== 'number' ||
    !Number.isSafeInteger(parsed) ||
    parsed === 0 ||
    Math.abs(parsed) >= 1_000_000_000
  ) {
    return undefined;
  }
  return parsed;
}

/**
 * Projects a raw RPC `error_code` to a safe public symbolic code string:
 * keeps only trimmed identifier-like strings (`^[A-Za-z][A-Za-z0-9_.:-]{0,127}$`)
 * without internal service/route identifiers, dropping numeric strings and non-scalars.
 */
export function projectPublicSymbolicErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !PUBLIC_SYMBOLIC_ERROR_CODE_RE.test(trimmed) ||
    INTERNAL_TEN_DIGIT_CODE_RE.test(trimmed) ||
    RESIDUAL_INTERNAL_IDENTIFIER_RE.test(trimmed) ||
    hasLowLevelNetworkDiagnostics(trimmed) ||
    SYMBOLIC_CODE_HOST_OR_PORT_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/**
 * Projects a `CommunicateResp.error_code` to either a short non-zero safe integer
 * enum (`0 < |code| < 10^9`, such as `2` or `4`) or a valid public symbolic string,
 * dropping 10-digit internal codes and non-scalars.
 */
export function projectPublicCommunicateErrorCode(raw: unknown): number | string | undefined {
  const numeric = projectPublicNumericStatusCode(raw);
  if (numeric !== undefined) {
    return typeof raw === 'string' ? String(numeric) : numeric;
  }
  return projectPublicSymbolicErrorCode(raw);
}

/**
 * 统一的公开业务/服务消息清洗边界：
 * - 在剥离内部服务前缀前后双重过滤空白、网关原始 HTML 错误页、内部传输层连接失败包装与内网 VPC 地址；
 * - 剥离内部微服务名（archon-server / sandbox-control / commerce-facade / archon-biz）、
 *   内部 HTTP/RPC 路由及 status/returned business error/msg= 包装前缀（支持多层嵌套剥离）；
 * - 剥离残留的 10 位内部数值状态码（product/status_code 全段），若剥离后仅剩空壳或仍残留内部服务名/路由/状态码则返回 undefined。
 */
export function sanitizePublicEntitlementDenial<
  T extends {
    denial_code?: number;
    error_code?: string;
    message?: string;
    limit?: number;
    current?: number;
  },
>(denial: T): T & { error_code: string } {
  const hasInvalidOrInternalDenialCode =
    denial.denial_code !== undefined &&
    (isInternalTenDigitStatusCode(denial.denial_code) ||
      (denial.denial_code !== 0 && projectPublicNumericStatusCode(denial.denial_code) === undefined));
  const cleanSymbolicCode = projectPublicSymbolicErrorCode(denial.error_code);
  const hasInternalErrorCode =
    isInternalTenDigitStatusCode(denial.error_code) ||
    (denial.error_code !== undefined && cleanSymbolicCode === undefined);
  const cleanMessage =
    denial.message !== undefined ? sanitizePublicFailureMessage(denial.message) : undefined;
  const copy = { ...denial };
  if (denial.message !== undefined) {
    if (cleanMessage !== undefined) copy.message = cleanMessage;
    else delete copy.message;
  }
  if (hasInvalidOrInternalDenialCode) {
    delete copy.denial_code;
  }
  const hasCompleteQuota =
    copy.limit !== undefined &&
    copy.current !== undefined &&
    (copy.denial_code === undefined || copy.denial_code === 1);
  if (hasInternalErrorCode || hasInvalidOrInternalDenialCode) {
    copy.error_code = ENTITLEMENT_DENIED_PROTOCOL_KEY;
  } else if (cleanSymbolicCode !== undefined) {
    copy.error_code = cleanSymbolicCode;
  } else {
    copy.error_code = hasCompleteQuota ? 'LIMIT_EXCEEDED' : ENTITLEMENT_DENIED_PROTOCOL_KEY;
  }
  return copy as T & { error_code: string };
}

export function sanitizePublicServiceMessage(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let stripped = raw.trim();
  if (
    !stripped ||
    HTML_BODY_RE.test(stripped) ||
    INTERNAL_TRANSPORT_PREFIX_RE.test(stripped) ||
    hasLowLevelNetworkDiagnostics(stripped)
  ) {
    return undefined;
  }
  while (INTERNAL_SERVICE_PREFIX_RE.test(stripped)) {
    if (INTERNAL_TRANSPORT_PREFIX_RE.test(stripped)) return undefined;
    stripped = stripped.replace(INTERNAL_SERVICE_PREFIX_RE, '').trim();
    if (!stripped || HTML_BODY_RE.test(stripped) || hasLowLevelNetworkDiagnostics(stripped)) {
      return undefined;
    }
  }
  if (INTERNAL_TEN_DIGIT_CODE_RE.test(stripped)) {
    stripped = stripped
      .replace(/\(\s*(?:status_code\s*=\s*)?-?[1-9]\d{9}\s*\)/giu, '')
      .replace(/\[\s*-?[1-9]\d{9}\s*\]:?\s*/gu, '')
      .replace(
        /(?:[:,，：\-–—]\s*)?(?:(?:status_code\s*=\s*-?[1-9]\d{9}(?!\d))|(?:(?<!\d)(?:1(?:01|10|11|40|50)|507)\d{7}(?!\d)))/giu,
        '',
      )
      .trim();
  }
  if (
    !stripped ||
    HTML_BODY_RE.test(stripped) ||
    hasLowLevelNetworkDiagnostics(stripped) ||
    INTERNAL_TEN_DIGIT_CODE_RE.test(stripped) ||
    RESIDUAL_INTERNAL_IDENTIFIER_RE.test(stripped)
  ) {
    return undefined;
  }
  return stripped;
}

const PUBLIC_COMMUNICATE_OPAQUE_ID_KEYS: ReadonlySet<string> = new Set([
  'turn_id',
  'delivered_message_id',
  'child',
  'target_session_hint',
]);
const OPAQUE_COMMUNICATE_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/u;
const BARE_PRODUCT_STATUS_CODE_RE = /^-?(?:1(?:01|10|11|40|50)|507)\d{7}$/u;

export function isOpaqueCommunicateIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    OPAQUE_COMMUNICATE_ID_RE.test(value) &&
    !BARE_PRODUCT_STATUS_CODE_RE.test(value) &&
    !RESIDUAL_INTERNAL_IDENTIFIER_RE.test(value) &&
    !hasLowLevelNetworkDiagnostics(value)
  );
}

function isAllowedPublicCommunicateString(key: string, value: string): boolean {
  if (PUBLIC_COMMUNICATE_OPAQUE_ID_KEYS.has(key)) {
    return isOpaqueCommunicateIdentifier(value);
  }
  return value.length > 0 && sanitizePublicServiceMessage(value) === value;
}

const KNOWN_TARGET_IDENTIFIER_KEYS = [
  'session_id',
  'parent_session_id',
  'task_id',
  'project',
  'to',
  'from',
] as const;

export function pickKnownTargetExtra(record: unknown): Record<string, unknown> {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return {};
  const source = record as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of KNOWN_TARGET_IDENTIFIER_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) {
      picked[key] = value.trim();
    }
  }
  return picked;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function shouldProtectKnownIdentifier(id: unknown): id is string {
  if (!isOpaqueCommunicateIdentifier(id) || !/[A-Za-z]/u.test(id)) {
    return false;
  }
  if (sanitizePublicServiceMessage(id) === id) {
    return false;
  }
  const digitNeutralized = id.replace(/\d{10}/gu, '0');
  return sanitizePublicServiceMessage(digitNeutralized) === digitNeutralized;
}

export function extractOpaqueCommunicateDetailIdentifiers(
  cleanDetailsJson: string | undefined,
): string[] {
  if (!cleanDetailsJson) return [];
  try {
    const parsed = JSON.parse(cleanDetailsJson) as Record<string, unknown>;
    const ids: string[] = [];
    for (const key of PUBLIC_COMMUNICATE_OPAQUE_ID_KEYS) {
      const value = parsed[key];
      if (isOpaqueCommunicateIdentifier(value) && !ids.includes(value)) {
        ids.push(value);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function extractKnownTargetIdentifiers(extra: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const key of KNOWN_TARGET_IDENTIFIER_KEYS) {
    const candidate = extra[key];
    if (shouldProtectKnownIdentifier(candidate) && !ids.includes(candidate)) {
      ids.push(candidate);
    }
  }
  if (typeof extra.details_json === 'string') {
    for (const candidate of extractOpaqueCommunicateDetailIdentifiers(
      projectPublicCommunicateDetailsJson(extra.details_json),
    )) {
      if (shouldProtectKnownIdentifier(candidate) && !ids.includes(candidate)) {
        ids.push(candidate);
      }
    }
  }
  return ids;
}

export function withProtectedKnownIdentifiers(
  raw: string | undefined,
  knownIds: unknown,
  transform: (masked: string | undefined) => string | undefined,
): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) {
    return transform(raw);
  }
  const candidates = Array.isArray(knownIds) ? knownIds : [knownIds];
  const validIds = candidates
    .filter(shouldProtectKnownIdentifier)
    .sort((a, b) => b.length - a.length);
  if (validIds.length === 0) {
    return transform(raw);
  }
  let masked = raw;
  const applied: Array<readonly [string, string]> = [];
  for (let i = 0; i < validIds.length; i++) {
    const id = validIds[i];
    if (!id) continue;
    const pattern = new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(id)}(?![A-Za-z0-9_/-])`, 'gu');
    if (!pattern.test(masked)) continue;
    const placeholder = `__MAVIS_KNOWN_ID_${String(i)}__`;
    masked = masked.replace(pattern, placeholder);
    applied.push([placeholder, id]);
  }
  if (applied.length === 0) {
    return transform(raw);
  }
  let sanitized = transform(masked);
  if (!sanitized) return undefined;
  for (const [placeholder, id] of applied) {
    sanitized = sanitized.split(placeholder).join(id);
  }
  return sanitized;
}

/**
 * 投影 CommunicateResp.details_json 为公开安全字段白名单（保留子会话 ID、turn_id、投递模式与重试标记，
 * 丢弃服务端写入 details_json.detail 的原始 rootCause 内部错误与未知内部字段）。
 */
export function projectPublicCommunicateDetailsJson(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const projected: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!PUBLIC_COMMUNICATE_DETAIL_KEYS.has(key)) continue;
      if (typeof value === 'boolean') {
        projected[key] = value;
      } else if (typeof value === 'number' && !isInternalTenDigitStatusCode(value)) {
        projected[key] = value;
      } else if (typeof value === 'string' && isAllowedPublicCommunicateString(key, value)) {
        projected[key] = value;
      }
    }
    return Object.keys(projected).length > 0 ? JSON.stringify(projected) : undefined;
  } catch {
    return undefined;
  }
}

const SUCCESS_STATUS_MSGS: ReadonlySet<string> = new Set(['', 'ok', 'success']);
const EXPLICIT_TIMED_OUT_MARKER_RE =
  /\b(?:timed\s+out|gateway\s+time-?out|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b/iu;
const ANCHORED_TIMEOUT_PHRASE_RE =
  /^(?:(?:upstream|cloud|publish|space|website)\s+)?(?:request|gateway|service|connection|read|write|db|database|query|rpc)\s+time-?out\.?$/iu;
const CALLER_ABORT_MARKER_RE =
  /\b(?:caller\s+aborted(?:\s+the\s+request)?|user\s+aborted(?:\s+a\s+request)?|signal\s+is\s+aborted|ABORT_ERR|ERR_ABORTED)\b/iu;
const ANCHORED_REQUEST_ABORT_PHRASE_RE =
  /^(?:(?:(?:space|publish|website)\s+)?request\s+was\s+aborted|(?:(?:the|this)\s+)?operation\s+(?:was\s+)?aborted|request\s+aborted\s+by\s+(?:the\s+)?(?:caller|user|client))\.?$/iu;
const LEADING_INTERNAL_SERVICE_ROUTE_RE =
  /^(?:archon[-_]server|sandbox[-_]control|commerce[-_]facade|archon[-_]biz)\s+(?:\/\S+\s+)?/iu;

function stripLeadingInternalDiagnosticEnvelope(trimmed: string): string {
  return trimmed
    .replace(INTERNAL_TRANSPORT_PREFIX_RE, '')
    .replace(INTERNAL_SERVICE_PREFIX_RE, '')
    .replace(LEADING_INTERNAL_SERVICE_ROUTE_RE, '')
    .trim();
}

/**
 * 统一的公开失败原因提取：清洗内部服务/路由/10 位码并在清洗前后过滤 `'ok'` / `'success'` 等成功占位词。
 */
export function sanitizePublicFailureMessage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || SUCCESS_STATUS_MSGS.has(trimmed.toLowerCase())) return undefined;
  const clean = sanitizePublicServiceMessage(trimmed);
  if (!clean || SUCCESS_STATUS_MSGS.has(clean.toLowerCase())) return undefined;
  return clean;
}

export function isSanitizedRpcTimeout(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (EXPLICIT_TIMED_OUT_MARKER_RE.test(trimmed)) return true;
  return ANCHORED_TIMEOUT_PHRASE_RE.test(stripLeadingInternalDiagnosticEnvelope(trimmed));
}

export function isSanitizedRpcAbort(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (CALLER_ABORT_MARKER_RE.test(trimmed)) return true;
  return ANCHORED_REQUEST_ABORT_PHRASE_RE.test(stripLeadingInternalDiagnosticEnvelope(trimmed));
}

export function resolvePublicServiceFailureMessage(
  raw: unknown,
  options: {
    defaultFallback?: string;
    timeoutFallback?: string;
    abortFallback?: string;
  } = {},
): string {
  const clean = sanitizePublicFailureMessage(raw);
  if (clean) return clean;
  if (isSanitizedRpcAbort(raw)) {
    return options.abortFallback ?? 'Request was aborted.';
  }
  if (isSanitizedRpcTimeout(raw)) {
    return options.timeoutFallback ?? 'Service request timed out.';
  }
  return options.defaultFallback ?? 'Service request failed.';
}

export function resolveCommunicateFailureMessage(input: {
  readonly respOk: boolean | undefined;
  readonly respMessage: string | undefined;
  readonly baseFailure: InspectedBaseRespFailure | undefined;
  readonly knownIds: readonly string[];
  readonly defaultFallback: string;
  readonly unconfirmedFallback?: string;
  readonly timeoutFallback: string;
  readonly abortFallback?: string;
}): string {
  const {
    respOk,
    respMessage,
    baseFailure,
    knownIds,
    defaultFallback,
    unconfirmedFallback,
    timeoutFallback,
    abortFallback,
  } = input;
  const candidates =
    respOk === true
      ? [baseFailure?.baseResp.status_msg]
      : [respMessage, baseFailure?.baseResp.status_msg];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const clean = withProtectedKnownIdentifiers(raw, knownIds, sanitizePublicFailureMessage);
    if (clean) return clean;
  }
  for (const raw of candidates) {
    if (isSanitizedRpcAbort(raw)) {
      return abortFallback ?? 'Request was aborted.';
    }
    if (isSanitizedRpcTimeout(raw)) {
      return timeoutFallback;
    }
  }
  return respOk === true ? (unconfirmedFallback ?? defaultFallback) : defaultFallback;
}

/**
 * Shared failure projection for direct cloud RPC tools (`web_fetch`, `secret`, `memory_*`):
 * - Uses `inspectBaseRespFailure` to detect non-zero/malformed `status_code` and authoritative `verdict` headers;
 * - Marks `ToolResult` with `business` or `safety_block` via `classifyArchonRejectionReason` before dropping internal 10-digit codes;
 * - Preserves neutral timeout wording (`<fallbackPrefix> timed out`) when internal transport timeout diagnostics were scrubbed.
 */
export function buildDirectRpcFailureToolResult(input: {
  readonly toolName: string;
  readonly inspected: InspectedBaseRespFailure;
  readonly defaultFallback: string;
  readonly timeoutFallback: string;
  readonly extraDetails?: Record<string, unknown>;
}): ToolResult {
  const { toolName, inspected, defaultFallback, timeoutFallback, extraDetails } = input;
  const parsedCode = parseBaseRespStatusCode(inspected.baseResp.status_code);
  const numericCode = typeof parsedCode === 'number' ? parsedCode : undefined;
  const publicCode = projectPublicNumericStatusCode(inspected.baseResp.status_code);
  const message = resolvePublicServiceFailureMessage(inspected.baseResp.status_msg, {
    defaultFallback,
    timeoutFallback,
  });
  const result: ToolResult = {
    tool_name: toolName,
    text: message,
    content: [{ type: 'text', text: message }],
    details: {
      ok: false,
      ...extraDetails,
      ...(publicCode !== undefined ? { status_code: publicCode } : {}),
    },
  };
  const rejection = classifyArchonRejectionReason(inspected.verdict, numericCode);
  return rejection ? markToolRejection(result, rejection) : result;
}

export function archonBusinessFailure(
  command: string,
  baseResp: { status_code?: unknown; status_msg?: unknown } | undefined,
  path: string,
  verdict: ArchonResultVerdict | undefined = readArchonResponseVerdict(baseResp),
  extra: Record<string, unknown> = {},
): DofldFailure {
  const parsedCode = parseBaseRespStatusCode(baseResp?.status_code);
  const numericCode = typeof parsedCode === 'number' ? parsedCode : undefined;
  const knownIds = extractKnownTargetIdentifiers(extra);
  const rawStatusMsg =
    typeof baseResp?.status_msg === 'string' ? baseResp.status_msg : undefined;
  const publicMessage =
    rawStatusMsg !== undefined
      ? (withProtectedKnownIdentifiers(rawStatusMsg, knownIds, (masked) =>
          resolvePublicServiceFailureMessage(masked),
        ) ?? 'Service request failed.')
      : resolvePublicServiceFailureMessage(baseResp?.status_msg);
  const out = failure(command, 'archon_server', publicMessage, {
    ...extra,
    ...(numericCode !== undefined ? { status_code: numericCode } : {}),
    path,
  });
  if (verdict === 'error' || (parsedCode === 'invalid' && verdict === undefined)) {
    return markDofldFatalError(out);
  }
  const reason = classifyArchonRejectionReason(verdict, numericCode);
  return reason ? markDofldBusinessRejection(out, reason) : out;
}

/**
 * 统一解析 `base_resp.status_code`：支持数值与整数数字串（含 `"0"` 与 10 位业务码字符串），
 * 对非数字字符串、非有限数值或非标量值显式返回 `'invalid'`，与未提供状态码（`undefined`）区分。
 */
export function parseBaseRespStatusCode(raw: unknown): number | 'invalid' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : 'invalid';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^-?\d+$/u.test(trimmed)) return 'invalid';
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : 'invalid';
  }
  return 'invalid';
}

export interface InspectedBaseRespFailure {
  readonly baseResp: { status_code?: unknown; status_msg?: string };
  readonly verdict: ArchonResultVerdict | undefined;
}

/**
 * 检查 RPC 响应是否携带失败信号：
 * - 无 `base_resp` 且无服务端失败 `verdict` → 成功（返回 `undefined`）；
 * - `status_code` 为非零数值/数字串或非法值 `'invalid'` → 失败；
 * - `status_code` 缺失/空白但服务端权威判定头为 `'error'` / `'biz_reject'` → 失败；
 * - `status_code` 缺失/空白且 `strictMissingCode` 为 `true`（写类 RPC 显式返回了不完整 `base_resp`）
 *   或携带非空非成功 `status_msg` → 失败（未带判定头时记为 `'invalid'` 平台/协议错误）。
 */
export function inspectBaseRespFailure(
  response: unknown,
  options: { fallbackVerdict?: ArchonResultVerdict; strictMissingCode?: boolean } = {},
): InspectedBaseRespFailure | undefined {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    return undefined;
  }
  const rawBaseResp = (response as { base_resp?: unknown }).base_resp;
  if (
    rawBaseResp !== undefined &&
    (rawBaseResp === null || typeof rawBaseResp !== 'object' || Array.isArray(rawBaseResp))
  ) {
    const verdict = readArchonResponseVerdict(response) ?? options.fallbackVerdict;
    return {
      baseResp: { status_code: verdict === undefined ? 'invalid' : undefined },
      verdict,
    };
  }
  const hasBaseResp = rawBaseResp !== undefined;
  const verdict =
    readArchonResponseVerdict(response) ??
    (hasBaseResp ? readArchonResponseVerdict(rawBaseResp) : undefined) ??
    options.fallbackVerdict;
  if (!hasBaseResp) {
    return verdict ? { baseResp: {}, verdict } : undefined;
  }
  const record = rawBaseResp as { status_code?: unknown; status_msg?: unknown };
  const parsedCode = parseBaseRespStatusCode(record.status_code);
  const rawStatusMsg = record.status_msg;
  const hasInvalidStatusMsgType =
    rawStatusMsg !== undefined && rawStatusMsg !== null && typeof rawStatusMsg !== 'string';
  const statusMsg = typeof rawStatusMsg === 'string' ? rawStatusMsg : undefined;
  if (parsedCode === 0) {
    return verdict
      ? { baseResp: { status_code: 0, ...(statusMsg ? { status_msg: statusMsg } : {}) }, verdict }
      : undefined;
  }
  if (parsedCode !== undefined) {
    return {
      baseResp: {
        status_code: record.status_code,
        ...(statusMsg !== undefined ? { status_msg: statusMsg } : {}),
      },
      verdict,
    };
  }
  const hasErrorMsg =
    hasInvalidStatusMsgType ||
    (statusMsg !== undefined && !SUCCESS_STATUS_MSGS.has(statusMsg.trim().toLowerCase()));
  if (verdict !== undefined || options.strictMissingCode === true || hasErrorMsg) {
    return {
      baseResp: {
        status_code: verdict === undefined ? 'invalid' : undefined,
        ...(statusMsg !== undefined ? { status_msg: statusMsg } : {}),
      },
      verdict,
    };
  }
  return undefined;
}

export function normalizeUnhandledDofldOutput(
  output: DofldOutput,
  path = '',
  fallbackVerdict?: ArchonResultVerdict,
  extra: Record<string, unknown> = {},
): DofldOutput {
  if (!output.ok) return output;
  const inspected = inspectBaseRespFailure(output.response, { fallbackVerdict });
  if (!inspected) return output;
  return archonBusinessFailure(output.command, inspected.baseResp, path, inspected.verdict, extra);
}

/**
 * 把 DofldOutput 包成对外安全的 ToolResult：
 * - 先在原始 DofldOutput 上完成拒绝原因分类（business / safety_block / validation）；
 * - 再统一将 `text`、`content` 与 `details.output` 投影为脱敏公开结构（`archon_server` → `service`，
 *   剥离内部 `path` 与 `status_code`，清洗 `error.message`），使发往模型及持久化到会话事件的
 *   `tool_call_result_data` 均不携带内部路由或 10 位业务码；
 * - 仅在含非纯原型对象时才做一次 JSON 往返归一化，避免普通结果重复序列化。
 */
function containsNonPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsNonPlainObject);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return true;
  return Object.values(value as Record<string, unknown>).some(containsNonPlainObject);
}

function sanitizeOutputForModel(output: DofldOutput): DofldOutput {
  if (output.ok) return output;
  const { kind, path: _path, status_code: _statusCode, message, ...restError } = output.error;
  const knownIds = extractKnownTargetIdentifiers(restError);
  const cleanMessage =
    kind === 'archon_server' || kind === 'service'
      ? (withProtectedKnownIdentifiers(message, knownIds, (masked) =>
          resolvePublicServiceFailureMessage(masked),
        ) ?? 'Service request failed.')
      : message;
  return {
    ok: false,
    command: output.command,
    error: {
      kind: kind === 'archon_server' ? 'service' : kind,
      message: cleanMessage,
      ...restError,
    },
  };
}

function classifyDofldErrorKind(output: DofldFailure): ToolErrorKind {
  const err = output.error;
  const structured = classifyStructuredCommandErrorKind(err);
  if (structured !== undefined) return structured;
  if (isSanitizedRpcAbort(err.message)) return 'abort';
  if (isSanitizedRpcTimeout(err.message)) return 'timeout';
  return 'error';
}

export function toToolResult(
  output: DofldOutput,
  toolName: string = MavisBaseToolDef.name,
): ToolResult {
  const normalizedOutput = normalizeUnhandledDofldOutput(output);
  const rejectionReason = !normalizedOutput.ok
    ? classifyDofldRejection(normalizedOutput)
    : undefined;
  const projected = sanitizeOutputForModel(normalizedOutput);
  const publicOutput = containsNonPlainObject(projected)
    ? (JSON.parse(JSON.stringify(projected)) as DofldOutput)
    : projected;
  const text = JSON.stringify(publicOutput, null, 2);
  const result: ToolResult = {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details: { command: normalizedOutput.command, output: publicOutput },
    ...(publicOutput.ok ? {} : { isError: true }),
  };
  if (!publicOutput.ok) {
    markToolErrorKind(result, classifyDofldErrorKind(publicOutput));
  }
  if (rejectionReason) {
    markToolRejection(result, rejectionReason);
  }
  return result;
}

function classifyDofldRejection(
  output: DofldFailure,
): 'validation' | 'business' | 'safety_block' | undefined {
  if (output.error.kind === 'validation') return 'validation';
  if (output.error.kind === 'workspace') return 'business';
  if (output.error.kind !== 'archon_server') return undefined;

  const decision = dofldRejectionDecisions.get(output);
  if (decision === 'fatal') return undefined;
  if (decision) return decision;
  if (output.error.error_code === ENTITLEMENT_DENIED_PROTOCOL_KEY) return 'business';
  return classifyArchonRejectionReason(undefined, output.error.status_code);
}

export function isDofldFatalError(output: DofldFailure): boolean {
  return dofldRejectionDecisions.get(output) === 'fatal';
}

/**
 * 前置查询（如 ListAgent / GetProject / ListProjects / GetSession / GetCronTask）遇到非零
 * `base_resp.status_code` 时抛出的统一业务错误，保留服务端 `WeakMap` 权威判定并由统一入口转换为 `DofldFailure`。
 */
export class ArchonRpcBusinessError extends Error {
  constructor(
    readonly baseResp: { status_code?: unknown; status_msg?: string },
    readonly path: string,
    readonly response?: unknown,
    readonly verdict?: ArchonResultVerdict,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(baseResp.status_msg ?? 'Service request failed.');
    this.name = 'ArchonRpcBusinessError';
  }

  withExtra(extra: Record<string, unknown>): ArchonRpcBusinessError {
    return new ArchonRpcBusinessError(this.baseResp, this.path, this.response, this.verdict, {
      ...this.extra,
      ...extra,
    });
  }

  toFailure(command: string): DofldFailure {
    return archonBusinessFailure(
      command,
      this.baseResp,
      this.path,
      this.verdict ?? readArchonResponseVerdict(this.response) ?? readArchonResponseVerdict(this.baseResp),
      this.extra,
    );
  }
}

const commandErrorExtras = new WeakMap<object, Record<string, unknown>>();

export function markCommandErrorExtra<T>(error: T, extra: Record<string, unknown>): T {
  if (error !== null && typeof error === 'object' && Object.keys(extra).length > 0) {
    const existing = commandErrorExtras.get(error);
    commandErrorExtras.set(error, existing ? { ...existing, ...extra } : { ...extra });
  }
  return error;
}

function readCommandErrorExtra(error: unknown): Record<string, unknown> {
  return error !== null && typeof error === 'object'
    ? (commandErrorExtras.get(error) ?? {})
    : {};
}

export function assertArchonRpcOk(
  response: unknown,
  path: string,
  options: { strictMissingCode?: boolean; extra?: Record<string, unknown> } = {},
): void {
  const inspected = inspectBaseRespFailure(response, options);
  if (!inspected) return;
  throw new ArchonRpcBusinessError(
    inspected.baseResp,
    path,
    response,
    inspected.verdict,
    options.extra,
  );
}

/**
 * Shared detail-query (`GetSession` / `GetCronTask`) entity & not-found resolver:
 * - Honors authoritative `verdict === 'error'` first via `archonBusinessFailure`;
 * - For the endpoint's expected `notFoundCode`, preserves `extra` (such as `session_id` / `task_id`),
 *   uses a sanitized non-placeholder `status_msg` when present, or falls back to `notFoundMessage`;
 * - Rejects any other `base_resp` failure via `archonBusinessFailure` (preserving `extra`);
 * - Returns a clean not-found business failure when the entity is absent, or `success(command, response)`.
 */
export function resolveArchonDetailLookup<T extends object>(input: {
  readonly command: string;
  readonly response: T & { base_resp?: { status_code?: unknown; status_msg?: unknown } };
  readonly entity: unknown;
  readonly notFoundCode: number;
  readonly notFoundMessage: string;
  readonly path: string;
  readonly extra: Record<string, unknown>;
}): DofldOutput {
  const { command, response, entity, notFoundCode, notFoundMessage, path, extra } = input;
  const inspected = inspectBaseRespFailure(response);
  if (inspected) {
    const parsedCode = parseBaseRespStatusCode(inspected.baseResp.status_code);
    if (inspected.verdict !== 'error' && parsedCode === notFoundCode && !entity) {
      const knownIds = extractKnownTargetIdentifiers(extra);
      const rawStatusMsg =
        typeof inspected.baseResp.status_msg === 'string'
          ? inspected.baseResp.status_msg
          : undefined;
      const publicMsg =
        (rawStatusMsg !== undefined
          ? withProtectedKnownIdentifiers(rawStatusMsg, knownIds, sanitizePublicFailureMessage)
          : sanitizePublicFailureMessage(inspected.baseResp.status_msg)) ?? notFoundMessage;
      return archonBusinessFailure(
        command,
        { status_code: notFoundCode, status_msg: publicMsg },
        path,
        inspected.verdict,
        extra,
      );
    }
    return archonBusinessFailure(command, inspected.baseResp, path, inspected.verdict, extra);
  }
  if (!entity) {
    return markDofldBusinessRejection(
      failure(command, 'archon_server', notFoundMessage, { ...extra, path }),
      'business',
    );
  }
  return success(command, response);
}

/**
 * Caller 抛出的任意 Error → DofldFailure。`AbortError` 单独识别为 `unknown` +
 * 标记 aborted,方便 LLM 知道是 turn-level cancel 而非 archon-server 拒绝。
 */
function isCommandAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (error !== null && typeof error === 'object') {
    if ((error as { readonly requestAborted?: unknown }).requestAborted === true) return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true;
    if (isSanitizedRpcAbort(error.message)) return true;
  }
  return false;
}

function isCommandTimeoutError(error: unknown): boolean {
  if (error !== null && typeof error === 'object') {
    if ((error as { readonly requestTimedOut?: unknown }).requestTimedOut === true) return true;
    const httpStatus = readHttpStatusFromAdapterError(error);
    if (httpStatus === 408 || httpStatus === 504) return true;
    if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) return false;
  }
  return error instanceof Error && isSanitizedRpcTimeout(error.message);
}

export function errorToFailure(
  command: string,
  error: unknown,
  signal?: AbortSignal,
  extra: Record<string, unknown> = {},
): DofldFailure {
  const mergedExtra = { ...readCommandErrorExtra(error), ...extra };
  if (error instanceof ArchonRpcBusinessError) {
    return Object.keys(mergedExtra).length > 0
      ? error.withExtra(mergedExtra).toFailure(command)
      : error.toFailure(command);
  }
  if (error instanceof LocalMavisCronValidationError) {
    return failure(command, 'validation', error.message, {
      ...mergedExtra,
      error_code: error.code,
    });
  }
  if (isCommandAbortError(error, signal)) {
    return failure(command, 'unknown', 'aborted', { ...mergedExtra, aborted: true });
  }
  if (isCommandTimeoutError(error)) {
    return failure(command, 'unknown', 'MAVIS_COMMAND_TIMED_OUT: Mavis command timed out.', {
      ...mergedExtra,
      error_code: 'MAVIS_COMMAND_TIMED_OUT',
    });
  }
  return failure(command, 'unknown', 'MAVIS_COMMAND_FAILED: Mavis command failed.', {
    ...mergedExtra,
    error_code: 'MAVIS_COMMAND_FAILED',
  });
}

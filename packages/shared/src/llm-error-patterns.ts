/**
 * Pattern catalogs, provider status-code tables, and pure string/transport
 * predicates used by `llm-error-classifier.ts`.
 *
 * Kept in a dedicated internal module so `llm-error-classifier.ts` focuses on
 * normalization, signal aggregation, and protocol/retry decision logic while
 * staying comfortably within the repository source-file size limit.
 */

import { byokProviderErrorDetail } from './byok-error-attribution.js';
import {
  ACCOUNT_ON_HOLD_ERROR_CODE,
  USER_SEND_RESTRICTED_ERROR_CODE,
} from './platform-error-codes.js';

/**
 * Model-side safety classifier decline. Providers surface it in their own wording; the remaining
 * text is provider-controlled and must not feed status/network heuristics.
 *
 * - Anthropic Messages ends the stream with `stop_reason: "refusal"`.
 * - OpenAI Chat Completions declines the prompt in its safety layer before the model runs. It
 *   reports `invalid_prompt` as the error code, and gateways that flatten the body into prose keep
 *   the usage-policy sentence. Resending the identical prompt is rejected again, so this must not
 *   be retried either.
 * - Reseller proxies in front of a Messages-API provider decline on their own usage-policy check
 *   and report `content_policy_rejected`, wrapping it in prose such as `<model> refused this
 *   request (safety filter: …)` or `blocked by <vendor>'s usage policy check`. The decline depends
 *   on the prompt alone, so switching models does not get past it and retrying is pointless. Prose
 *   that only says a request was refused stays unclassified; a policy marker has to accompany it.
 */
const PROVIDER_REFUSAL_MESSAGE_RES = [
  /\bstop_reason:\s*refusal\b/i,
  /\bflagged as potentially violating our usage policy\b/i,
  /["'](?:code|type)["']\s*:\s*["'](?:invalid_prompt|content_policy_violation)["']/i,
  /^(?:(?:\[Error\]|Error:)\s*)?(?:[45]\d\d[: ]\s*)?(?:invalid_prompt|content_policy_violation)(?:\s*:|\s*$)/i,
  /\bcontent_policy_rejected\b/i,
  /\brefused this request\b[\s\S]{0,200}?\b(?:safety|policy|moderation|content[_ ]?filter)\b/i,
  /\bblocked by\b[\s\S]{0,80}?\busage policy\b/i,
  /\bProvider (?:stopped with|finish_reason):\s*(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION)\b/i,
  /\bPrompt blocked by provider:\s*(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|IMAGE_SAFETY|MODEL_ARMOR|JAILBREAK|OTHER|BLOCKED_REASON_UNSPECIFIED)\b/i,
] as const;

/** True when an LLM error message reports a provider safety refusal; it must not be retried. */
export function isLLMProviderRefusalMessage(message: string | undefined): boolean {
  if (typeof message !== 'string') return false;
  // BYOK attribution names a user-chosen provider id, which is not an error signal.
  const detail = byokProviderErrorDetail(message);
  return (
    detail !== undefined && PROVIDER_REFUSAL_MESSAGE_RES.some((pattern) => pattern.test(detail))
  );
}

/**
 * pi-ai's Messages stream completeness guards for a provider stream truncated
 * before completing the protocol (`without message_start`, `before message_stop`,
 * or `without stop_reason`). The diagnostics after them are event counts and
 * timings, so they must never feed the numeric status/code heuristics.
 */
const INCOMPLETE_STREAM_GUARD_MESSAGE_RE =
  /\bstream ended (?:without (?:stop_reason|message_start)|before message_stop)\b/;

export function isLLMIncompleteStreamMessage(message: string | undefined): boolean {
  return typeof message === 'string' && INCOMPLETE_STREAM_GUARD_MESSAGE_RE.test(message);
}

/**
 * Gemini deterministic tool-call / thought-signature finish reasons emitted by
 * `consumeGoogleStream` (`Provider stopped with: <REASON> (<finishMessage>)`).
 * `finishMessage` quotes model-generated tool arguments or schema errors (e.g.
 * `timeout parameter must be positive`, `port 429`), so it must not feed
 * transport or numeric status heuristics.
 */
const GOOGLE_DETERMINISTIC_TOOL_STOP_RE =
  /\bProvider (?:stopped with|finish_reason):\s*(?:MALFORMED_FUNCTION_CALL|MISSING_THOUGHT_SIGNATURE|UNEXPECTED_TOOL_CALL|TOO_MANY_TOOL_CALLS)\b/i;

export function isLLMGoogleDeterministicToolStopMessage(message: string | undefined): boolean {
  if (typeof message !== 'string') return false;
  const detail = byokProviderErrorDetail(message);
  return detail !== undefined && GOOGLE_DETERMINISTIC_TOOL_STOP_RE.test(detail);
}

/**
 * Gemini transient malformed-response finish reason (`Provider stopped with:
 * MALFORMED_RESPONSE (<finishMessage>)`). Its parenthesized diagnostic text may
 * carry byte offsets or JSON snippets (e.g. `offset 1008`, `{"code":402}`), so
 * it is isolated before free-form quota/status/rejection heuristics run.
 */
const GOOGLE_MALFORMED_RESPONSE_MESSAGE_RE =
  /\bProvider (?:stopped with|finish_reason):\s*MALFORMED_RESPONSE\b/i;

export function isLLMGoogleMalformedResponseMessage(message: string | undefined): boolean {
  if (typeof message !== 'string') return false;
  const detail = byokProviderErrorDetail(message);
  return detail !== undefined && GOOGLE_MALFORMED_RESPONSE_MESSAGE_RE.test(detail);
}

export const SAFE_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_ABORTED',
  'ERR_CONNECTION_FAILED',
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_NETWORK_CHANGED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_NAME_RESOLUTION_FAILED',
  'ERR_DNS_SERVER_FAILURE',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE',
  'ERR_HTTP2_PROTOCOL_ERROR',
  'ERR_HTTP2_STREAM_ERROR',
  'ERR_HTTP2_PING_FAILED',
  'ERR_HTTP2_SERVER_REFUSED_STREAM',
  'ERR_HTTP2_STREAM_CLOSED',
  'ERR_HTTP2_RST_STREAM_NO_ERROR_RECEIVED',
  'ERR_HTTP2_FLOW_CONTROL_ERROR',
  'ERR_HTTP2_FRAME_SIZE_ERROR',
  'ERR_HTTP2_COMPRESSION_ERROR',
  'ERR_INCOMPLETE_HTTP2_HEADERS',
  'ERR_QUIC_PROTOCOL_ERROR',
  'ERR_QUIC_HANDSHAKE_FAILED',
  'ERR_QUIC_GOAWAY_REQUEST_CAN_BE_RETRIED',
  'ERR_INCOMPLETE_CHUNKED_ENCODING',
  'ERR_EMPTY_RESPONSE',
  'ERR_RESPONSE_HEADERS_TRUNCATED',
  'ERR_CONTENT_LENGTH_MISMATCH',
  'NGHTTP2_INTERNAL_ERROR',
  'NGHTTP2_REFUSED_STREAM',
  'NGHTTP2_CANCEL',
  // Retry this record-integrity failure, not arbitrary TLS/certificate errors.
  'ERR_SSL_BAD_RECORD_MAC_ALERT',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_DNS_TIMED_OUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export const CONNECTION_ERROR_MESSAGE_RE = /Connection error\.?/i;
export const ABORT_MESSAGE_RE = /\babort(?:ed|ing)?\b/i;
export const TRANSIENT_TIMEOUT_MESSAGE_RE =
  /\b(?:timed?\s*out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNABORTED|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b/i;
export const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL|fetch failed|network(?:_error)?)\b/i;
const SAFE_TRANSPORT_NETWORK_MESSAGE_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL|fetch failed)\b/i;
export const CHROMIUM_NETWORK_MESSAGE_RE =
  /\bnet::ERR_(?:CONNECTION_(?:RESET|CLOSED|REFUSED|ABORTED|FAILED)|SOCKET_NOT_CONNECTED|NETWORK_IO_SUSPENDED|NETWORK_CHANGED|NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)|DNS_SERVER_FAILURE|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|(?:PROXY|TUNNEL|SOCKS)_CONNECTION_FAILED|SOCKS_CONNECTION_HOST_UNREACHABLE|HTTP2_(?:(?:PROTOCOL|STREAM|FLOW_CONTROL|FRAME_SIZE|COMPRESSION)_ERROR|PING_FAILED|SERVER_REFUSED_STREAM|STREAM_CLOSED|RST_STREAM_NO_ERROR_RECEIVED)|INCOMPLETE_HTTP2_HEADERS|QUIC_(?:PROTOCOL_ERROR|HANDSHAKE_FAILED|GOAWAY_REQUEST_CAN_BE_RETRIED)|INCOMPLETE_CHUNKED_ENCODING|EMPTY_RESPONSE|RESPONSE_HEADERS_TRUNCATED|CONTENT_LENGTH_MISMATCH|SSL_BAD_RECORD_MAC_ALERT)\b/i;
export const CHROMIUM_TIMEOUT_MESSAGE_RE = /\bnet::ERR_(?:(?:CONNECTION_|DNS_)?TIMED_OUT)\b/i;
// Stable transport codes and premature-EOF diagnostics emitted by providers and HTTP/2 stacks.
// Do not treat bare "terminated" or arbitrary "closed" as network failures.
export const STREAM_DISCONNECT_MESSAGE_RE =
  /\b(?:UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|socket hang up|NGHTTP2_(?:INTERNAL_ERROR|REFUSED_STREAM|CANCEL)|HTTP2(?:StreamReset|RefusedStream))\b|\bstream ended without any message events\b|\bStream ended without (?:a finish reason|finish_reason)\b|\bstream closed before a (?:finish_reason|terminal response event)\b|\bCodex stream ended before terminal completion event\b|\bWebSocket stream closed before response\.completed\b|\bhttp2 request did not get a response\b|\bupstream connect error or disconnect\/reset before headers\b|\bother side closed\b|\bunexpected end of file\b|\bProvider finish_reason:\s*network_error\b/i;
export const LLM_OVERLOADED_KEYWORD_RE =
  /cluster\s+overload|\boverloaded_error\b|\bserver_is_overloaded\b|\boverloaded\b/i;
export const LLM_TRANSIENT_SERVER_ERROR_TYPE_RE =
  /["'](?:type|code)["']\s*:\s*["'](?:api_error|server_error|internal_error|internal_server_error|service_unavailable|slow_down)["']|\b(?:ServiceUnavailableException|InternalServerException|ModelStreamErrorException)\b/i;

/**
 * Provider rejected the request for carrying too many images, e.g.
 * `Too many images in request: 31 > 30` (#425) or Hunyuan's
 * `InvalidParameter.ImageCountLimitExceededError`. Re-sending the same history
 * always fails again, so this is never a transient condition.
 */
export const LLM_IMAGE_LIMIT_MESSAGE_RE =
  /\btoo many images\b|\b(?:max|maximum) (?:number of |of \d+ )?images\b|\bnumber of images\b[^.]{0,40}\bexceed|\bimages? (?:count |limit )?exceed(?:s|ed)?\b|\bat most \d+ images?\b|\bImageCountLimitExceeded/i;

/** True when an LLM error message reports that the request carried too many images. */
export function isLLMImageLimitMessage(message: string | undefined): boolean {
  return typeof message === 'string' && LLM_IMAGE_LIMIT_MESSAGE_RE.test(message);
}

/**
 * MiniMax's rejection of one image or video block it cannot or will not take
 * (`invalid params` / `invalid param`, code 2013), in the gateway's own words:
 * - its decoder failed and it names nothing: `invalid params, 400 (2013)` for a
 *   video (a sample table pointing past the file, no video track, no
 *   keyframe), `invalid params, 410 (2013)` for an image with a 2px edge;
 * - the bytes are not readable media: `invalid param: invalid video content: run
 *   ffprobe: exit status 1 (2013)`, `invalid image content: decode image config:
 *   ... (2013)`;
 * - the format is not allowed: `invalid param: video format ".webm" not allowed
 *   (2013)`, `image format ".bmp" not allowed (2013)`;
 * - the block breaks a rule: `invalid params, messages[0]'s content[0] video's
 *   duration is bigger than 1800 seconds, please check your input (2013)`,
 *   `... image's aspect ratio exceeds 200:1 ...`.
 * The same media is rejected on every resend; the request goes through without
 * it. Context overflow (`context window exceeds limit (2013)`) names no media and
 * a media count limit is read by {@link parseLLMMediaCountLimitMessage}.
 */
export const LLM_MEDIA_CONTENT_REJECTION_MESSAGE_RES: readonly RegExp[] = [
  /\binvalid params?,\s*\d{3}\s*\(2013\)/i,
  /\binvalid params?\b[^()]{0,300}?\b(?:video|image)(?:'s|s)?\b[^()]{0,300}?\(2013\)/i,
];

/** MiniMax: `invalid params, the num of video is larger than the limit:  20 (2013)`. */
export const LLM_MEDIA_COUNT_LIMIT_MESSAGE_RE =
  /\bthe num of (video|image)s? is larger than the limit:\s*(\d+)/i;

/** The media count MiniMax said one request may carry, when it rejected one for carrying more. */
export function parseLLMMediaCountLimitMessage(
  message: string | undefined,
): { readonly media: 'image' | 'video'; readonly limit: number } | undefined {
  if (typeof message !== 'string') return undefined;
  const match = LLM_MEDIA_COUNT_LIMIT_MESSAGE_RE.exec(message);
  if (!match?.[1] || !match[2]) return undefined;
  const limit = Number(match[2]);
  if (!Number.isSafeInteger(limit) || limit < 0) return undefined;
  return { media: match[1].toLowerCase() === 'image' ? 'image' : 'video', limit };
}

/** Common provider error type for a request the provider will never accept as sent. */
export const LLM_INVALID_REQUEST_MESSAGE_RE = /\binvalid_request_error\b/i;

/**
 * Classify a flattened error message (no structured HTTP status available, as
 * in UI layers) as a deterministic request rejection. `invalid_request` also
 * requires a visible 400 so transient errors that merely mention the type stay
 * unclassified.
 */
export function classifyLLMRequestRejectionMessage(
  message: string | undefined,
): 'image_limit' | 'invalid_request' | undefined {
  if (typeof message !== 'string' || !message) return undefined;
  if (LLM_IMAGE_LIMIT_MESSAGE_RE.test(message)) return 'image_limit';
  if (LLM_INVALID_REQUEST_MESSAGE_RE.test(message) && /\b400\b/u.test(message)) {
    return 'invalid_request';
  }
  return undefined;
}

/**
 * Gateway rejection of the request shape itself, reported inside a 5xx: e.g.
 * `500 upstream error (invalid_argument): There is an issue with this request,
 * please try a different model.` Gemini's deterministic tool-call finish reasons
 * are handled via `isLLMGoogleDeterministicToolStopMessage` so BYOK provider IDs
 * are unwrapped first.
 */
export const LLM_INVALID_ARGUMENT_MESSAGE_RE =
  /\binvalid_argument\b|\bthere is an issue with this request\b/i;

/**
 * The request is over a provider or client size limit: HTTP 413 bodies
 * (`request_too_large`, "Request Entity Too Large", "Payload Too Large"), the
 * local pre-send check (`Request body too large: N bytes exceeds client limit`),
 * gateway rewrites (AWSB's "Input is too long."), a 413 a gateway reports inside
 * another status, a body length limit (http-body's `length limit exceeded`;
 * axum answers `Failed to buffer the request body: length limit exceeded` with a
 * 400 when the limit error reaches it wrapped), each provider's own body, field
 * or attachment limit below, and per-image size or dimension limits. The same
 * request is rejected again on every resend; fewer or smaller images may fit.
 */
export const LLM_REQUEST_TOO_LARGE_MESSAGE_RES: readonly RegExp[] = [
  // OpenRouter reports the same limits as `payload_too_large` / `image_too_large`.
  /\brequest_too_large\b|\bREQUEST_BODY_TOO_LARGE\b|\bpayload_too_large\b|\bimage_too_large\b/i,
  /\brequest entity too large\b|\bpayload too large\b/i,
  /\binput is too long\b/i,
  /\b(?:request|body)(?: body)? (?:is )?too large\b/i,
  /\bexceeds? (?:the )?max(?:imum)? (?:allowed )?(?:request |body |payload )?size\b/i,
  /\blength limit exceeded\b/i,
  // Gemini API / Vertex AI: `Request payload size exceeds the limit: 20971520 bytes.`
  /\brequest payload size exceeds the limit\b/i,
  // Tencent Cloud API (Hunyuan): `RequestSizeLimitExceeded`, `Your current request size exceed max 10485760B`.
  /\bRequestSizeLimitExceeded\b|\brequest size exceeds? max\b/i,
  // Kimi: `total message size 5943865 exceeds limit 2097152`.
  /\btotal message size \d+ exceeds limit\b/i,
  // OpenAI per-field limit on message content (not the `user` field):
  // `Invalid 'messages[1].content': string too long. Expected a string with maximum length ...`.
  /\binvalid '(?:messages|input)\b[^']*': string too long\b/i,
  /\bimages? (?:exceeds?|is too large|too large)\b/i,
  /\bimage dimensions? exceeds?\b/i,
  // DashScope (Qwen-VL): `Exceeded limit on max bytes per data-uri item : 10485760`, `Multimodal file size is too large`.
  /\bexceeded limit on max bytes per data-uri item\b|\bmultimodal file size is too large\b/i,
  // Azure OpenAI: `The image size must be greater than zero and cannot exceed 20971520 bytes.`;
  // OpenAI: `You uploaded an unsupported image. Please make sure your image is below 20 MB in size`.
  /\bimage size must be greater than zero and cannot exceed\b|\bimage is below \d+ ?MB\b/i,
  // Messages API: `A maximum of \d+ PDF pages may be provided.`
  /\bmaximum of \d+ PDF pages\b/i,
];

/**
 * The prompt is over the model context window, in each provider's wording.
 * Kept to unambiguous shapes: bare provider codes (MiniMax 2013, Zhipu 1261 and
 * 1210) are generic invalid-params codes and are not read on their own.
 */
const LLM_CONTEXT_OVERFLOW_MESSAGE_RES: readonly RegExp[] = [
  // Messages API: `prompt is too long: N tokens > M maximum`, `input length and `max_tokens` exceed context limit: ...`.
  /\bprompt is too long\b|\bexceeds? (?:the )?context limit\b/i,
  // MiniMax: `invalid params, context window exceeds limit (2013)`.
  /\bcontext window exceeds limit\b/i,
  // OpenAI: `Your input exceeds the context window of this model`, `Input tokens exceed the configured limit of 272000 tokens`.
  /\bexceeds the context window\b|\binput tokens exceed the configured limit\b/i,
  // OpenAI / DeepSeek / OpenRouter: `This model's maximum context length is N tokens`.
  /\bmaximum context length\b|\bmodel'?s maximum context limit\b/i,
  // Bedrock: `Input is too long for requested model.`; Bedrock Mantle: `prompt tokens (N) exceed model maximum (M)`.
  /\binput is too long for requested model\b|\bprompt tokens \(\d+\) exceed model maximum\b/i,
  /\bcontext[_ ]length[_ ]exceeded\b|\bmodel_context_window_exceeded\b/i,
  // Gemini API: `The input token count (N) exceeds the maximum number of tokens allowed (M).`;
  // Vertex AI: `Unable to submit request because the input token count is N but model only supports up to M.`
  /\bexceeds the maximum number of tokens allowed\b|\binput token count is \d+ but model only supports up to\b/i,
  // Kimi: `Your request exceeded model token limit: N`, `k3-256k supports only 256K context.`, `model max length exceeded`.
  /\bexceeded model token limit\b|\bsupports only \d+k context\b|\bmodel max length exceeded\b/i,
  // Zhipu / Z.AI: `Prompt exceeds max length` and `Prompt 超长` (1261), Coding Plan
  // `tokens in request more than max tokens allowed` (1210).
  /\bprompt exceeds max(?:imum)? length\b|prompt\s*超长|\btokens in request more than max tokens allowed\b/i,
  // DashScope (Qwen): `Range of input length should be [1, N]`, `Total message token length exceed model limit`.
  /\brange of input length should be\b|\btotal message token length exceeds? model limit\b/i,
  // Together: `is longer than the model's context length`; llama.cpp: `exceeds the available context size`.
  /\bis longer than the model'?s context length\b|\bexceeds the available context size\b/i,
];

/**
 * True when an LLM error message reports a prompt over the model context
 * window. Request media recovery and the checkpoint candidate ladder read it
 * next to Pi's `isContextOverflow`, whose patterns miss several providers.
 */
export function isLLMContextOverflowMessage(message: string | undefined): boolean {
  return (
    typeof message === 'string' &&
    LLM_CONTEXT_OVERFLOW_MESSAGE_RES.some((pattern) => pattern.test(message))
  );
}

export const MINIMAX_TOKEN_PLAN_LIMIT_CODE = 2056;
const LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODES = [MINIMAX_TOKEN_PLAN_LIMIT_CODE, 2067] as const;
const LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_SET = new Set<number>(
  LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODES,
);
export const LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_RE = /\b(?:2056|2067)\b/u;
// MiniMax "请求处理超时，请稍后重试 (2066)": the provider gave up on the request
// server-side. It is a transient timeout, but its text has no English timeout
// keyword, so recognise the provider code itself.
export const LLM_TIMEOUT_UPSTREAM_STATUS_CODE = 2066;
export const LLM_TIMEOUT_UPSTREAM_STATUS_CODE_RE = /\b2066\b/u;

/**
 * 上游「输出分片间隔超时」：网关把 provider 的 715 包装成 `1000 unknown error,715`
 * 后再映射为 50113，文本里没有英文 timeout 关键字。只认这两种 known shape，
 * 不用裸 `\b715\b`——耗时、计数或其他错误码里出现的 715 不构成临时证据。
 * 该 signal 只供「已输出后的断流恢复」判断使用，不参与通用 retry/metric 分类，
 * 因此不会改变 cloud-runtime 等既有路径的行为。
 */
export const LLM_STREAM_INTERVAL_TIMEOUT_MESSAGE_RE =
  /\bunknown error,\s*715\b|\boutput chunk interval timeout\b/i;

/**
 * 传输层「连接中途被关闭」的 typed code：undici 在 socket 被断开时给的是
 * `UND_ERR_SOCKET`，而正文只有 `terminated`，没有任何可用的英文关键字。
 * 只按 typed code 精确识别，不做裸 `terminated` 之类的宽泛匹配；
 * 该 signal 只供「已输出后的断流恢复」判定使用，不参与通用 retry/metric 分类，
 * 因此不会改变 cloud-runtime 等既有路径的行为。
 */
export const LLM_STREAM_SOCKET_CLOSED_CODES: ReadonlySet<string> = new Set(['UND_ERR_SOCKET']);

export function isLLMUsageLimitUpstreamStatusCode(statusCode: number | undefined): boolean {
  return statusCode !== undefined && LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_SET.has(statusCode);
}

export const LLM_ERROR_STATUS_CODES = {
  /** USAGE_LIMIT_EXCEEDED — quota 满 / 用量到顶 */
  USAGE_LIMIT_EXCEEDED: 42212,
  /** LLM_CREDITS_EXHAUSTED — provider 报余额耗尽 / HTTP 402 */
  LLM_CREDITS_EXHAUSTED: 50110,
  /** daemon LLM_RATE_LIMITED — HTTP 429 */
  LLM_RATE_LIMITED: 50111,
  /** daemon LLM_AUTH_ERROR — HTTP 401/403 */
  LLM_AUTH_ERROR: 50112,
  /** daemon LLM_UPSTREAM_ERROR — generic 4xx/5xx fallback */
  LLM_UPSTREAM_ERROR: 50113,
  /** daemon LLM_MIGRATION_ERROR — OP migration path failed */
  LLM_MIGRATION_ERROR: 50114,
  /** daemon LLM_TPM_RATE_LIMITED — provider TPM/RPM short-term throttling */
  LLM_TPM_RATE_LIMITED: 50150,
  /** LLM_CLUSTER_OVERLOADED — HTTP 529 */
  LLM_CLUSTER_OVERLOADED: 50151,
} as const;
export type LLMErrorStatusCode =
  (typeof LLM_ERROR_STATUS_CODES)[keyof typeof LLM_ERROR_STATUS_CODES];

// Backward-compatible name for UI typed-match imports.
export const LLM_ERROR_CODES = LLM_ERROR_STATUS_CODES;

/**
 * 分类器能给出的错误码：模型错误码，加上 biz-gateway 模型代理写进 `errorCode` 的平台业务拒绝。
 * 桌面端本地会话请求平台模型时，这类拒绝沿模型调用失败的链路上来，只有这里能读到。
 */
export type ClassifiedErrorStatusCode =
  | LLMErrorStatusCode
  | typeof USER_SEND_RESTRICTED_ERROR_CODE
  | typeof ACCOUNT_ON_HOLD_ERROR_CODE;

export function isClassifiedErrorStatusCode(code: number): code is ClassifiedErrorStatusCode {
  return (
    code === USER_SEND_RESTRICTED_ERROR_CODE ||
    code === ACCOUNT_ON_HOLD_ERROR_CODE ||
    (Object.values(LLM_ERROR_CODES) as number[]).includes(code)
  );
}

export const LLM_TPM_RATE_LIMIT_MESSAGE_CODES = [2045, 2046, 2047, 1039, 1041] as const;

const LLM_TPM_RATE_LIMIT_MESSAGE_CODE_RE = /\b(?:2045|2046|2047|1039|1041)\b/u;

export function isLLMTpmRateLimitMessage(message: string | undefined): boolean {
  return message !== undefined && LLM_TPM_RATE_LIMIT_MESSAGE_CODE_RE.test(message);
}

/**
 * 上游 MiniMax / OpenAI 风格 provider 的 status_code → daemon ErrorCode 映射。
 * 数值跟 daemon `local-proxy-handler.ts::UPSTREAM_CODE_MAP` 同源。
 */
/** MiniMax Open Platform provider message codes indicating exhausted balance (e.g. `insufficient balance (1008)`). */
export const MINIMAX_INSUFFICIENT_BALANCE_CODE = 1008;
export const MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES = [
  MINIMAX_INSUFFICIENT_BALANCE_CODE,
] as const;

export const MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODE_SET = new Set<number>(
  MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES,
);

export const UPSTREAM_STATUS_CODE_MAP: Record<number, LLMErrorStatusCode> = {
  // MiniMax internal status: 余额不足 → 50110
  1400010161: LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED,
  // MiniMax internal status: 用量超限 → 42212
  [MINIMAX_TOKEN_PLAN_LIMIT_CODE]: LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
  // Token Plan 已达限且积分自动消耗关闭 → 42212
  2067: LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
};

function upstreamStatusCodesForTarget(target: LLMErrorStatusCode): string[] {
  return Object.entries(UPSTREAM_STATUS_CODE_MAP)
    .filter(([, mapped]) => mapped === target)
    .map(([code]) => code);
}

const MINIMAX_CREDITS_UPSTREAM_CODES = upstreamStatusCodesForTarget(
  LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED,
);
const MINIMAX_USAGE_LIMIT_UPSTREAM_CODES = upstreamStatusCodesForTarget(
  LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED,
);
export const LLM_CREDITS_EXHAUSTED_NUMERIC_CODE_RE = new RegExp(
  `\\b(?:${[...MINIMAX_CREDITS_UPSTREAM_CODES, ...MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES].join('|')})\\b`,
  'u',
);

const MINIMAX_CREDITS_EXHAUSTED_GATEWAY_RE = new RegExp(
  [
    MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES.length > 0
      ? `\\binsufficient\\s+balance\\s*\\(\\s*(?:${MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES.join('|')})\\s*\\)`
      : null,
    MINIMAX_CREDITS_UPSTREAM_CODES.length > 0
      ? `["']?status_code["']?\\s*:\\s*(?:${MINIMAX_CREDITS_UPSTREAM_CODES.join('|')})\\b`
      : null,
  ]
    .filter(Boolean)
    .join('|'),
  'i',
);

const MINIMAX_USAGE_LIMIT_GATEWAY_RE =
  MINIMAX_USAGE_LIMIT_UPSTREAM_CODES.length > 0
    ? new RegExp(
        `(?:(?:用量上限|\\busage[_ ]limit\\b|\\bToken\\s+Plan\\b)[\\s\\S]*\\(\\s*(?:${MINIMAX_USAGE_LIMIT_UPSTREAM_CODES.join('|')})\\s*\\)|["']?status_code["']?\\s*:\\s*(?:${MINIMAX_USAGE_LIMIT_UPSTREAM_CODES.join('|')})\\b)`,
        'iu',
      )
    : null;

/**
 * Narrow, anchored matcher for recovering platform 42212 / 50110 codes on Cloud
 * frontend surfaces when `archon-server` omits `error_code`.
 *
 * Intentionally stricter than {@link classifyQuotaSignalFromMessage}: daemon-side
 * classification already knows the active LLM provider, whereas frontend status
 * recovery requires an explicit MiniMax Open Platform business code (derived from
 * `UPSTREAM_STATUS_CODE_MAP` / `MINIMAX_CREDITS_EXHAUSTED_PROVIDER_MESSAGE_CODES`)
 * so generic third-party HTTP 402 or tool errors are never misclassified as platform
 * quota exhaustion.
 */
export function inferMiniMaxGatewayQuotaErrorCode(
  error: string | undefined,
): LLMErrorStatusCode | undefined {
  const raw = error?.trim();
  if (!raw) return undefined;
  if (MINIMAX_CREDITS_EXHAUSTED_GATEWAY_RE.test(raw)) {
    return LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED;
  }
  if (MINIMAX_USAGE_LIMIT_GATEWAY_RE?.test(raw)) {
    return LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED;
  }
  return undefined;
}

/**
 * HTTP status → daemon ErrorCode fallback(当无 typed errorCode / upstream
 * status_code 命中时)。
 */
export function mapUpstreamHttpError(httpStatus: number): LLMErrorStatusCode | undefined {
  if (httpStatus === 402) return LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED;
  if (httpStatus === 429) return LLM_ERROR_CODES.LLM_RATE_LIMITED;
  if (httpStatus === 529) return LLM_ERROR_CODES.LLM_CLUSTER_OVERLOADED;
  if (httpStatus === 401 || httpStatus === 403) return LLM_ERROR_CODES.LLM_AUTH_ERROR;
  if (httpStatus >= 400) return LLM_ERROR_CODES.LLM_UPSTREAM_ERROR;
  return undefined;
}

export function isLLMHttpTimeoutSignal(err: unknown, message: string): boolean {
  if (isLLMTransportTimeoutSignal(message)) {
    return true;
  }

  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    (typeof candidate.name === 'string' &&
      /\b(?:TimeoutError|ConnectTimeoutError|HeadersTimeoutError|BodyTimeoutError)\b/i.test(
        candidate.name,
      )) ||
    (typeof candidate.code === 'string' && isLLMTransportTimeoutCode(candidate.code))
  );
}

export function isLLMTransportTimeoutCode(code: string): boolean {
  return /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNABORTED|ERR_(?:CONNECTION_|DNS_)?TIMED_OUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b/u.test(
    code,
  );
}

export function isLLMTransportTimeoutSignal(message: string): boolean {
  return TRANSIENT_TIMEOUT_MESSAGE_RE.test(message) || CHROMIUM_TIMEOUT_MESSAGE_RE.test(message);
}

export function isLLMTransportNetworkSignal(message: string): boolean {
  return (
    CONNECTION_ERROR_MESSAGE_RE.test(message) ||
    STREAM_DISCONNECT_MESSAGE_RE.test(message) ||
    isLLMGoogleMalformedResponseMessage(message) ||
    CHROMIUM_NETWORK_MESSAGE_RE.test(message) ||
    SAFE_TRANSPORT_NETWORK_MESSAGE_RE.test(message)
  );
}

export function isLLMTransportNetworkCode(code: string | undefined): boolean {
  return code !== undefined && SAFE_NETWORK_CODES.has(code) && !isLLMTransportTimeoutCode(code);
}

export function classifyQuotaSignalFromMessage(
  message: string,
): { status_code: LLMErrorStatusCode; message: string } | null {
  if (
    LLM_CREDITS_EXHAUSTED_NUMERIC_CODE_RE.test(message) ||
    /credits?\s+exhausted/i.test(message) ||
    /insufficient\s+balance/i.test(message)
  ) {
    return { status_code: LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED, message };
  }

  if (
    LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_RE.test(message) ||
    /usage\s+limit\s+exceeded/i.test(message) ||
    /package\s+quota\s+has\s+reached(?:\s+its)?\s+limit/i.test(message)
  ) {
    return { status_code: LLM_ERROR_CODES.USAGE_LIMIT_EXCEEDED, message };
  }

  if (/\bhibernation\b/i.test(message)) {
    return { status_code: LLM_ERROR_CODES.LLM_CREDITS_EXHAUSTED, message };
  }

  if (/requests?\s+(?:are\s+)?too\s+frequent/i.test(message)) {
    return { status_code: LLM_ERROR_CODES.LLM_RATE_LIMITED, message };
  }

  return null;
}

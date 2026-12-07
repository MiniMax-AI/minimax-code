import { LLM_ERROR_REASONS, type LLMErrorSignal } from '@mavis/shared/llm-error-classifier';
import { PROVIDER_ERROR_SUMMARY_VOCABULARY } from '@mavis/shared/logging/provider-error-summary';

/**
 * Provider errors that echo synthetic secrets, for the property that no part
 * of a provider error text reaches a log line or the context inspector's
 * history. Each secret is placed where a gateway could echo it; the cases
 * also carry every reproduction from the review rounds of the provider error
 * summary.
 */
export const SYNTHETIC_SECRETS = [
  'sk-SYNTHETICSECRET0123456789',
  'SYNTHETIC_PRIVATE_PROMPT',
  'SYNTHETIC_PASSWORD',
  // Shaped like an error code: upper case with underscores, or lower snake case.
  'SYNTHETIC_SECRET_CODE',
  'synthetic_lower_secret',
  'synthetic-secret.gateway.invalid',
  'UND_ERR_SYNTHETIC_SECRET',
  'SYNTHETICREQUESTSECRET0001',
] as const;

const LONG_ID = 'A'.repeat(65_500);
const PAST_SCAN_LIMIT = 'x'.repeat(70_000);

function byok(detail: string, fields: Record<string, unknown> = {}): string {
  return `BYOK upstream error: ${JSON.stringify({
    errorCode: 50113,
    message: `BYOK provider custom_provider:synthetic-secret.gateway.invalid upstream error: ${detail}`,
    errorSource: 'byok_upstream',
    errorDetail: detail,
    errorProviderId: 'custom_provider:synthetic-secret.gateway.invalid',
    ...fields,
  })}`;
}

const TRANSPORT_TEXT =
  'ECONNRESET ECONNREFUSED ECONNABORTED ETIMEDOUT ENOTFOUND EAI_AGAIN EPIPE EHOSTUNREACH ENETUNREACH EPROTO UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT UND_ERR_SOCKET UND_ERR_CLOSED UND_ERR_ABORTED fetch failed socket hang up other side closed network error';
const WIDE_CODES = [
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'overloaded_error',
  'context_length_exceeded',
  'missing_required_parameter',
];

/**
 * Envelopes nested through `errorDetail` to the deepest level read, every
 * envelope field filled, all transport codes in the message: its summary
 * outgrows the length limit, so `fields` is trimmed.
 */
function wideEnvelope(depth = 0): Record<string, unknown> {
  const value = `${SYNTHETIC_SECRETS.join(' ')}${depth < 3 ? '' : ` ${'x'.repeat(1_000)}`}`;
  const fields = {
    type: WIDE_CODES[(depth * 2) % 8],
    code: WIDE_CODES[(depth * 2 + 1) % 8],
    message: `${value} ${TRANSPORT_TEXT}`,
    ...Object.fromEntries(
      [
        'param',
        'errorProviderId',
        'errorSource',
        'request_id',
        'requestId',
        'error_code',
        'error_type',
        'status',
        'errorCode',
      ].map((key) => [key, value]),
    ),
  };
  return {
    ...(depth < 3 ? { errorDetail: `422 ${JSON.stringify(wideEnvelope(depth + 1))}` } : {}),
    ...fields,
    error: { ...fields },
  };
}

export const TRIMMED_SUMMARY_CASE = 'summary trimmed to its length limit';

/** `[case name, provider error text]`. */
export const PROVIDER_ERROR_ECHO_CASES: readonly (readonly [string, string])[] = [
  // Round 1: echoed input and credential, as JSON and as plain text.
  [
    'JSON validation error echoing input and password',
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0: bad value SYNTHETIC_PRIVATE_PROMPT","input":"SYNTHETIC_PRIVATE_PROMPT","password":"SYNTHETIC_PASSWORD"}} (request id: SYNTHETICREQUESTSECRET0001)',
  ],
  [
    'BYOK envelope around an echoing upstream JSON',
    byok(
      '422 {"error":{"code":"bad_input","input":"SYNTHETIC_PRIVATE_PROMPT","password":"SYNTHETIC_PASSWORD"}}',
    ),
  ],
  [
    'plain-text gateway echo',
    '500 upstream error (invalid_argument): rejected prompt SYNTHETIC_PRIVATE_PROMPT with password=SYNTHETIC_PASSWORD',
  ],
  // Round 2: codes inside an echoed input; credentials the inspector stored.
  [
    'codes nested in an echoed input',
    '400 {"error":{"type":"invalid_request_error","input":{"type":"SYNTHETIC_PRIVATE_PROMPT","code":"SYNTHETIC_PASSWORD"}}}',
  ],
  ['JSON password', '400 {"error":{"type":"invalid_request_error","password":"SYNTHETIC_PASSWORD"}}'],
  ['plain-text password', '400 invalid credentials: password=SYNTHETIC_PASSWORD'],
  // Round 3: values at envelope paths, gateway codes anywhere, request ids, transport codes.
  ['gateway code inside an echoed input', '400 {"error":{"input":"error (SYNTHETIC_PASSWORD)"}}'],
  ['host name as an error source', '400 {"error":{"errorSource":"synthetic-secret.gateway.invalid"}}'],
  ['credential as an error code', '400 {"error":{"code":"sk-SYNTHETICSECRET0123456789"}}'],
  ['array root', '400 [{"code":"SYNTHETIC_PASSWORD","type":"SYNTHETIC_SECRET_CODE"}]'],
  [
    'nested errorDetail',
    byok(
      '422 {"error":{"code":"SYNTHETIC_SECRET_CODE","type":"synthetic_lower_secret","input":"error (SYNTHETIC_PASSWORD)"}}',
    ),
  ],
  [
    'gateway code in errorDetail',
    byok('500 upstream error (synthetic_lower_secret): request_id=SYNTHETICREQUESTSECRET0001'),
  ],
  ['invalid JSON with a gateway code', '400 {"error": error (SYNTHETIC_PASSWORD) and more'],
  ['request id inside an echoed input', '400 {"error":{"input":"request_id=SYNTHETICREQUESTSECRET0001"}}'],
  [
    'text cut past the scan limit',
    `400 {"error":{"input":"request_id=SYNTHETICREQUESTSECRET0001 error (SYNTHETIC_SECRET_CODE) ${PAST_SCAN_LIMIT} UND_ERR_SYNTHETIC_SECRET sk-SYNTHETICSECRET0123456789"}}`,
  ],
  ['over-long request id', `400 rejected (request id: ${LONG_ID})`],
  ['credential shaped as a transport code', '400 {"error":{"password":"UND_ERR_SYNTHETIC_PASSWORD"}}'],
  // The remaining positions of the property.
  [
    'top-level fields',
    '{"type":"SYNTHETIC_SECRET_CODE","code":"sk-SYNTHETICSECRET0123456789","status":"synthetic-secret.gateway.invalid","errorCode":"synthetic_lower_secret"}',
  ],
  [
    'error fields',
    '400 {"error":{"type":"SYNTHETIC_SECRET_CODE","code":"synthetic_lower_secret","status":"UND_ERR_SYNTHETIC_SECRET","message":"SYNTHETIC_PRIVATE_PROMPT"}}',
  ],
  [
    'array members inside the error',
    '400 {"error":{"type":"invalid_request_error","details":[{"code":"SYNTHETIC_SECRET_CODE"},"sk-SYNTHETICSECRET0123456789"]}}',
  ],
  ['parenthesized gateway code', '500 upstream error (synthetic_lower_secret): SYNTHETIC_PRIVATE_PROMPT'],
  [
    'gateway prefix naming a host',
    'BYOK provider custom_provider:synthetic-secret.gateway.invalid upstream error: 500 upstream error (SYNTHETIC_SECRET_CODE): x',
  ],
  [
    'secrets as JSON field names',
    '400 {"SYNTHETIC_SECRET_CODE":1,"error":{"SYNTHETIC_PASSWORD":"x","sk-SYNTHETICSECRET0123456789":{"synthetic_lower_secret":true}},"synthetic-secret.gateway.invalid":[]}',
  ],
  [TRIMMED_SUMMARY_CASE, `400 ${JSON.stringify(wideEnvelope())}`],
];

/** The longest a serialized error summary may be. */
export const MAX_SERIALIZED_SUMMARY_CHARS = 2_000;

const SIGNALS: ReadonlySet<LLMErrorSignal> = new Set<LLMErrorSignal>([
  'usage_limit',
  'credits_exhausted',
  'tpm_rate_limit',
  'content_filter',
  'refusal',
  'network',
  'empty_response',
  'length',
  'image_limit',
  'invalid_request',
  'invalid_argument',
  'request_too_large',
  'context_overflow',
  'incomplete_stream',
]);
const KINDS: ReadonlySet<string> = new Set(LLM_ERROR_REASONS);
const FIELD_SHAPE_RE = /^(?:(?:string|array|object)\(\d+\)|number|boolean|null|json)$/u;

/**
 * Each value of an error summary outside its fixed vocabulary, as `name:value`.
 * `requestId` must be the one trusted metadata supplied, if any.
 */
export function summaryOutsideVocabulary(
  summary: Record<string, unknown>,
  requestId?: string,
): readonly string[] {
  const outside: string[] = [];
  const within = (name: string, values: unknown, allowed: ReadonlySet<string>) => {
    for (const value of Array.isArray(values) ? values : [values])
      if (typeof value !== 'string' || !allowed.has(value)) outside.push(`${name}:${String(value)}`);
  };
  for (const [name, value] of Object.entries(summary)) {
    if (name === 'chars' || name === 'status') {
      if (!Number.isInteger(value)) outside.push(`${name}:${String(value)}`);
    } else if (name === 'requestId') {
      if (value !== requestId) outside.push(`requestId:${String(value)}`);
    } else if (name === 'kind') within(name, value, KINDS);
    else if (name === 'signals') within(name, value, SIGNALS);
    else if (name === 'codes') within(name, value, PROVIDER_ERROR_SUMMARY_VOCABULARY.codes);
    else if (name === 'transport') within(name, value, PROVIDER_ERROR_SUMMARY_VOCABULARY.transport);
    else if (name === 'fields') outside.push(...fieldsOutsideVocabulary(value));
    else outside.push(`${name}:?`);
  }
  return outside;
}

/** A `fields` entry is `path:shape`: path segments from the vocabulary, a fixed shape. */
function fieldsOutsideVocabulary(fields: unknown): string[] {
  if (!Array.isArray(fields)) return [`fields:${String(fields)}`];
  return fields.flatMap((field) => {
    const [path, shape, ...rest] = String(field).split(':');
    const known =
      rest.length === 0 &&
      FIELD_SHAPE_RE.test(shape ?? '') &&
      (path ?? '').split('.').every((name) => PROVIDER_ERROR_SUMMARY_VOCABULARY.fieldNames.has(name));
    return known ? [] : [`fields:${String(field)}`];
  });
}

/** Every secret, and any run of the over-long request id, absent from `serialized`. */
export function leakedSecrets(serialized: string): readonly string[] {
  return [...SYNTHETIC_SECRETS, LONG_ID.slice(0, 64)].filter((secret) =>
    serialized.includes(secret),
  );
}

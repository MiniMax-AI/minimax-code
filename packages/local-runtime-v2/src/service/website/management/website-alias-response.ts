const WEBSITE_MANAGEMENT_CODES = [
  { code: 0, errorCode: 'OK', message: 'OK' },
  { code: 1, errorCode: 'NOT_FOUND', message: 'Website was not found.' },
  {
    code: 2,
    errorCode: 'WATERMARK_UNSUPPORTED',
    message: 'Website watermark updates are unsupported.',
  },
  { code: 3, errorCode: 'INVALID_ALIAS', message: 'Website alias is invalid.' },
  { code: 4, errorCode: 'ALIAS_CONFLICT', message: 'Website alias is already in use.' },
  { code: 5, errorCode: 'ALIAS_ALREADY_SET', message: 'Website alias is already set.' },
  { code: 6, errorCode: 'SAFETY_WITHDRAWN', message: 'Website was withdrawn for safety review.' },
  { code: 7, errorCode: 'UNPUBLISHED', message: 'Website is unpublished.' },
  { code: 8, errorCode: 'REPUBLISH_UNSUPPORTED', message: 'Website republish is unsupported.' },
  {
    code: 9,
    errorCode: 'TOKEN_PLAN_REQUIRED',
    message: 'A Token Plan is required for this website action.',
  },
  { code: 10, errorCode: 'CONTENT_REJECTED', message: 'Website content was rejected.' },
  {
    code: 11,
    errorCode: 'UPDATE_UNSUPPORTED',
    message: 'Website updates are unsupported.',
  },
  { code: 12, errorCode: 'UPDATE_IN_PROGRESS', message: 'Website update is in progress.' },
  {
    code: 13,
    errorCode: 'PROJECT_SOURCE_REQUIRED',
    message: 'Website project source is required.',
  },
  {
    code: 14,
    errorCode: 'PROJECT_SOURCE_NOT_RETAINED',
    message: 'Website project source is not retained.',
  },
  {
    code: 15,
    errorCode: 'ALIAS_BOUND_TO_SELF',
    message: 'Website alias is already bound to another site you own.',
  },
  {
    code: 16,
    errorCode: 'DOMAIN_REGISTRY_UNAVAILABLE',
    message: 'Website domain registry is unavailable.',
  },
  {
    code: 17,
    errorCode: 'ALIAS_UNBIND_UNSUPPORTED',
    message: 'Website alias unbind is unsupported.',
  },
  {
    code: 18,
    errorCode: 'INVALID_DISPLAY_NAME',
    message: 'Website display name is invalid.',
  },
  {
    code: 19,
    errorCode: 'ENTITLEMENT_LIMIT_EXCEEDED',
    message: "You've reached the website deployment limit for your current plan.",
  },
  {
    code: 20,
    errorCode: 'DOMAIN_LIMIT_EXCEEDED',
    message: 'This website already has the maximum number of domains.',
  },
] as const;

type WebsiteManagementCode = (typeof WEBSITE_MANAGEMENT_CODES)[number]['code'];

const WEBSITE_MANAGEMENT_CODE_BY_CODE: ReadonlyMap<
  WebsiteManagementCode,
  (typeof WEBSITE_MANAGEMENT_CODES)[number]
> = new Map(WEBSITE_MANAGEMENT_CODES.map((entry) => [entry.code, entry]));
const ALIAS_FAIL_CLOSED_CODE: WebsiteManagementCode = 16;
const WEBSITE_ALIAS_BINDING_KEYS = new Set([
  'source',
  'binding_kind',
  'node_id',
  'display_name',
  'display_url',
  'screenshot_url',
  'deployment_status',
  'can_unbind',
]);
const WEBSITE_ALIAS_BINDING_REQUIRED_KEYS = [
  'source',
  'binding_kind',
  'display_name',
  'display_url',
  'deployment_status',
  'can_unbind',
] as const;

export function sanitizeAliasCheckResponse(
  response: Record<string, unknown>,
  currentNodeId: string,
): Record<string, unknown> {
  const aliasResponse = sanitizeAliasResponse(response);
  if (aliasResponse.code !== 0) return aliasResponse;

  switch (response.availability) {
    case 0:
    case 3:
      return { ...aliasResponse, availability: response.availability };
    case 1:
    case 2: {
      const binding = sanitizeWebsiteAliasBinding(
        response.binding,
        response.availability,
        currentNodeId,
      );
      return binding
        ? { ...aliasResponse, availability: response.availability, binding }
        : canonicalAliasFailure(ALIAS_FAIL_CLOSED_CODE);
    }
    default:
      return canonicalAliasFailure(ALIAS_FAIL_CLOSED_CODE);
  }
}

function sanitizeWebsiteAliasBinding(
  value: unknown,
  availability: 1 | 2,
  currentNodeId: string,
): Record<string, unknown> | undefined {
  if (!isWebsiteAliasBindingSummary(value)) return undefined;
  const binding = value as Record<string, unknown>;
  if (availability === 1 && (binding.source !== 1 || binding.node_id !== currentNodeId)) {
    return undefined;
  }
  if (availability === 2 && !Object.hasOwn(binding, 'node_id') && binding.source !== 2) {
    return undefined;
  }

  return {
    source: binding.source,
    binding_kind: binding.binding_kind,
    ...(Object.hasOwn(binding, 'node_id') ? { node_id: binding.node_id } : {}),
    display_name: binding.display_name,
    display_url: binding.display_url,
    ...(Object.hasOwn(binding, 'screenshot_url') ? { screenshot_url: binding.screenshot_url } : {}),
    deployment_status: binding.deployment_status,
    can_unbind: binding.can_unbind,
  };
}

function isWebsiteAliasBindingSummary(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  if (!hasAllowedAliasKeys(binding) || !hasRequiredAliasKeys(binding)) return false;
  return hasValidAliasFields(binding);
}

function hasAllowedAliasKeys(binding: Record<string, unknown>): boolean {
  return !Object.keys(binding).some((key) => !WEBSITE_ALIAS_BINDING_KEYS.has(key));
}

function hasRequiredAliasKeys(binding: Record<string, unknown>): boolean {
  return !WEBSITE_ALIAS_BINDING_REQUIRED_KEYS.some((key) => !Object.hasOwn(binding, key));
}

function isValidDeploymentStatus(value: unknown): boolean {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4;
}

function hasValidOptionalAliasFields(binding: Record<string, unknown>): boolean {
  return (
    (!Object.hasOwn(binding, 'node_id') || isNonEmptyString(binding.node_id)) &&
    (!Object.hasOwn(binding, 'screenshot_url') || typeof binding.screenshot_url === 'string')
  );
}

function hasValidAliasFields(binding: Record<string, unknown>): boolean {
  const validDeploymentStatus = isValidDeploymentStatus(binding.deployment_status);
  const validOptionalFields = hasValidOptionalAliasFields(binding);
  return (
    (binding.source === 1 || binding.source === 2) &&
    (binding.binding_kind === 1 || binding.binding_kind === 2) &&
    isNonEmptyString(binding.display_name) &&
    isNonEmptyString(binding.display_url) &&
    validDeploymentStatus &&
    typeof binding.can_unbind === 'boolean' &&
    validOptionalFields
  );
}

export function sanitizeAliasResponse(response: Record<string, unknown>): Record<string, unknown> {
  if (hasFailedBaseResp(response)) return canonicalAliasFailure(ALIAS_FAIL_CLOSED_CODE);

  const code = readWebsiteManagementCode(response.code);
  if (code === undefined) return canonicalAliasFailure(ALIAS_FAIL_CLOSED_CODE);
  if (code !== 0) return canonicalAliasFailure(code);

  const baseResp = sanitizeSuccessfulAliasBaseResp(response);
  // The updated site state travels with a successful unbind, so the caller can
  // refresh without a second round trip. An unrecognized state is dropped
  // rather than passed through: the response still succeeds, and the caller
  // falls back to re-reading the site.
  const state = sanitizeWebsiteManagementState(response.state);
  return {
    code: 0,
    ...(baseResp ? { base_resp: baseResp } : {}),
    ...(state ? { state } : {}),
  };
}

/** The state fields a client may read; anything else is dropped. */
const WEBSITE_STATE_KEYS = new Set([
  'node_id',
  'default_url',
  'watermark_enabled',
  'watermark_mutable',
  'alias',
  'alias_url',
  'alias_mutable',
  'updated_at',
  'deployment_status',
  'republish_supported',
  'screenshot_url',
  'is_legacy_deployment',
  'display_name',
  'is_custom_domain',
  'domains',
  'domain_limit',
]);

/** The domain entry fields a client may read. */
const WEBSITE_DOMAIN_ENTRY_KEYS = new Set(['domain', 'url', 'created_at']);

function sanitizeWebsiteManagementState(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  if (Object.keys(state).some((key) => !WEBSITE_STATE_KEYS.has(key))) return undefined;
  if (!isNonEmptyString(state.node_id) || !isNonEmptyString(state.default_url)) return undefined;
  const sanitized: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(state)) {
    if (key === 'domains') {
      const domains = sanitizeWebsiteDomainEntries(field);
      if (domains) sanitized.domains = domains;
      continue;
    }
    sanitized[key] = field;
  }
  return sanitized;
}

/** The site's domains, or undefined when the list is not a well-formed list. */
function sanitizeWebsiteDomainEntries(value: unknown): Record<string, unknown>[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const entries: Record<string, unknown>[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const entry = raw as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !WEBSITE_DOMAIN_ENTRY_KEYS.has(key))) return undefined;
    if (!isNonEmptyString(entry.domain) || !isNonEmptyString(entry.url)) return undefined;
    entries.push({ ...entry });
  }
  return entries;
}

function hasFailedBaseResp(response: Record<string, unknown>): boolean {
  const baseResp = response.base_resp;
  if (baseResp === undefined) return false;
  if (typeof baseResp !== 'object' || Array.isArray(baseResp)) return true;
  const statusCode = (baseResp as Record<string, unknown>).status_code;
  return !Number.isInteger(statusCode) || statusCode !== 0;
}

function sanitizeSuccessfulAliasBaseResp(
  response: Record<string, unknown>,
): { status_code: 0 } | undefined {
  const baseResp = response.base_resp;
  if (baseResp === undefined) return undefined;
  if (typeof baseResp !== 'object' || baseResp === null || Array.isArray(baseResp))
    return undefined;
  return (baseResp as Record<string, unknown>).status_code === 0 ? { status_code: 0 } : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function readWebsiteManagementCode(value: unknown): WebsiteManagementCode | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  return isWebsiteManagementCode(value) ? value : undefined;
}

function isWebsiteManagementCode(value: number): value is WebsiteManagementCode {
  return WEBSITE_MANAGEMENT_CODE_BY_CODE.has(value as WebsiteManagementCode);
}

function canonicalAliasFailure(code: WebsiteManagementCode): Record<string, unknown> {
  const entry = WEBSITE_MANAGEMENT_CODE_BY_CODE.get(code);
  if (!entry || code === 0) return canonicalAliasFailure(ALIAS_FAIL_CLOSED_CODE);
  return {
    code: entry.code,
    error_code: entry.errorCode,
    message: entry.message,
  };
}

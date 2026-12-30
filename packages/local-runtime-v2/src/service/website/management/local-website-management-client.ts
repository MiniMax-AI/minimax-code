import type { LocalRuntimeRoutingContext } from '../../../infra/config/routing-headers.js';
import { logger } from '../../../infra/logging/logger.js';
import type { LocalRuntimeAuthContext } from '../../model-system/index.js';
import { LocalMatrixClient, type LocalMatrixClientOptions } from '../../matrix/index.js';

/** @internal Exported only for focused tests. */
export const WEBSITE_STATE_GET_PATH = '/mavis/api/v1/drive/websites/state/get';
/** @internal Exported only for focused tests. */
export const WEBSITE_LIST_PATH = '/mavis/api/v1/drive/websites/list';
const WEBSITE_LIST_MAX_OFFSET = 2_147_483_647;
/** @internal Exported only for focused tests. */
export const WEBSITE_TRAFFIC_GET_PATH = '/mavis/api/v1/drive/websites/traffic/get';
/** @internal Exported only for focused tests. */
export const WEBSITE_WATERMARK_UPDATE_PATH = '/mavis/api/v1/drive/websites/watermark/update';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_CHECK_PATH = '/mavis/api/v1/drive/websites/alias/check';
/** @internal Exported only for focused tests. */
export const WEBSITE_NAME_UPDATE_PATH = '/mavis/api/v1/drive/websites/name/update';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_SET_PATH = '/mavis/api/v1/drive/websites/alias/set';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_UNBIND_PATH = '/mavis/api/v1/drive/websites/alias/unbind';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_REMOVE_PATH = '/mavis/api/v1/drive/websites/alias/remove';
/** @internal Exported only for focused tests. */
export const WEBSITE_DEPLOYMENT_CANCEL_PATH = '/mavis/api/v1/drive/websites/deployment/cancel';
/** @internal Exported only for focused tests. */
export const WEBSITE_UNPUBLISH_PATH = '/mavis/api/v1/drive/websites/deployment/unpublish';
/** @internal Exported only for focused tests. */
export const WEBSITE_REPUBLISH_PATH = '/mavis/api/v1/drive/websites/deployment/republish';
/** @internal Exported only for focused tests. */
export const WEBSITE_PROJECT_SOURCE_DOWNLOAD_URL_PATH =
  '/mavis/api/v1/drive/websites/project-source/download-url';

export interface WebsiteManagementGateway {
  postGatewayJson(
    pathname: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
}

export interface LocalWebsiteManagementClientOptions {
  gateway?: WebsiteManagementGateway;
  authContext?: LocalRuntimeAuthContext;
  routingContextGetter?: () => LocalRuntimeRoutingContext | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Passive account-hold reporting, forwarded to the gateway client this builds. */
  accountHoldReporter?: LocalMatrixClientOptions['accountHoldReporter'];
}

export type WebsiteTrafficGranularity = 'hour' | 'day';
export type WebsiteListSortBy = 'deployed_at' | 'updated_at';
export type WebsiteListSortOrder = 'asc' | 'desc';

export interface WebsiteListSortOptions {
  sortBy?: WebsiteListSortBy;
  sortOrder?: WebsiteListSortOrder;
}

export interface WebsiteTrafficQuery {
  path?: string;
  granularity?: WebsiteTrafficGranularity;
}

/** The fixed, low-cardinality name every gateway call of this client logs under. */
type WebsiteManagementOperation =
  | 'list'
  | 'state_get'
  | 'traffic_get'
  | 'watermark_update'
  | 'name_update'
  | 'alias_set'
  | 'alias_check'
  | 'alias_unbind'
  | 'alias_remove'
  | 'cancel'
  | 'unpublish'
  | 'republish'
  | 'project_source_download_url';

export class LocalWebsiteManagementClient {
  private readonly gateway: WebsiteManagementGateway;

  constructor(options: LocalWebsiteManagementClientOptions = {}) {
    this.gateway =
      options.gateway ??
      new LocalMatrixClient({
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.authContext ? { authContext: options.authContext } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.accountHoldReporter
          ? { accountHoldReporter: options.accountHoldReporter }
          : {}),
        routingContextGetter: options.routingContextGetter,
      });
  }

  listWebsites(
    offset: number,
    limit: number,
    sort: WebsiteListSortOptions = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.post(
      'list',
      WEBSITE_LIST_PATH,
      { ...requireWebsitePage(offset, limit), ...requireWebsiteListSort(sort) },
      signal,
    );
  }

  getState(nodeId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.post(
      'state_get',
      WEBSITE_STATE_GET_PATH,
      { node_id: requireNodeId(nodeId) },
      signal,
    );
  }

  getTraffic(
    nodeId: string,
    days: number,
    query: WebsiteTrafficQuery = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {
      node_id: requireNodeId(nodeId),
      days: requireWebsiteTrafficDays(days),
    };
    if (query.path !== undefined) {
      body.path = query.path;
    }
    if (query.granularity !== undefined) {
      body.granularity = requireWebsiteTrafficGranularity(query.granularity);
    }
    return this.post('traffic_get', WEBSITE_TRAFFIC_GET_PATH, body, signal);
  }

  updateWatermark(
    nodeId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (typeof enabled !== 'boolean') throw new Error('watermark_enabled must be a boolean.');
    return this.post(
      'watermark_update',
      WEBSITE_WATERMARK_UPDATE_PATH,
      { node_id: requireNodeId(nodeId), watermark_enabled: enabled },
      signal,
    );
  }

  updateName(
    nodeId: string,
    displayName: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const normalizedDisplayName = displayName.trim();
    if (!normalizedDisplayName) throw new Error('display_name must not be empty.');
    return this.post(
      'name_update',
      WEBSITE_NAME_UPDATE_PATH,
      { node_id: requireNodeId(nodeId), display_name: normalizedDisplayName },
      signal,
    );
  }

  setAlias(nodeId: string, alias: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.post(
      'alias_set',
      WEBSITE_ALIAS_SET_PATH,
      { node_id: requireNodeId(nodeId), alias: requireAlias(alias) },
      signal,
    );
  }

  /**
   * An availability probe also runs before a first publish, when the account has
   * no site yet: an empty `node_id` is sent as is and the service answers for the
   * name globally. Every other method still requires a node id.
   */
  checkAlias(
    nodeId: string,
    alias: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const normalizedNodeId = nodeId.trim();
    return this.post(
      'alias_check',
      WEBSITE_ALIAS_CHECK_PATH,
      { node_id: normalizedNodeId, alias: requireAlias(alias) },
      signal,
    );
  }

  unbindAlias(
    nodeId: string,
    alias: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.post(
      'alias_unbind',
      WEBSITE_ALIAS_UNBIND_PATH,
      { node_id: requireNodeId(nodeId), alias: requireAlias(alias) },
      signal,
    );
  }

  removeAlias(nodeId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.post(
      'alias_remove',
      WEBSITE_ALIAS_REMOVE_PATH,
      { node_id: requireNodeId(nodeId) },
      signal,
    );
  }

  cancel(nodeId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.post(
      'cancel',
      WEBSITE_DEPLOYMENT_CANCEL_PATH,
      { node_id: requireNodeId(nodeId) },
      signal,
    );
  }

  unpublish(nodeId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.post(
      'unpublish',
      WEBSITE_UNPUBLISH_PATH,
      { node_id: requireNodeId(nodeId) },
      signal,
    );
  }

  republish(nodeId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.post(
      'republish',
      WEBSITE_REPUBLISH_PATH,
      { node_id: requireNodeId(nodeId) },
      signal,
    );
  }

  getProjectSourceDownloadUrl(
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.post(
      'project_source_download_url',
      WEBSITE_PROJECT_SOURCE_DOWNLOAD_URL_PATH,
      { node_id: requireNodeId(nodeId) },
      signal,
    );
  }

  /**
   * One structured line per gateway call. It carries the operation, how long the
   * call took and the codes the service returned — never a token, a signed URL or
   * the free text of a request or answer. Logging never changes what the caller
   * receives: the answer and any thrown error pass through unchanged.
   */
  private async post(
    operation: WebsiteManagementOperation,
    pathname: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    try {
      const response = await this.gateway.postGatewayJson(pathname, body, signal);
      logWebsiteManagementAnswer(operation, response, Date.now() - startedAt);
      return response;
    } catch (error) {
      logger.warn(
        websiteManagementErrorFields(operation, error, Date.now() - startedAt),
        'website management request failed',
      );
      throw error;
    }
  }
}

/** The codes a rejected answer carries; the answer body itself is never logged. */
function websiteManagementRejectionFields(
  operation: WebsiteManagementOperation,
  response: Record<string, unknown>,
  durationMs: number,
  codes: { baseStatusCode: number; code: number | undefined },
): Record<string, unknown> {
  const errorCode = safeErrorCode(response.error_code);
  const entitlementDenialPresent =
    response.entitlement_denial !== undefined && response.entitlement_denial !== null;
  return {
    operation,
    result: 'rejected',
    duration_ms: durationMs,
    ...(codes.baseStatusCode !== 0 ? { base_status_code: codes.baseStatusCode } : {}),
    ...(codes.code !== undefined ? { code: codes.code } : {}),
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(entitlementDenialPresent ? { entitlement_denial_present: true } : {}),
  };
}

function logWebsiteManagementAnswer(
  operation: WebsiteManagementOperation,
  response: Record<string, unknown>,
  durationMs: number,
): void {
  const baseStatusCode = numberValue(recordValue(response.base_resp)?.status_code) ?? 0;
  const code = numberValue(response.code);
  if (baseStatusCode === 0 && (code === undefined || code === 0)) {
    const availability =
      operation === 'alias_check' ? numberValue(response.availability) : undefined;
    logger.info(
      {
        operation,
        result: 'ok',
        duration_ms: durationMs,
        ...(availability === undefined ? {} : { availability }),
      },
      'website management request completed',
    );
    return;
  }
  logger.warn(
    websiteManagementRejectionFields(operation, response, durationMs, { baseStatusCode, code }),
    'website management request rejected',
  );
}

/**
 * The fixed fields a failed call logs. A gateway HTTP error carries the response
 * body in its message, stack, `responsePreview` and `serverMessage`, and that body
 * may hold a signed download URL, so the thrown value itself never reaches the log.
 */
function websiteManagementErrorFields(
  operation: WebsiteManagementOperation,
  error: unknown,
  durationMs: number,
): Record<string, unknown> {
  const errorName = error instanceof Error && error.name.trim() ? error.name.trim() : 'NonError';
  const httpStatus = readHttpStatus(error);
  const errorCode = safeErrorCode(readErrorProperty(error, 'errorCode'));
  return {
    operation,
    result: 'error',
    duration_ms: durationMs,
    error_name: errorName,
    ...(httpStatus === undefined ? {} : { http_status: httpStatus }),
    ...(errorCode === undefined ? {} : { error_code: errorCode }),
  };
}

/** An error code is a fixed identifier; free text, URLs and whitespace never pass. */
const SAFE_ERROR_CODE_RE = /^(?:[A-Z][A-Z0-9_]{0,127}|[0-9]{1,16})$/u;

function safeErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ERROR_CODE_RE.test(value) ? value : undefined;
}

function readErrorProperty(error: unknown, key: 'errorCode' | 'statusCode'): unknown {
  return error !== null && typeof error === 'object'
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

function readHttpStatus(error: unknown): number | undefined {
  const statusCode = readErrorProperty(error, 'statusCode');
  return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode > 0
    ? statusCode
    : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function requireNodeId(nodeId: string): string {
  const normalized = nodeId.trim();
  if (!normalized) throw new Error('node_id is required.');
  return normalized;
}

function requireAlias(alias: string): string {
  const normalized = typeof alias === 'string' ? alias.trim() : '';
  if (!normalized) throw new Error('alias must not be empty.');
  return normalized;
}

function requireWebsitePage(offset: number, limit: number): { offset: number; limit: number } {
  if (!Number.isInteger(offset) || offset < 0 || offset > WEBSITE_LIST_MAX_OFFSET) {
    throw new Error(`offset must be an integer between 0 and ${WEBSITE_LIST_MAX_OFFSET}.`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('limit must be an integer between 1 and 100.');
  }
  return { offset, limit };
}

function requireWebsiteListSort(sort: WebsiteListSortOptions): {
  sort_by: WebsiteListSortBy;
  sort_order: WebsiteListSortOrder;
} {
  const sortBy = sort.sortBy ?? 'updated_at';
  const sortOrder = sort.sortOrder ?? 'desc';
  if (sortBy !== 'deployed_at' && sortBy !== 'updated_at') {
    throw new Error('sort_by must be deployed_at or updated_at.');
  }
  if (sortOrder !== 'asc' && sortOrder !== 'desc') {
    throw new Error('sort_order must be asc or desc.');
  }
  return { sort_by: sortBy, sort_order: sortOrder };
}

function requireWebsiteTrafficDays(days: number): number {
  if (days !== 7 && days !== 30) throw new Error('days must be 7 or 30.');
  return days;
}

function requireWebsiteTrafficGranularity(
  granularity: WebsiteTrafficGranularity,
): WebsiteTrafficGranularity {
  if (granularity !== 'hour' && granularity !== 'day') {
    throw new Error('granularity must be hour or day.');
  }
  return granularity;
}

export { WEBSITE_LIST_MAX_OFFSET };

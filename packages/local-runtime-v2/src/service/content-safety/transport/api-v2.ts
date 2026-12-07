import { createSafetyFailureReporter } from './diagnostics.js';
import {
  getRuntimeBuildEnv,
  getRuntimeRegion,
  type MavisBuildEnv,
  type MavisRegion,
} from '@mavis/config';
import {
  GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION,
  postSafetyCheckV2,
  SafetyCheckV2Error,
  type SafetyCheckV2Scene,
} from '@mavis/shared/safety-check-v2';

import {
  managedBackendRoutingHeaders,
  type ManagedBackendRoutingContext,
} from '@mavis/agent-tools/desktop';
import { resolveSafetyApiBase } from './api-base.js';

type LocalRuntimeAuthContext = { accessToken?: string };

/** biz-gateway uses V2 numeric scenes with its desktop HTTP envelope. */
export interface LocalSafetyCheckV2Request {
  scene: SafetyCheckV2Scene;
  content_text?: string;
  sessionId?: string;
  image_url?: string;
  image_object_key?: string;
  image_mime_type?: string;
  /** Available to explicit callers; turn routing only sends text. */
  files?: Array<{ file_url: string; file_name?: string }>;
}

/** V2 action is the sole verdict, including in runtime consumers. */
export type LocalSafetyCheckV2Result =
  | { action: 'allow' }
  | { action: 'reject' }
  | { action: 'guide'; guidePrompt?: string }
  | { action: 'replace'; replacementText: string };

/** Typed HTTP boundary for local input and output V2 verdicts. */
export async function callLocalSafetyCheckV2(input: {
  request: LocalSafetyCheckV2Request;
  authContext?: LocalRuntimeAuthContext;
  routingContext?: ManagedBackendRoutingContext;
  fetchImpl?: typeof fetch;
  region?: () => MavisRegion;
  buildEnv?: () => MavisBuildEnv;
  /** Honored only for loopback URLs in test builds, as with V1. */
  testBaseURL?: string;
  signal?: AbortSignal;
  certReloadRetryBaseMs?: number;
}): Promise<LocalSafetyCheckV2Result> {
  const buildEnv = (input.buildEnv ?? getRuntimeBuildEnv)();
  const region = (input.region ?? getRuntimeRegion)();
  const token = input.authContext?.accessToken?.trim() || process.env.MAVIS_ACCESS_TOKEN?.trim();
  const url = `${resolveSafetyApiBase(region, buildEnv, input.testBaseURL)}/mavis/api/v2/content?require_auth=true`;
  const reportFailure = createSafetyFailureReporter(url, 'v2', input.request.scene);
  try {
    const result = await postSafetyCheckV2({
      url,
      headers: {
        'User-Agent': 'MiniMaxAgent',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...managedBackendRoutingHeaders(
          input.routingContext,
          input.buildEnv ? buildEnv : process.env.MAVIS_BUILD_ENV,
        ),
      },
      body: requestBody(input.request),
      fetchImpl: withSafetyCertReloadRetry(
        input.fetchImpl ?? fetch,
        input.certReloadRetryBaseMs ?? 150,
      ),
      signal: input.signal,
    });
    return parseLocalSafetyCheckV2Result(result);
  } catch (error) {
    reportFailure(
      error instanceof SafetyCheckV2Error
        ? {
            failureKind: error.kind,
            statusCode: error.statusCode,
            transportKind: error.transportKind,
          }
        : { failureKind: 'internal' },
    );
    throw error;
  }
}

const SAFETY_CERT_RELOAD_RE = /\bnet::(?:ERR_CERT_DATABASE_CHANGED|ERR_CERT_VERIFIER_CHANGED)\b/u;
const SAFETY_CERT_RELOAD_RETRIES = 2;

function withSafetyCertReloadRetry(baseFetch: typeof fetch, baseDelayMs: number): typeof fetch {
  return async (url, init) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await baseFetch(url, init);
      } catch (error) {
        if (
          attempt >= SAFETY_CERT_RELOAD_RETRIES ||
          init?.signal?.aborted ||
          !isSafetyCertReloadError(error) ||
          !(await waitSafetyRetry(baseDelayMs * 2 ** attempt, init?.signal))
        ) {
          throw error;
        }
      }
    }
  };
}

function isSafetyCertReloadError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === 'string' && SAFETY_CERT_RELOAD_RE.test(message)) return true;
    current = cause;
  }
  return false;
}

function waitSafetyRetry(
  delayMs: number,
  signal: AbortSignal | null | undefined,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function requestBody(request: LocalSafetyCheckV2Request) {
  return {
    scene: request.scene,
    ...(request.image_object_key !== undefined
      ? { image_object_key: request.image_object_key, image_mime_type: request.image_mime_type }
      : {}),
    ...(request.content_text !== undefined ? { content_text: request.content_text } : {}),
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
    ...(request.image_url !== undefined ? { image_url: request.image_url } : {}),
    ...(request.files !== undefined ? { files: request.files } : {}),
  };
}

function parseLocalSafetyCheckV2Result(body: Record<string, unknown>): LocalSafetyCheckV2Result {
  validateErrorCode(body);
  const action = validatedAction(body);
  const allow = action === GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Allow;
  const expectedCode = allow ? 0 : 50201;
  if (body.errorCode !== expectedCode && !(allow && body.errorCode === undefined)) {
    throw new SafetyCheckV2Error('response');
  }
  if (allow) return { action: 'allow' };
  if (action === GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Block) {
    return { action: 'reject' };
  }
  if (action === GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Replace) {
    if (typeof body.suggestion !== 'string' || !body.suggestion.trim()) {
      throw new SafetyCheckV2Error('response');
    }
    return { action: 'replace', replacementText: body.suggestion };
  }
  return parseGuide(body);
}

function validateErrorCode(body: Record<string, unknown>): void {
  if (body.errorCode !== undefined) {
    if (typeof body.errorCode !== 'number' || !Number.isInteger(body.errorCode)) {
      throw new SafetyCheckV2Error('response');
    }
    if (body.errorCode !== 0 && body.errorCode !== 50201) {
      throw new SafetyCheckV2Error('upstream', body.errorCode);
    }
  }
}

function parseGuide(body: Record<string, unknown>): LocalSafetyCheckV2Result {
  if (Object.hasOwn(body, 'guide_prompt')) {
    if (typeof body.guide_prompt !== 'string') throw new SafetyCheckV2Error('response');
    // Guide without usable prompt text keeps the runner's existing SR fallback.
    return {
      action: 'guide',
      ...(body.guide_prompt.trim() ? { guidePrompt: body.guide_prompt } : {}),
    };
  }
  return { action: 'guide' };
}

function validatedAction(body: Record<string, unknown>) {
  const action = body.action;
  if (
    action !== GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Allow &&
    action !== GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Block &&
    action !== GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Replace &&
    action !== GATEWAY_SAFETY_CHECK_V2_HTTP_ACTION.Guide
  ) {
    throw new SafetyCheckV2Error('response');
  }
  return action;
}

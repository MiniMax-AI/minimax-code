import type { RuntimeContentSafetyCapability } from '@mavis/shared/local-runtime-safety';
import { SafetyCheckV2Error } from '@mavis/shared/safety-check-v2';
import { createContentSafetyChecker } from './transport/checker.js';
import { callSafetyApi } from './transport/api.js';
import { callLocalSafetyCheckV2 } from './transport/api-v2.js';
import {
  CONTENT_REVIEW_MODE_CONFIG_KEY,
  createContentReviewModeProbe,
} from './transport/review-mode.js';
import { createCommonConfigStore } from '../model-system/index.js';
import {
  ContentSafetyService,
  type ContentSafetyServiceOptions,
} from './content-safety.service.js';

export function initializeContentSafetyService(
  options: ContentSafetyServiceOptions,
): ContentSafetyService {
  return new ContentSafetyService(options);
}

export function initializeManagedContentSafetyService(
  options: Parameters<typeof createContentSafetyChecker>[0] & {
    bind(owner: RuntimeContentSafetyCapability): () => void;
  },
): ContentSafetyService {
  let closed = false;
  let unbind: (() => void) | undefined;
  const pending = new Set<Promise<unknown>>();
  const run = async <T>(action: () => Promise<T>): Promise<T> => {
    if (closed) throw new Error('Content safety owner has been closed');
    const work = action();
    pending.add(work);
    try {
      return await work;
    } finally {
      pending.delete(work);
    }
  };
  const checker = createContentSafetyChecker(options);
  // runtime 启动时读一次 common_config，之后定时刷新；开关只读存储里的值，不在轮次里发请求。
  const commonConfig = createCommonConfigStore({ keys: [CONTENT_REVIEW_MODE_CONFIG_KEY] });
  commonConfig.start();
  const reviewMode = createContentReviewModeProbe(commonConfig);
  const service = initializeContentSafetyService({
    review: (content, scene) => run(() => checker(content, scene)),
    serverReviewEnabled: reviewMode.serverReviewEnabled,
    close: async () => {
      closed = true;
      commonConfig.close();
      unbind?.();
      await Promise.allSettled([...pending]);
    },
  });
  const transport = () => ({
    authContext: options.authContextGetter?.(),
    routingContext: options.routingContextGetter?.(),
    fetchImpl: options.fetchImpl ?? fetch,
    region: options.region,
    buildEnv: options.buildEnv,
  });
  const refreshAuthContext = async (
    rejectedToken: string | undefined,
    loginEpoch: string | undefined,
  ) => {
    if (!rejectedToken || !options.authContextInvalidator) return undefined;
    const currentEpoch = options.authContextGetter?.()?.loginEpoch;
    if (currentEpoch !== undefined && currentEpoch !== loginEpoch) return undefined;
    await options.authContextInvalidator(rejectedToken, loginEpoch);
    const freshAuth = options.authContextGetter?.();
    if (freshAuth?.loginEpoch !== loginEpoch) return undefined;
    const freshToken = freshAuth?.accessToken?.trim() || process.env.MAVIS_ACCESS_TOKEN?.trim();
    if (!freshToken || freshToken === rejectedToken) return undefined;
    return freshAuth;
  };
  unbind = options.bind({
    review: service.review,
    reviewText: (input) =>
      run(async () => {
        const currentTransport = transport();
        const authContext = currentTransport.authContext;
        const loginEpoch = authContext?.loginEpoch;
        const rejectedToken =
          authContext?.accessToken?.trim() || process.env.MAVIS_ACCESS_TOKEN?.trim();
        const result = await callSafetyApi({ ...currentTransport, ...input });
        if (result.errorKind !== 'auth_error') return result;
        try {
          const freshAuth = await refreshAuthContext(rejectedToken, loginEpoch);
          if (!freshAuth) return result;
          return await callSafetyApi({ ...currentTransport, authContext: freshAuth, ...input });
        } catch {
          return result;
        }
      }),
    reviewV2: (request) =>
      run(async () => {
        const currentTransport = transport();
        const authContext = currentTransport.authContext;
        const loginEpoch = authContext?.loginEpoch;
        const rejectedToken =
          authContext?.accessToken?.trim() || process.env.MAVIS_ACCESS_TOKEN?.trim();
        try {
          return await callLocalSafetyCheckV2({ ...currentTransport, request });
        } catch (error) {
          if (!(error instanceof SafetyCheckV2Error) || error.kind !== 'auth') {
            throw error;
          }
          const freshAuth = await refreshAuthContext(rejectedToken, loginEpoch);
          if (!freshAuth) throw error;
          return await callLocalSafetyCheckV2({
            ...currentTransport,
            authContext: freshAuth,
            request,
          });
        }
      }),
  });
  return service;
}

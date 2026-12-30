import type {
  AccountHoldReviewScene,
  RuntimeContentSafetyCapability,
  SafetyCheckResult,
  SafetyV2Result,
} from '@mavis/shared/local-runtime-safety';
import {
  accountHoldReviewResultOf,
  accountHoldReviewResultOfV2,
  accountHoldReviewSceneOf,
  accountHoldReviewSceneOfV2,
  createAccountHoldReviewGate,
  type AccountHoldReviewGate,
  type AccountHoldReviewGateDeps,
} from './account-hold-review.js';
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

/**
 * Account-hold instrumentation and the remote review switch, injected by the
 * composition root. Every field is optional: without them the service behaves
 * exactly as it did before, reviews included.
 *
 * Alias of {@link AccountHoldReviewGateDeps} rather than a second copy: these are the
 * gate's own dependencies, and `composition.ts` spreads them conditionally into the gate.
 * A hand-maintained duplicate would silently drop any dependency the gate gains later.
 */
export type ManagedContentSafetyAccountHoldOptions = AccountHoldReviewGateDeps;

export function initializeManagedContentSafetyService(
  options: Parameters<typeof createContentSafetyChecker>[0] & {
    bind(owner: RuntimeContentSafetyCapability): () => void;
    readonly remoteRefreshEnabled?: () => boolean;
    readonly getServerContentReviewEnabled?: () => boolean | undefined;
  } & ManagedContentSafetyAccountHoldOptions,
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
  const gate = createAccountHoldReviewGate(options);
  const checker = createContentSafetyChecker(options);
  // runtime 启动时读一次 common_config，之后定时刷新；开关只读存储里的值，不在轮次里发请求。
  const commonConfig = createCommonConfigStore({
    keys: [CONTENT_REVIEW_MODE_CONFIG_KEY],
    ...(options.remoteRefreshEnabled ? { remoteRefreshEnabled: options.remoteRefreshEnabled } : {}),
  });
  commonConfig.start();
  const reviewMode = createContentReviewModeProbe(commonConfig);
  const service = initializeContentSafetyService({
    review: (content, scene) =>
      run(() =>
        settleV1(gate, accountHoldReviewSceneOf(scene) ?? 'other', () => checker(content, scene)),
      ),
    serverReviewEnabled: () => {
      const override = options.getServerContentReviewEnabled?.();
      if (typeof override === 'boolean') return override;
      return reviewMode.serverReviewEnabled();
    },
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
    // /content keeps its wire contract; an auth_error retries once with a refreshed login.
    reviewText: (input, sceneHint) =>
      run(() =>
        settleV1(
          gate,
          // The wire scene of /content is always UserInput, so a caller that knows
          // better (cron prompt, Skill text, questionnaire image) labels it here.
          sceneHint ?? accountHoldReviewSceneOf(input.scene) ?? 'other',
          async () => {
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
          },
        ),
      ),
    reviewV2: (request) =>
      run(() =>
        settleV2(gate, accountHoldReviewSceneOfV2(request.scene) ?? 'other', async () => {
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
      ),
  });
  return service;
}

/** One V1 review: skipped while the switch is off, otherwise sent and counted. */
async function settleV1(
  gate: AccountHoldReviewGate,
  scene: AccountHoldReviewScene,
  send: () => Promise<SafetyCheckResult>,
): Promise<SafetyCheckResult> {
  const held = gate.isHeld();
  if (held && gate.skipsReview()) {
    gate.record({ held, scene, result: 'skipped' });
    return { pass: true };
  }
  const result = await send();
  gate.record({ held, scene, result: accountHoldReviewResultOf(result) });
  return result;
}

/** One V2 review; a review without a verdict still rejects, as it does today. */
async function settleV2(
  gate: AccountHoldReviewGate,
  scene: AccountHoldReviewScene,
  send: () => Promise<SafetyV2Result>,
): Promise<SafetyV2Result> {
  const held = gate.isHeld();
  if (held && gate.skipsReview()) {
    gate.record({ held, scene, result: 'skipped' });
    return { action: 'allow' };
  }
  try {
    const result = await send();
    gate.record({ held, scene, result: accountHoldReviewResultOfV2(result) });
    return result;
  } catch (error) {
    gate.record({ held, scene, result: 'unavailable' });
    throw error;
  }
}

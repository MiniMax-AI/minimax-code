import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { streamSimple } from '@earendil-works/pi-ai';
import { composeStreamFn, withLLMRetry } from '@mavis/agent-core/pi-turn-runner';
import type { IAgentConfig } from '@mavis/protocol';
import type { Json } from '@mavis/shared/plugin-extension';

import type { LocalModelResolverLike } from '../../../model-system/index.js';
import type { ModelCompleteResult } from '../../sdk/contracts/context.js';
import { validate, type ValidatedRequest } from '../../sdk/model-request.js';
import { classify, reasonOf, usageOf } from './model-complete-result.js';
import type { AuditDetail, CallBoundary } from '../call-boundary.js';
import type { ExtensionInvocation } from '../../contracts.js';

type ResolvedModel = Awaited<ReturnType<LocalModelResolverLike['resolveModel']>>;

export interface ModelCompleteServiceDeps {
  readonly boundary: CallBoundary;
  readonly resolver: Pick<LocalModelResolverLike, 'resolveModel'>;
  readonly nowMs: () => number;
  readonly stream?: typeof streamSimple;
}

export class ExtensionModelCompleteService {
  constructor(private readonly deps: ModelCompleteServiceDeps) {}

  /**
   * `signal` is the author's cancellation of this one call (the Worker's `cancel`); the inference
   * stops on it or on the end of the Invocation, whichever comes first.
   */
  async complete(callId: string, raw: Json, signal?: AbortSignal): Promise<ModelCompleteResult> {
    return this.deps.boundary.run<ModelCompleteResult>(
      { callId, domain: 'model', method: 'complete' },
      async (invocation, detail) => {
        const request = validate(raw);
        detail.model = `${request.provider}/${request.modelId}`;
        const { pluginId, sessionId } = invocation.origin;
        const turnId = `ext:${pluginId}:${callId}`;
        let resolved;
        try {
          resolved = await this.deps.resolver.resolveModel({
            sessionId,
            turnId,
            agentConfig: agentConfigFor(request),
          });
        } catch {
          detail.errorKind = 'resolver';
          detail.reason = 'model-unavailable';
          return { isAnswered: false, reason: 'model-unavailable' };
        }
        const outcome = await this.infer({ turnId, invocation, request, resolved, detail, signal });
        detail.reason = outcome.isAnswered ? 'answered' : outcome.reason;
        if (outcome.usage) detail.usage = outcome.usage;
        return outcome;
      },
    );
  }

  private async infer(input: {
    turnId: string;
    invocation: ExtensionInvocation;
    request: ValidatedRequest;
    resolved: ResolvedModel;
    detail: AuditDetail;
    signal: AbortSignal | undefined;
  }): Promise<ModelCompleteResult> {
    const { invocation, request, resolved, detail } = input;
    const cancel = cancellationOf(input.signal, invocation.signal);
    const controller = new AbortController();
    const forward = () => controller.abort(cancel?.reason);
    cancel?.addEventListener('abort', forward, { once: true });
    if (cancel?.aborted) forward();
    let timedOut = false;
    const timer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            if (controller.signal.aborted) return;
            timedOut = true;
            controller.abort();
          }, request.timeoutMs);
    try {
      if (controller.signal.aborted) {
        detail.errorKind = 'aborted';
        return { isAnswered: false, reason: 'aborted' };
      }
      const response = await modelResponse(
        { resolved, request, invocation, turnId: input.turnId },
        this.deps,
        controller.signal,
      );
      const result = await response.result();
      const usage = usageOf(result.usage);
      const outcome = classify(result, timedOut, controller.signal.aborted);
      if (!outcome.isAnswered) detail.errorKind = result.stopReason;
      return usage ? { ...outcome, usage } : outcome;
    } catch {
      detail.errorKind = 'provider';
      return { isAnswered: false, reason: reasonOf(timedOut, controller.signal.aborted) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      cancel?.removeEventListener('abort', forward);
    }
  }
}

/** The author's call signal and the Invocation's, as one; either may be missing. */
function cancellationOf(
  call: AbortSignal | undefined,
  invocation: AbortSignal | undefined,
): AbortSignal | undefined {
  const signals = [call, invocation].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

function modelResponse(
  call: {
    readonly resolved: ResolvedModel;
    readonly request: ValidatedRequest;
    readonly invocation: ExtensionInvocation;
    readonly turnId: string;
  },
  deps: ModelCompleteServiceDeps,
  signal: AbortSignal,
) {
  const { resolved, request } = call;
  const stream = streamFor(call, deps);
  return stream(
    resolved.model,
    {
      ...(request.system === undefined ? {} : { systemPrompt: request.system }),
      messages: [{ role: 'user', content: request.prompt, timestamp: deps.nowMs() }],
    },
    {
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      ...(resolved.headers ? { headers: resolved.headers } : {}),
      maxTokens: Math.min(request.maxTokens ?? 1024, resolved.model.maxTokens, 64000),
      // Also bounds a call lifecycle's admission (an account's queue) by the author's timeout.
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      signal,
    },
  );
}

/**
 * A model that owns its calls (agent subscriptions, a grouped failover plan, several BYOK keys)
 * only streams inside a call its lifecycle opened, as every other turn-less completion does. The
 * author owns the timeout and the cancellation, so the call is never retried.
 */
function streamFor(
  call: {
    readonly resolved: ResolvedModel;
    readonly invocation: ExtensionInvocation;
    readonly turnId: string;
  },
  deps: ModelCompleteServiceDeps,
): StreamFn {
  const { resolved, invocation } = call;
  const base = deps.stream ?? composeStreamFn(resolved);
  if (!resolved.callLifecycle) return base;
  return withLLMRetry(base, {
    sessionId: invocation.origin.sessionId,
    turnId: call.turnId,
    scope: 'extension',
    lifecycle: resolved.callLifecycle,
    policy: { maxRetries: 0 },
  });
}

function agentConfigFor(request: ValidatedRequest): IAgentConfig {
  return {
    system_prompt: '',
    model: { provider: request.provider, model_id: request.modelId },
    tools: [],
    skills: [],
  };
}

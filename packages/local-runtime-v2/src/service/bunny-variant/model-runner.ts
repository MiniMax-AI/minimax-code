/**
 * Sends one variant: the model and credential are resolved the way a Turn resolves them, pi-ai
 * builds a payload for a placeholder context, and that payload is swapped for the edited
 * recording just before it leaves. Only the thinking fields (and `model`, when it changes) are
 * taken from what pi-ai built, so the target level is written the way that protocol expects.
 * The call runs under the `probe` scope, which the Inspector does not record.
 */
import { randomUUID } from 'node:crypto';

import { composeStreamFn, withLLMRetry } from '@mavis/agent-core/pi-turn-runner';

import type { LocalModelResolverLike } from '../model-system/index.js';
import type { VariantModelCall, VariantModelRunner } from './contracts.js';
import { mergeBuiltPayload } from './request-edit.js';

export function createVariantModelRunner(deps: {
  readonly resolver: Pick<LocalModelResolverLike, 'resolveModel'>;
  readonly nowMs: () => number;
}): VariantModelRunner {
  return {
    async stream(call: VariantModelCall) {
      const modelId = call.modelOverride ?? call.model;
      const turnId = `bunny-variant:${randomUUID()}`;
      const resolved = await deps.resolver.resolveModel({
        sessionId: call.sessionId,
        turnId,
        agentConfig: {
          system_prompt: '',
          model: { provider: call.provider, model_id: modelId },
          tools: [],
          skills: [],
        },
      });
      if (resolved.model.api !== call.api) {
        throw new Error(
          `${call.provider}/${modelId} speaks ${resolved.model.api}, the recorded call ${call.api}`,
        );
      }
      const base = composeStreamFn(resolved);
      const stream = resolved.callLifecycle
        ? withLLMRetry(base, {
            sessionId: call.sessionId,
            turnId,
            scope: 'probe',
            lifecycle: resolved.callLifecycle,
            policy: { maxRetries: 0 },
          })
        : base;
      const reasoning = call.thinking && call.thinking !== 'off' ? call.thinking : undefined;
      return stream(
        resolved.model,
        { messages: [{ role: 'user', content: '.', timestamp: deps.nowMs() }] },
        {
          ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
          ...(resolved.headers ? { headers: resolved.headers } : {}),
          ...(reasoning ? { reasoning } : {}),
          signal: call.signal,
          onPayload: (built) =>
            mergeBuiltPayload(call.api, call.body, built, {
              ...(call.thinking === undefined ? {} : { thinking: call.thinking }),
              ...(call.modelOverride === undefined ? {} : { model: call.modelOverride }),
            }),
        },
      );
    },
  };
}

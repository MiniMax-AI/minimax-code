import { COMPACTION_CONFIG_DEFAULTS } from '@mavis/config';
import type {
  CompactionModelBinding,
  CompactionModelPrepareInput,
  CompactionModelSource,
} from '@mavis/harness';
import type { IAgentConfig } from '@mavis/protocol';

import {
  resolveRuntimeModelKey,
  type LocalConversationRuntimeConfig,
  type LocalModelResolverLike,
} from '../../../../model-system/index.js';
import { modelRefFromConfig } from '../local-agent-config-builder.js';
import { parseModelKey } from '../session-model-selection.js';
import { compactionBindingFacts } from './compaction-model-binding-facts.js';
import { compactionStreamFn, type CompactionMetricsClient } from './compaction-model-transport.js';

/**
 * The dedicated context-compaction model, resolved the same way a new conversation with that
 * model and level would resolve it: same provider lookup, same credentials, and the level
 * `compaction.modelVariant` / `compaction.modelThinking` name, or the model's own configured
 * level when they name none. The binding is built per compaction, so a credential, provider or
 * level change applies to the next one without a restart.
 *
 * `prepare` throws when the configured model cannot be resolved at all (unknown provider, no
 * credential, a blocked platform model); the Host reads that as this compaction's own failure
 * and records it.
 */
export function createCompactionModelSource(input: {
  readonly resolveModel: LocalModelResolverLike['resolveModel'];
  readonly readConfig: () => LocalConversationRuntimeConfig;
  readonly metricsClient?: CompactionMetricsClient;
}): CompactionModelSource {
  const readRuntimeConfig = () => {
    try {
      return input.readConfig();
    } catch {
      // An unreadable config leaves every compaction on the conversation model.
      return undefined;
    }
  };
  return {
    settings: () => {
      const config = readRuntimeConfig();
      const compaction = config?.compaction;
      const modelKey = compaction?.model;
      // Some providers run under a key that differs from the configured one (an OAuth custom
      // provider drops its `custom_provider:` prefix), so the Host needs the runtime form to
      // tell "the same model as this Turn" from "a second model".
      const runtimeModelKey =
        modelKey === undefined
          ? undefined
          : resolveRuntimeModelKey({
              modelKey,
              customProviders: config?.custom_provider,
              providers: config?.provider,
            });
      return {
        mode: compaction?.modelMode ?? 'off',
        ...(modelKey === undefined ? {} : { modelKey }),
        ...(runtimeModelKey === undefined ? {} : { runtimeModelKey }),
        defaultCacheTtlMs:
          (compaction?.defaultCacheTtlSeconds ??
            COMPACTION_CONFIG_DEFAULTS.defaultCacheTtlSeconds) * 1_000,
      };
    },
    prepare: async (request: CompactionModelPrepareInput): Promise<CompactionModelBinding> => {
      const config = input.readConfig();
      const { provider, modelId } = parseModelKey(request.modelKey);
      const agentConfig = {
        system_prompt: '',
        model: modelRefFromConfig(config, {
          provider_id: provider,
          model_id: modelId,
          ...configuredCompactionLevel(config.compaction, request.modelKey),
        }),
        tools: [],
        skills: [],
      } satisfies IAgentConfig;
      const resolved = await input.resolveModel({
        sessionId: request.sessionId,
        turnId: request.turnId,
        agentConfig,
      });
      const signal = request.signal ?? new AbortController().signal;
      const payloadTransform = request.buildPayloadTransform?.({
        agentConfig,
        llm: resolved,
        sessionId: request.sessionId,
        signal,
      });
      return {
        ...compactionBindingFacts(resolved),
        streamFn: compactionStreamFn(input.metricsClient, request, resolved),
        ...(payloadTransform === undefined ? {} : { payloadTransform }),
      };
    },
  };
}

/**
 * The configured level, as the selection a new conversation on this model would carry. Only the
 * fields the config names are passed, so a model without one keeps the level its own
 * configuration selects, exactly as before the level could be set. The level belongs to the
 * configured model only: a key read before the model changed does not take the new one's level.
 */
function configuredCompactionLevel(
  compaction: LocalConversationRuntimeConfig['compaction'],
  modelKey: string,
): { readonly variant?: string; readonly thinking?: { readonly effort: string } } {
  if (compaction?.model !== modelKey) return {};
  return {
    ...(compaction.modelVariant === undefined ? {} : { variant: compaction.modelVariant }),
    ...(compaction.modelThinking === undefined
      ? {}
      : { thinking: { effort: compaction.modelThinking.effort } }),
  };
}

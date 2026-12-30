import type { CompactionConfig } from '@mavis/config';
import type { CompactionModelSource } from '@mavis/harness';

import type {
  LocalConversationRuntimeConfig,
  LocalModelResolverLike,
  LocalRuntimeAuthContext,
} from '../../../../model-system/index.js';
import { createCompactionModelSource } from './compaction-model-source.js';
import type { CompactionMetricsClient } from './compaction-model-transport.js';

/**
 * The Host's compaction-model wiring: the source every compaction resolves its model from, and
 * the shared-prefix switch that reads the same `config.yaml compaction` block.
 */
export interface HostCompactionModelWiring {
  readonly compactionModel: CompactionModelSource;
  readonly checkpointSharedPrefixEnabled: () => boolean;
}

export function createHostCompactionModelWiring(input: {
  readonly resolveModel: LocalModelResolverLike['resolveModel'];
  readonly readConfig: () => LocalConversationRuntimeConfig;
  readonly authContextGetter?: () => LocalRuntimeAuthContext | undefined;
  /** The model Apollo's one-shot first write put in `config.yaml`; absent for a user's own. */
  readonly readApolloWrittenModel?: () => string | undefined;
  readonly metricsClient?: CompactionMetricsClient;
}): HostCompactionModelWiring {
  return {
    compactionModel: createCompactionModelSource({
      resolveModel: input.resolveModel,
      readConfig: input.readConfig,
      ...(input.authContextGetter ? { authContextGetter: input.authContextGetter } : {}),
      ...(input.readApolloWrittenModel
        ? { readApolloWrittenModel: input.readApolloWrittenModel }
        : {}),
      ...(input.metricsClient ? { metricsClient: input.metricsClient } : {}),
    }),
    // Local `compaction.requestShape: 'isolated'` restores the standalone checkpoint request.
    checkpointSharedPrefixEnabled: () =>
      readCompactionConfig(input.readConfig)?.requestShape !== 'isolated',
  };
}

/** config.yaml `compaction`; an unreadable config keeps every default. */
function readCompactionConfig(
  readConfig: () => LocalConversationRuntimeConfig,
): CompactionConfig | undefined {
  try {
    return readConfig().compaction;
  } catch {
    return undefined;
  }
}

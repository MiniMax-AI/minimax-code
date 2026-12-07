import type { CompactionConfig } from '@mavis/config';
import type { CompactionModelSource } from '@mavis/harness';

import type {
  LocalConversationRuntimeConfig,
  LocalModelResolverLike,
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
  /** The remote Apollo kill switch, already guarded against a throwing getter. */
  readonly readToolResultCompactionOverride: () => {
    readonly checkpointSharedPrefix?: boolean;
  } | undefined;
  readonly metricsClient?: CompactionMetricsClient;
}): HostCompactionModelWiring {
  return {
    compactionModel: createCompactionModelSource({
      resolveModel: input.resolveModel,
      readConfig: input.readConfig,
      ...(input.metricsClient ? { metricsClient: input.metricsClient } : {}),
    }),
    // The local `compaction.requestShape` first, then the remote kill switch: `isolated` restores
    // the standalone checkpoint request without touching Apollo, which is the per-user rollback
    // for the shared-prefix default.
    checkpointSharedPrefixEnabled: () => {
      if (readCompactionConfig(input.readConfig)?.requestShape === 'isolated') return false;
      return input.readToolResultCompactionOverride()?.checkpointSharedPrefix !== false;
    },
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

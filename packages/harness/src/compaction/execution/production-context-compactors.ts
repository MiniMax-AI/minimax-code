import type { PiTurnRunnerLogger } from '@mavis/agent-core/pi-turn-runner';
import { isValidCompactionTriggerSetting } from '@mavis/context-manager';

import type { CheckpointImageFileWriter } from '../algorithm/checkpoint-image-file-writer.js';
import { AutomaticContextCompactor } from '../automatic-context-compactor.js';
import type { EarlierFilesResolver, SubagentCheckpointStateSource } from '../contracts.js';
import type { CheckpointRequestProjection } from './checkpoint-provider.js';
import type { MainRequestProjection } from './request-projection/request-projection.js';
import type { ContextUsageAnchorState } from './usage-anchor.js';
import { LocalContextCompactor } from '../local-context-compactor.js';

export function createContextCompactors(input: {
  readonly checkpointRequestMessages: CheckpointRequestProjection;
  /** The main request's request-only projection, repeated by the shared-prefix request. */
  readonly mainRequestMessages?: MainRequestProjection['project'];
  readonly checkpointReminder?: NonNullable<
    ConstructorParameters<typeof LocalContextCompactor>[3]
  >['reminder'];
  readonly contextUsageAnchor: ContextUsageAnchorState;
  readonly checkpointState?: SubagentCheckpointStateSource;
  readonly logger: Pick<PiTurnRunnerLogger, 'error' | 'warn' | 'debug'> | undefined;
  readonly imageFileWriter: CheckpointImageFileWriter;
  readonly promptSnapshots: ConstructorParameters<typeof LocalContextCompactor>[2];
  readonly resolveEarlierFiles: EarlierFilesResolver;
  readonly getCompactionTriggerAt: () => number | undefined;
}) {
  return {
    automatic: new AutomaticContextCompactor(
      input.contextUsageAnchor,
      input.checkpointState,
      input.logger,
      {
        checkpointRequestMessages: input.checkpointRequestMessages,
        mainRequestMessages: input.mainRequestMessages,
        checkpointReminder: input.checkpointReminder,
        imageFileWriter: input.imageFileWriter,
        promptSnapshots: input.promptSnapshots,
        resolveEarlierFiles: input.resolveEarlierFiles,
        getCompactionTriggerAt: input.getCompactionTriggerAt,
      },
    ),
    manual: new LocalContextCompactor(input.checkpointState, input.logger, input.promptSnapshots, {
      imageFileWriter: input.imageFileWriter,
      resolveEarlierFiles: input.resolveEarlierFiles,
      reminder: input.checkpointReminder,
      projectRequestMessages: input.checkpointRequestMessages,
      mainRequestMessages: input.mainRequestMessages,
    }),
  };
}

/**
 * Reads `contextManagement.compactionTriggerAt` per call. An invalid value is
 * reported once when the getter is created and then ignored by the budget.
 */
export function createCompactionTriggerAtGetter(
  read: () => number | undefined,
  logger: Pick<PiTurnRunnerLogger, 'warn'> | undefined,
): () => number | undefined {
  try {
    const initial = read();
    if (initial !== undefined && !isValidCompactionTriggerSetting(initial)) {
      logger?.warn?.(
        { event: 'context_compaction_trigger_config_ignored', value: initial },
        '[local-runtime-v2] contextManagement.compactionTriggerAt must be a ratio in (0, 1] or an integer token count above 1; using the built-in trigger',
      );
    }
  } catch {
    // The compactor treats an unreadable config as unset.
  }
  return read;
}

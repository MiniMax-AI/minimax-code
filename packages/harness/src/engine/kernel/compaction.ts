import type {
  AgentExecutionSnapshot,
  AgentHostCompactionDependencies,
} from '../../agent-host/contracts.js';
import { projectTurnRequestContext } from '../../agent-host/execution/ptc/compaction-reminder.js';
import {
  CheckpointImageFileWriter,
  createContextCompactors,
  createMainRequestProjection,
  type MainRequestProjection,
} from '../../compaction/index.js';
import type { HarnessCompactionScope, HarnessDependencies } from '../contracts.js';
import type { HarnessInstanceState } from './instance-state.js';
import { withModelCredentials } from './model-credential.js';

/** Compactors of one run plus the Host's Session-side compaction effects. */
export function createCompactionDependencies<TAgent extends AgentExecutionSnapshot>(
  dependencies: HarnessDependencies<TAgent>,
  scope: HarnessCompactionScope<TAgent>,
  state: HarnessInstanceState<TAgent>,
): AgentHostCompactionDependencies<TAgent> {
  const { compaction, observability } = dependencies;
  const { agent, artifacts } = scope;
  const host = scope.host.compaction;
  return {
    ...createContextCompactors({
      checkpointRequestMessages: compaction.checkpointRequestMessages,
      mainRequestMessages: createRunMainRequestProjection(scope).project,
      checkpointReminder: host.checkpointReminder,
      contextUsageAnchor: state.usageAnchor,
      checkpointState: host.checkpointState,
      logger: observability?.logger,
      imageFileWriter: new CheckpointImageFileWriter({
        writeImageArtifact: (input) => artifacts.writeImage(input),
        logger: observability?.logger,
      }),
      resolveEarlierFiles: artifacts.resolveEarlierFiles,
      getCompactionTriggerAt: state.compactionTriggerAt,
    }),
    preparation: withModelCredentials(agent.preparation, scope.model),
    control: host.control,
    ...state.compactionMetrics.wrap(
      { lifecycle: host.lifecycle, observer: host.observer },
      observability?.metricsClient,
      dependencies.policy.nowMs ?? Date.now,
    ),
    barrier: host.barrier,
    checkpointSharedPrefixEnabled: compaction.checkpointSharedPrefixEnabled,
    ...(compaction.compactionModel ? { compactionModel: compaction.compactionModel } : {}),
    metricsClient: observability?.metricsClient,
    usageAnchor: state.usageAnchor,
    segments: host.segments,
    ...(host.llmRetry ? { llmRetry: host.llmRetry } : {}),
    toolPreparation: {
      cliProductPolicy: dependencies.policy.cliProductPolicy,
      nativeDelete: dependencies.policy.nativeDelete,
      prepareBashTools: scope.host.tools.prepareBashTools,
    },
  };
}

/**
 * The main request's request-only steps after compaction: the Turn's request
 * context, the Host's Session filter, then the media guard. The shared-prefix
 * checkpoint request repeats the same projection.
 */
export function createRunMainRequestProjection<TAgent extends AgentExecutionSnapshot>(
  scope: HarnessCompactionScope<TAgent>,
): MainRequestProjection {
  return createMainRequestProjection(
    scope.host.compaction.requestMessages,
    projectTurnRequestContext,
  );
}

import { getLocalBashEnvironment } from '@mavis/agent-tools';

import type {
  LocalModelResolverLike,
  LocalModelResolverOptions,
} from '../../model-system/index.js';
import {
  LocalAgentConfigBuilder,
  LocalAgentPreparationService,
  type LocalAgentConfigBuilderOptions,
} from './preparation/index.js';

export interface NativeAgentPreparationOptions {
  readonly configBuilder: LocalAgentConfigBuilderOptions;
  readonly modelResolver: LocalModelResolverOptions;
}

export interface NativeLocalAgentPreparationOptions {
  readonly configBuilder: LocalAgentConfigBuilderOptions;
  readonly modelResolver: LocalModelResolverLike;
}

/** Builds the shared native config/model preparation used by AgentHost and title calls. */
export function createNativeLocalAgentPreparation(
  options: NativeLocalAgentPreparationOptions,
): LocalAgentPreparationService {
  // The prompt keeps the first answer of its process: every Turn of this
  // preparation composes the same `# Environment` block, so the system prompt
  // prefix stays byte-identical and a machine change mid-Session cannot shift it.
  let environment: ReturnType<typeof getLocalBashEnvironment> | undefined;
  return new LocalAgentPreparationService({
    configBuilder: new LocalAgentConfigBuilder({
      ...options.configBuilder,
      environment:
        options.configBuilder.environment ??
        (() => {
          environment ??= getLocalBashEnvironment();
          return environment;
        }),
    }),
    modelResolver: options.modelResolver,
  });
}

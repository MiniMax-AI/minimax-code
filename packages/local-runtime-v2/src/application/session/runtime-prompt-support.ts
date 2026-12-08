import type { PromptConfig } from '@mavis/config';
import type { PromptSnapshotSource } from '@mavis/agent-runtime';
import {
  initializeRuntimePromptSupport,
  type LocalPromptFileReader,
  type RuntimePromptSupport,
} from '../../service/prompt-config/index.js';

/** Keeps Prompt-specific wiring outside the shared service composition flow. */
export async function initializeRuntimeServicePromptSupport(input: {
  readonly runtimeOwnerKind?: string;
  readonly promptConfig: PromptConfig | undefined;
  readonly dataDir: string;
  readonly promptConfigKey?: Uint8Array;
  readonly plugin?: unknown;
  readonly agentService: Parameters<typeof initializeRuntimePromptSupport>[0]['agentService'] & {
    frozenPromptSource?(): Promise<PromptSnapshotSource | undefined>;
  };
  readonly promptFileReader?: LocalPromptFileReader;
}): Promise<RuntimePromptSupport> {
  const local = await input.agentService.frozenPromptSource?.();
  const support = await initializeRuntimePromptSupport({
    dataDir: input.dataDir,
    agentService: input.agentService,
    ...(input.promptFileReader ? { promptFileReader: input.promptFileReader } : {}),
  });
  return local ? { ...support, promptSnapshots: local } : support;
}

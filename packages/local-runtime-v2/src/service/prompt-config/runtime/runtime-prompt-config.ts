import {
  BoundedInternalTurnPromptReadRegistry,
  type InternalTurnPromptReadRegistry,
  type PromptSnapshotSource,
} from '@mavis/agent-runtime';

import type { PromptConfigService } from '../contracts.js';
import type { LocalPromptFileReader } from '../storage/prompt-file-reader.js';

export interface RuntimePromptConfigComposition {
  readonly snapshots: PromptSnapshotSource;
  ready(): Promise<void>;
  close(): Promise<void>;
  notifyAuthContextChanged(): void;
}

export interface RuntimePromptSupport {
  readonly promptConfig: RuntimePromptConfigComposition | undefined;
  readonly promptSnapshots: PromptSnapshotSource | undefined;
  readonly internalTurnPromptReads: InternalTurnPromptReadRegistry;
}

interface RuntimePromptConfigBindings {
  readonly promptSnapshots: {
    bind(source: PromptSnapshotSource | undefined): void;
  };
  readonly internalTurnPromptReads: {
    bind(registry: InternalTurnPromptReadRegistry | undefined): void;
  };
}

interface RuntimePromptConfigAgentBinding {
  bindPromptConfig(promptConfig: Pick<PromptConfigService, 'capture' | 'captureBuiltin'>): void;
}

export async function initializeRuntimePromptSupport(_input: {
  readonly enabled?: boolean;
  readonly dataDir: string;
  readonly promptConfigKey?: Uint8Array;
  readonly plugin?: unknown;
  readonly agentService: RuntimePromptConfigAgentBinding;
  readonly snapshotFactory?: unknown;
  readonly promptFileReader?: LocalPromptFileReader;
}): Promise<RuntimePromptSupport> {
  return {
    promptConfig: undefined,
    promptSnapshots: undefined,
    internalTurnPromptReads: new BoundedInternalTurnPromptReadRegistry(),
  };
}

export async function withRuntimePromptSupportRollback<T>(
  support: RuntimePromptSupport,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    support.internalTurnPromptReads.close();
    try {
      await support.promptConfig?.close();
    } catch {
      // Preserve the startup failure that made this support unreachable.
    }
    throw error;
  }
}

export function bindRuntimePromptSupport(
  bindings: RuntimePromptConfigBindings,
  support: RuntimePromptSupport,
): void {
  bindings.promptSnapshots.bind(support.promptSnapshots);
  bindings.internalTurnPromptReads.bind(support.internalTurnPromptReads);
}

export function createRuntimePromptLifecycle(input: {
  readonly promptConfig: RuntimePromptConfigComposition | undefined;
  readonly lifecycle: { ready(): Promise<void>; close(): Promise<void> };
  readonly bindings: RuntimePromptConfigBindings;
  readonly internalTurnPromptReads: InternalTurnPromptReadRegistry;
}): { ready(): Promise<void>; close(): Promise<void> } {
  let readyPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  return {
    ready: () => {
      readyPromise ??= (async () => {
        await input.promptConfig?.ready();
        await input.lifecycle.ready();
      })();
      return readyPromise;
    },
    close: () => {
      closePromise ??= closeRuntimePromptLifecycle(input);
      return closePromise;
    },
  };
}

async function closeRuntimePromptLifecycle(input: {
  readonly promptConfig: RuntimePromptConfigComposition | undefined;
  readonly lifecycle: { close(): Promise<void> };
  readonly bindings: RuntimePromptConfigBindings;
  readonly internalTurnPromptReads: InternalTurnPromptReadRegistry;
}): Promise<void> {
  let lifecycleFailure: unknown;
  try {
    await input.lifecycle.close();
  } catch (error) {
    lifecycleFailure = error;
  }
  input.bindings.promptSnapshots.bind(undefined);
  input.bindings.internalTurnPromptReads.bind(undefined);
  input.internalTurnPromptReads.close();
  let promptFailure: unknown;
  try {
    await input.promptConfig?.close();
  } catch (error) {
    promptFailure = error;
  }
  if (lifecycleFailure) throw lifecycleFailure;
  if (promptFailure) throw promptFailure;
}

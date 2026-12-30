import type { LocalSandboxInvocationIdentity } from '@mavis/agent-tools/desktop';

export interface HeavyCommandMemoryGateOptions {
  readonly minFreeBytes?: number;
  readonly maxWaitMs?: number;
  readonly pollMs?: number;
  readonly readFreeMemoryBytes?: () => number;
  readonly now?: () => number;
}

export interface HeavyCommandAcquireInput {
  readonly command: string;
  readonly identity: LocalSandboxInvocationIdentity;
  readonly signal?: AbortSignal;
}

export interface HeavyCommandPermit {
  readonly waitedMs: number;
  release(): void;
}

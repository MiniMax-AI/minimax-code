import type { RuntimeTool } from '@mavis/agent-core/tools';

import type { TurnStateLayerInput, TurnStateLayerPort } from '@mavis/harness';
import type { SegmentCompactionFeaturePorts } from '../compaction/segment/composition.js';
import type { SegmentTraceSink } from '../compaction/segment/ports.js';

/**
 * What a coordinating Agent's Turns read from the coordination owners, which are composed after
 * the Turn System and bind it once. Each part is read when it is used, so a Turn that runs before
 * the binding goes without it, and reaches only the Agents whose `x-mavis.coordination` declares
 * the matching capability.
 */
export interface CoordinatorTurnExtension {
  /** Tools of the memory pipeline, for a trusted Agent that declares `memoryPipeline`. */
  readonly memoryTools?: (
    input: Pick<TurnStateLayerInput, 'sessionId' | 'turnId' | 'agentName'>,
  ) => readonly RuntimeTool[];
  /** The memory block that closes the system prompt of an Agent that declares `memoryPipeline`. */
  readonly memoryPrompt?: (context: { readonly sessionId: string }) => Promise<string>;
  /** Delta block and frozen prefix of a main conversation whose Agent declares the snapshot reminder. */
  readonly turnState?: TurnStateLayerPort;
  /** What segment compaction reads and writes, for root conversations on the `segment` profile. */
  readonly segmentFeatures?: SegmentCompactionFeaturePorts;
  /** Records segment compaction's trace events; unbound, they go to the eval reporter only. */
  readonly segmentTrace?: SegmentTraceSink;
  /**
   * A user's context reset replaced the history outside the observed history
   * commits: the delivery baseline restarts and the frozen prefix is refreshed
   * (context reset spec 4.4).
   */
  readonly segmentReset?: (sessionId: string) => void;
}

/** The one late binding of the coordinator extension: the Host reads it, the composition binds it. */
export function createCoordinatorExtensionSlot(): {
  readonly read: () => CoordinatorTurnExtension | undefined;
  readonly bind: (extension: CoordinatorTurnExtension) => void;
} {
  let bound: CoordinatorTurnExtension | undefined;
  return {
    read: () => bound,
    bind: (extension) => {
      bound = extension;
    },
  };
}

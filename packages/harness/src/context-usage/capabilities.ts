import type { LLMModelConfig, PiEventWriter } from '@mavis/agent-core/pi-turn-runner';

import type { LocalContextUsageCapabilities } from '../agent-host/runner/local-agent-turn-runner.js';
import { contextUsageDiagnostics } from './context-usage-diagnostics.js';
import {
  ContextUsageTurnTracker,
  withContextUsageEventWriter,
} from './context-usage-turn-tracker.js';
import type { ContextUsageDebugMeasurement, PromptRange } from './context-usage-types.js';
import { createContextUsageRuntime } from './runtime.js';

export interface ContextUsageCapabilitiesHost {
  /** Whether this Host renders the current-context breakdown for its Turns. */
  readonly isEnabled: () => boolean;
  /** Outbound HTTP for the provider token counter; defaults to the global fetch. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * Provider diagnostics are the only way to tell a remote count from a BPE
 * fallback once a turn is over, and nothing else reads them. They are emitted
 * solely when the tracker produced them, which already carries the non-prod
 * build gate plus MAVIS_CONTEXT_USAGE_PROVIDER_DIAGNOSTICS=1 from the runtime.
 */
function reportProviderDiagnostics(measurement: ContextUsageDebugMeasurement): void {
  const diagnostics = measurement.providerDiagnostics;
  if (!diagnostics) return;
  contextUsageDiagnostics.info(
    {
      status: diagnostics.status,
      method: diagnostics.method,
      fullCountBasis: diagnostics.fullCountBasis,
      providerFullTokens: diagnostics.providerFullTokens,
      providerFullVsInputAnchorTokens: diagnostics.providerFullVsInputAnchorTokens,
      reconstructedFullTokens: diagnostics.reconstructedFullTokens,
      reconstructedFullVsExactTokens: diagnostics.reconstructedFullVsExactTokens,
      rawPreparedMinusProviderTokens: diagnostics.rawPreparedMinusProviderTokens,
      closureTokens: diagnostics.closureTokens,
      ...(diagnostics.error === undefined ? {} : { error: diagnostics.error }),
      stages: diagnostics.components.map((component) => ({
        kind: component.kind,
        source: component.source,
        providerTokens: component.providerTokens,
        rawPreparedTokens: component.rawPreparedTokens,
        estimatorMinusProviderTokens: component.estimatorMinusProviderTokens,
        ...(component.fallbackReason === undefined
          ? {}
          : { fallbackReason: component.fallbackReason }),
        ...(component.retryRecovered === undefined
          ? {}
          : { retryRecovered: component.retryRecovered }),
      })),
    },
    '[context-usage] provider diagnostics',
  );
}

export interface ContextUsageAttemptInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly promptRanges: readonly PromptRange[];
  readonly requiresProviderAnchor: boolean;
  readonly llm: LLMModelConfig;
  readonly eventWriter: PiEventWriter;
}

/**
 * Builds the Host-neutral Context Usage capability the Turn runner consumes:
 * each attempt gets a tracker that wraps the model stream and decorates the
 * completed assistant frame with the current-context snapshot.
 */
export function createContextUsageCapabilities(
  host: ContextUsageCapabilitiesHost,
): LocalContextUsageCapabilities {
  const contextUsageRuntime = createContextUsageRuntime({
    ...(host.fetchImpl ? { fetchImpl: host.fetchImpl } : {}),
  });
  return {
    isEnabled: host.isEnabled,
    prepareAttempt: (input: ContextUsageAttemptInput) => {
      const tracker = new ContextUsageTurnTracker(
        input.llm.model.contextWindow,
        input.promptRanges,
        reportProviderDiagnostics,
        contextUsageRuntime.calibrationCoordinator,
        contextUsageRuntime.providerDiagnosticCounter,
        input.requiresProviderAnchor,
      );
      return {
        llm: {
          ...input.llm,
          // count_tokens shares the turn's resolved fetch (managed gzip + 401 OAuth token refresh).
          streamFn: tracker.wrapStreamFn(input.llm.streamFn, input.llm.fetch),
        },
        eventWriter: withContextUsageEventWriter(input.eventWriter, tracker),
      };
    },
  };
}

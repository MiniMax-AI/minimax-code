import type { AllowedMetricName } from '@mavis/shared/local-runtime-logging/metrics';
import { getSandboxConfigDefaults, type SandboxConfig } from '@mavis/config';
import { resolveBashEnvPolicy } from '@mavis/agent-core/bash-subprocess-env';

import { createSrtMacosBackend } from './backend/srt-macos.js';
import type { SandboxBackendDescriptorForTest } from './backend/types.js';
import type { DeferredLocalSandboxBashOperationsFactory } from './contracts.js';
import {
  createDeferredLocalSandboxBashOperationsFactory,
  createSandboxBashOperationsFactory,
} from './deferred-port.js';
import { createSandboxEvalEventSink } from './observability/eval-adapter.js';
import type { SandboxEvalReporter } from './observability/contracts.js';
import { LocalSandboxService } from './local-sandbox-service.js';
import type {
  SandboxMetricsClient,
  SandboxObservabilityOptions,
} from './observability/sandbox-observability.js';
import type { SandboxConfigCommitWriter } from './config-commit.js';

interface LocalSandboxCompositionOptions {
  readonly sandboxConfig?: SandboxConfig;
  readonly dataDir?: string;
  readonly getSkipParentDeathGuard?: () => boolean;
  readonly evalReporter?: SandboxEvalReporter;
  readonly logger?: { info(fields: Record<string, unknown>, message: string): void };
  readonly eventSink?: SandboxObservabilityOptions['eventSink'];
  readonly log?: SandboxObservabilityOptions['log'];
  readonly sandboxOperationsFactory?: DeferredLocalSandboxBashOperationsFactory;
  readonly configWriter: SandboxConfigCommitWriter;
  readonly metrics?: Pick<SandboxMetricsClient, 'counter' | 'histogram'>;
  readonly nowMs?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly sandboxDescriptors?: readonly SandboxBackendDescriptorForTest[];
}

// Normal invocation stages are local-only events, and each one is repeated in the
// `stages` of `sandbox.invocation.finished`, so the runtime log skips them.
// `sandbox.invocation.started` still marks commands that never finish, and the
// abnormal stages (`process.spawn_failed`, `process.timeout`) are still logged.
const STAGE_EVENTS_SKIPPED_IN_LOG = new Set([
  'sandbox.policy.resolved',
  'sandbox.invocation.wrapped',
  'sandbox.exec.requested',
  'sandbox.process.started',
  'sandbox.process.command_dispatched',
  'sandbox.process.timer_started',
]);

const SRT_MACOS_BACKEND_DESCRIPTOR: SandboxBackendDescriptorForTest = Object.freeze({
  id: 'srt-macos',
  platform: 'darwin',
  priority: 100,
  create: () => createSrtMacosBackend(),
});

function buildMetricsAdapter(
  metrics: LocalSandboxCompositionOptions['metrics'],
): SandboxMetricsClient | undefined {
  if (!metrics) return undefined;
  return {
    counter: (name: AllowedMetricName, delta, labels) => metrics.counter(name, delta, labels),
    histogram: (name: AllowedMetricName, value, labels) => metrics.histogram(name, value, labels),
  };
}

function defaultEventLogger(
  logger: LocalSandboxCompositionOptions['logger'],
): NonNullable<SandboxObservabilityOptions['log']> {
  return (event) => {
    if (STAGE_EVENTS_SKIPPED_IN_LOG.has(event.event_type)) return;
    logger?.info({ ...event }, event.event_type);
  };
}

export function composeLocalSandboxService(
  input: LocalSandboxCompositionOptions,
): LocalSandboxService {
  const config =
    input.sandboxConfig ?? getSandboxConfigDefaults(input.platform ?? process.platform);
  const operationsFactory =
    input.sandboxOperationsFactory ??
    createDeferredLocalSandboxBashOperationsFactory(
      () => config.enabled,
      // Production always injects a shim-aware factory via runtime.ts, so this
      // fallback only serves tests/embedders. The v2 service layer must not
      // import v1 runtime values (depcruise: v1-runtime-values-only-runtime-or-index),
      // so the shim PATH policy cannot be resolved here.
      resolveBashEnvPolicy(),
      input.getSkipParentDeathGuard,
    );
  return initializeLocalSandboxService({
    config,
    dataDir: input.dataDir,
    operationsFactory,
    getSkipParentDeathGuard: input.getSkipParentDeathGuard,
    configWriter: input.configWriter,
    eventSink: input.eventSink ?? createSandboxEvalEventSink(input.evalReporter),
    log: input.log ?? defaultEventLogger(input.logger),
    metrics: buildMetricsAdapter(input.metrics),
    nowMs: input.nowMs,
    platform: input.platform,
    descriptors: input.sandboxDescriptors,
  });
}

function initializeLocalSandboxService(input: {
  readonly config: SandboxConfig;
  readonly dataDir?: string;
  readonly getSkipParentDeathGuard?: () => boolean;
  readonly eventSink?: SandboxObservabilityOptions['eventSink'];
  readonly log?: SandboxObservabilityOptions['log'];
  readonly operationsFactory: DeferredLocalSandboxBashOperationsFactory;
  readonly metrics?: SandboxMetricsClient;
  readonly nowMs?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly descriptors?: readonly SandboxBackendDescriptorForTest[];
  readonly configWriter: SandboxConfigCommitWriter;
}): LocalSandboxService {
  const service = new LocalSandboxService({
    config: input.config,
    dataDir: input.dataDir,
    configWriter: input.configWriter,
    observability: { metrics: input.metrics, eventSink: input.eventSink, log: input.log },
    ...(input.nowMs ? { now: input.nowMs } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    descriptors: input.descriptors ?? [SRT_MACOS_BACKEND_DESCRIPTOR],
  });
  input.operationsFactory.bind(
    createSandboxBashOperationsFactory(
      service,
      input.operationsFactory.resolveShell.bind(input.operationsFactory),
      input.getSkipParentDeathGuard,
    ),
  );
  return service;
}

import { createAgentRuntime, type AgentExtension, type AgentRuntime } from '@mavis/agent-runtime';

import { ContextCompactionAttemptFactory } from '../../agent-host/compaction/context-compaction.js';
import { assertAgentHostCapabilityAvailable } from '../../agent-host/empty-dependencies.js';
import { RequiredAgentEventDelivery } from '../../agent-host/events/required-agent-event-delivery.js';
import {
  DurableCanonicalHistoryStore,
  type DurableCanonicalHistoryProvider,
} from '../../agent-host/history/durable-canonical-history-store.js';
import { LocalPluginHooks } from '../../agent-host/assembly/local-turn-plugin-hooks.js';
import { disposePtcCompactionReminderSession } from '../../agent-host/execution/ptc/compaction-reminder.js';
import { disposeStaticFirstUserMessageSession } from '../../agent-host/execution/model-hooks/static-first-user-message.js';
import { PtcPrefixBaselines } from '../../agent-host/runner/observability/ptc-prefix-fingerprint.js';
import { disposeToolSearchSession } from '../../agent-host/tools/tool-search.js';
import { disposeSkillCatalogSession } from '../../agent-host/tools/skill-catalog-window.js';
import { resetPromptSectionBaseline } from '../../agent-host/runner/observability/prompt-section-change.js';
import {
  ContextUsageAnchorState,
  createCompactionTriggerAtGetter,
} from '../../compaction/index.js';
import type { AgentExecutionSnapshot } from '../../agent-host/contracts.js';
import type { HarnessDependencies, HostEventPorts } from '../contracts.js';
import { ActiveRunScopes } from './active-runs.js';
import { CompactionMetrics } from './compaction-metrics.js';
import type { OutputLimitRecovery } from '@mavis/agent-extension/output-limit-recovery';

import { createHarnessOutputLimitRecovery, withDefaultExtensions } from './default-extensions.js';

type InstanceDependencies<TAgent extends AgentExecutionSnapshot> = Pick<
  HarnessDependencies<TAgent>,
  'policy' | 'extensions' | 'compaction' | 'observability' | 'pools' | 'pluginHooks'
>;

/**
 * State one harness instance keeps across runs. Ordering state is memoized
 * per Host port object (WeakMap by identity), so it lives exactly as long as
 * the Host keeps that port and is never shared between two ports.
 */
export class HarnessInstanceState<TAgent extends AgentExecutionSnapshot = AgentExecutionSnapshot> {
  /** Scopes of the runs in flight; extensions read run capabilities through it. */
  readonly runs = new ActiveRunScopes<TAgent>();
  readonly usageAnchor: ContextUsageAnchorState;
  readonly compactionAttempts = new ContextCompactionAttemptFactory();
  /** Compaction metrics; attempt start times are kept across this instance's runs. */
  readonly compactionMetrics = new CompactionMetrics();
  readonly compactionTriggerAt: () => number | undefined;
  /** One Plugin Hook coordinator shared by every run, compaction and Session action. */
  readonly pluginHooks: LocalPluginHooks;
  readonly ptcPrefixBaselines = new PtcPrefixBaselines();
  /**
   * Output-limit recovery shared by the normal-turn extension and the
   * after-compaction request hook of every run, so both see the same Turn state.
   */
  readonly outputLimitRecovery: OutputLimitRecovery;
  private readonly histories = new WeakMap<
    DurableCanonicalHistoryProvider,
    DurableCanonicalHistoryStore
  >();
  private readonly deliveries = new WeakMap<HostEventPorts, RequiredAgentEventDelivery>();
  private readonly extensions: readonly AgentExtension[];
  private runtime: Promise<AgentRuntime> | undefined;

  constructor(private readonly dependencies: InstanceDependencies<TAgent>) {
    this.usageAnchor = dependencies.compaction.usageAnchor ?? new ContextUsageAnchorState();
    this.compactionTriggerAt = createCompactionTriggerAtGetter(
      dependencies.compaction.compactionTriggerAt,
      dependencies.observability?.logger,
    );
    this.pluginHooks = new LocalPluginHooks(dependencies.pluginHooks);
    this.outputLimitRecovery = createHarnessOutputLimitRecovery(dependencies.observability?.logger);
    // Built with the instance: an extension may read Host config once when it is created.
    this.extensions = withDefaultExtensions(
      dependencies.extensions?.(this.runs) ?? [],
      dependencies,
      this.runs,
      this.outputLimitRecovery,
    );
  }

  /** The normal-turn Agent runtime, initialized on first use. */
  agentRuntime(): Promise<AgentRuntime> {
    this.runtime ??= createAgentRuntime({ base: this.extensions });
    return this.runtime;
  }

  history(provider: DurableCanonicalHistoryProvider): DurableCanonicalHistoryStore {
    return memo(this.histories, provider, () => new DurableCanonicalHistoryStore(provider));
  }

  /** Required event delivery; it also settles history failures. */
  events(ports: HostEventPorts): RequiredAgentEventDelivery {
    assertAgentHostCapabilityAvailable(
      'history-failure-projector',
      typeof ports?.historyFailures?.projectHistoryFailure === 'function',
    );
    return memo(this.deliveries, ports, () => new RequiredAgentEventDelivery(ports));
  }

  async disposeSession(sessionId: string): Promise<void> {
    this.ptcPrefixBaselines.reset(sessionId);
    this.usageAnchor.reset(sessionId);
    resetPromptSectionBaseline(sessionId);
    // Process-wide Session state of Tool Search, the skill catalog window and the PTC compaction reminder.
    disposeToolSearchSession(sessionId);
    disposeStaticFirstUserMessageSession(sessionId);
    disposeSkillCatalogSession(sessionId);
    disposePtcCompactionReminderSession(sessionId);
    await Promise.all([
      this.disposeRuntimeSession(sessionId),
      this.dependencies.pools.disposeSession(sessionId),
    ]);
  }

  /**
   * Releases what the instance owns: its Plugin Hook coordinator. The Host's
   * pools and extensions stay with the Host.
   */
  async release(): Promise<void> {
    await this.pluginHooks.dispose();
  }

  private async disposeRuntimeSession(sessionId: string): Promise<void> {
    let runtime: AgentRuntime | undefined;
    try {
      runtime = await this.runtime;
    } catch {
      // A runtime that failed to initialize holds no Session state.
      return;
    }
    runtime?.disposeSession(sessionId);
  }
}

function memo<K extends object, V>(cache: WeakMap<K, V>, key: K, create: () => V): V {
  let value = cache.get(key);
  if (value === undefined) {
    value = create();
    cache.set(key, value);
  }
  return value;
}

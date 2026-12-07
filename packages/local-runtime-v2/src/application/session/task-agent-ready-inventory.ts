import type { AgentExecutionProfile, SubagentTelemetryHost } from '../../service/agent/index.js';
import {
  createSubagentModelRuleRuntime,
  type SubagentModelRuleRuntime,
} from '../../service/model-system/index.js';
import type { InitializedMcpService } from '../../service/mcp/index.js';
import type { InitializedPluginService } from '../../service/plugin-system/index.js';
import type { SessionRecord } from '../../service/session-system/index.js';
import {
  withUserQuestionTools,
  type AgentHostTurnCapabilityLifecycle,
  type ProductionAgentPreparation,
  type ProductionAgentProductCapabilities,
} from '../../service/turn-system/index.js';
import { createDispatchModelLoginCheck } from './dispatch-model-login-check.js';
import {
  createTaskAgentBindingCaptureCoordinator,
  type TaskAgentBindingCaptureCoordinator,
  type TaskAgentBindingCaptureOptions,
  type TaskAgentCapabilityInventory,
} from './task-agent-binding-capture.js';

interface TaskAgentBindingCaptureSink {
  bindTaskAgentBindingCapture(capture: TaskAgentBindingCaptureCoordinator): void;
}

interface TaskAgentBindingCaptureRuntimeInput {
  readonly agentService: TaskAgentBindingCaptureOptions['agentService'];
  readonly product: ProductionAgentProductCapabilities;
  readonly preparation: Pick<ProductionAgentPreparation, 'resolveModel'>;
  readonly turnCapabilities: AgentHostTurnCapabilityLifecycle;
  readonly sessionSystem: {
    readonly sessions: { readonly records: TaskAgentBindingCaptureSink };
  };
  readonly options: {
    readonly runtimeOwnerKind?: string;
    readonly capabilityProfile?: 'cli';
    /** Best-effort counter sink for subagent model rule decisions. */
    readonly telemetry?: SubagentTelemetryHost;
    /** Overrides the Apollo-backed rules cache (tests and alternate hosts). */
    readonly subagentModelRules?: SubagentModelRuleRuntime;
    /**
     * The host the Task tools already report `subagent.*` counters on; subagent model rule
     * decisions reuse it so production needs no second reporter.
     */
    readonly compatibility?: {
      readonly extensionTaskHost?: () => SubagentTelemetryHost | undefined;
    };
  };
}

interface TaskAgentBindingCaptureServices {
  readonly plugin: InitializedPluginService;
  readonly mcp: InitializedMcpService;
}

type TaskAgentBindingCaptureDiagnostics = NonNullable<
  TaskAgentBindingCaptureOptions['diagnostics']
>;

/** Binds the ready-inventory Task capture after plugin and MCP owners exist. */
export function bindTaskAgentBindingCapture(
  input: TaskAgentBindingCaptureRuntimeInput,
  services: TaskAgentBindingCaptureServices,
  diagnostics: TaskAgentBindingCaptureDiagnostics,
): void {
  input.sessionSystem.sessions.records.bindTaskAgentBindingCapture(
    createTaskAgentBindingCaptureCoordinator({
      agentService: input.agentService,
      subagentModelRules:
        input.options.subagentModelRules ??
        createSubagentModelRuleRuntime({ config: input.product.preparation.configBuilder.config }),
      ...(input.options.telemetry
        ? { subagentTelemetry: input.options.telemetry }
        : lazyTaskTelemetryHost(input.options.compatibility?.extensionTaskHost)),
      config: input.product.preparation.configBuilder.config,
      inventory: createTaskAgentReadyInventory({
        product: input.product,
        turnCapabilities: input.turnCapabilities,
        plugin: services.plugin,
        mcp: services.mcp,
      }),
      diagnostics,
      modelLoginCheck: createDispatchModelLoginCheck(input.preparation),
      ...(input.options.runtimeOwnerKind
        ? { runtimeOwnerKind: input.options.runtimeOwnerKind }
        : {}),
      ...(input.options.capabilityProfile
        ? { capabilityProfile: input.options.capabilityProfile }
        : {}),
    }),
  );
}

/**
 * The Task tools already report `subagent.*` counters through the host they run
 * on; subagent model rule decisions reuse that same host so production needs no
 * second reporter. Resolved per emission because the host is bound after
 * services compose, and a host that cannot be reached must stay silent.
 */
function lazyTaskTelemetryHost(resolve: (() => SubagentTelemetryHost | undefined) | undefined): {
  subagentTelemetry?: SubagentTelemetryHost;
} {
  if (!resolve) return {};
  const host = (): SubagentTelemetryHost | undefined => {
    try {
      return resolve();
    } catch {
      return undefined;
    }
  };
  return {
    subagentTelemetry: {
      get metrics() {
        return host()?.metrics;
      },
      get emitBusEvent() {
        return host()?.emitBusEvent;
      },
    },
  };
}

/** Captures the ready Desktop capability generation used to freeze a new Task. */
function createTaskAgentReadyInventory(input: {
  readonly product: ProductionAgentProductCapabilities;
  readonly turnCapabilities: AgentHostTurnCapabilityLifecycle;
  readonly plugin: InitializedPluginService;
  readonly mcp: InitializedMcpService;
}): TaskAgentCapabilityInventory {
  return {
    capture: ({ session, profile }) => capture(input, session, profile),
  };
}

async function capture(
  input: Parameters<typeof createTaskAgentReadyInventory>[0],
  session: SessionRecord,
  profile: AgentExecutionProfile,
) {
  // Historical Task recovery can create a frozen binding before the Task's
  // first real Turn. Use the same ready capability owners that Turn admission
  // leases, rather than sampling stale configuration.
  await Promise.all([input.plugin.ready(), input.mcp.ready()]);
  const turnId = `session-agent-capture:${session.sessionId}:${profile.exactOwnerName}`;
  const lease = await input.turnCapabilities.acquire({ sessionId: session.sessionId, turnId });
  try {
    const builtinCapabilities = input.product.capabilities
      ? await input.product.capabilities.resolve(profile.exactOwnerName)
      : undefined;
    const resolved = await input.product.toolSources.resolve({
      session,
      turnId,
      resourceAgentName: profile.resourceReadRef,
      ...(builtinCapabilities ? { builtinCapabilities } : {}),
      toolsDisabled: process.env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS === '1',
      // Background Task children never inherit a foreground Plugin reference.
      computerUseActive: false,
      ...(lease.capabilities ? { desktopCapabilities: lease.capabilities } : {}),
    });
    const runtimeSkills = await input.product.preparation.configBuilder.skills.listRuntimeSkills(
      skillReadScope(session, profile),
    );
    return {
      // The Turn builds ask_user/request_feature_enable from the question port
      // the same way, so the captured ceiling names them.
      sources: withUserQuestionTools(resolved),
      ...(lease.capabilities ? { desktopCapabilities: lease.capabilities } : {}),
      skills: runtimeSkills.skills.map((skill) => ({
        name: skill.name,
        ...(skill.sourceType === undefined ? {} : { sourceType: skill.sourceType }),
      })),
    };
  } finally {
    lease.release();
  }
}

/** A frozen owner without an Agent row (Plugin Agent) must not resolve Agent resources. */
function skillReadScope(session: SessionRecord, profile: AgentExecutionProfile) {
  return {
    agentName: profile.resourceReadRef,
    workspaceDir: session.workspaceDir,
    ...(profile.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(profile.skipAgentResolution ? { skipAgentResolution: true } : {}),
  };
}

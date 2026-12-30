import type { RuntimeTool } from '@mavis/agent-core/tools';

import type { AgentHostTurnHostBinding } from '../turn-capability-lifecycle.js';

export type HostCapabilitySurface = 'interactive' | 'task-child' | 'cli';

export interface HostCapabilityAdapter {
  readonly capability: {
    readonly id: string;
    readonly version: number;
  };
  selectTarget?(tools: readonly RuntimeTool[]): RuntimeTool | undefined;
  /** A native capability may expose several independently named tools. */
  selectTargets?(tools: readonly RuntimeTool[]): readonly RuntimeTool[];
  /** Maps an execution profile to this capability's Binding surface; never grants host access. */
  resolveBindingSurface?(surface: HostCapabilitySurface): HostCapabilitySurface;
  /** Exact input contract when a compact target validates more than its outer schema. */
  describeInput?(target: RuntimeTool): RuntimeTool['def']['schema'];
  /** List the required Skills in the deferred catalog in place of individual tool names. */
  readonly discoverViaSkill?: boolean;
  /** Host-owned public tool factory, called only after Binding admission; omitted means gateway. */
  exposeTool?(binding: HostCapabilityReferenceTarget): RuntimeTool;
}

export interface HostCapabilityReferenceTarget {
  readonly tool: RuntimeTool;
  readonly pluginName: string;
  readonly requiredSkillRuntimeNames: readonly string[];
  readonly inputSchema: RuntimeTool['def']['schema'];
}

export interface HostCapabilityPrepareInput {
  readonly tools: readonly RuntimeTool[];
  readonly bindings: readonly AgentHostTurnHostBinding[];
  readonly surface: HostCapabilitySurface;
  readonly availableSkillRuntimeNames: ReadonlySet<string>;
  /**
   * PTC Turn: a capability with no `exposeTool` is published under its target's
   * own name instead of behind a `tool_ref` the gateway would have to route.
   */
  readonly ptc?: boolean;
}

export interface PreparedHostCapabilities {
  readonly publicTools: readonly RuntimeTool[];
  readonly referenceRegistry: ReadonlyMap<string, HostCapabilityReferenceTarget>;
  /**
   * References whose target this Turn publishes under its own name (PTC): the
   * gateway routes nothing, but loading the Skill still discloses the contract.
   */
  readonly disclosedReferences?: ReadonlyMap<string, HostCapabilityReferenceTarget>;
}

export interface HostCapabilityResolver {
  /** Host-owned catalog policy. False creates the gateway only for real refs/deferred tools. */
  readonly reserveInlineGateway?: boolean;
  prepare(input: HostCapabilityPrepareInput): PreparedHostCapabilities;
}

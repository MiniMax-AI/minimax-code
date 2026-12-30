import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { AgentHostPluginHookHandler } from '../plugin-hook-contracts.js';

export type AgentHostPluginHostCapability = 'computer-use';

export interface AgentHostTurnSkillCapability {
  readonly pluginName: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly location: string;
  readonly sourceKind: string;
}

export interface AgentHostTurnPluginCapability {
  readonly name: string;
  readonly version?: string;
  readonly source: 'official' | 'builtin' | 'local';
  /**
   * Marketplace segment of the Plugin's id `<name>@<marketplace>`. Absent
   * derives it from `source`; a LOCAL Plugin from a user-added marketplace
   * carries that marketplace's name.
   */
  readonly marketplace?: string;
  readonly hostCapabilities?: readonly AgentHostPluginHostCapability[];
  readonly iconUrl?: string;
  readonly darkIconUrl?: string;
  readonly displayName?: string;
  readonly iconPath?: string;
  readonly appProviders: readonly string[];
}

export interface AgentHostTurnHostBinding {
  readonly pluginName: string;
  readonly packageDigest: string;
  readonly bindingId: string;
  readonly logicalToolName: string;
  readonly hostCapability: {
    readonly id: string;
    readonly version: number;
  };
  readonly toolRef: string;
  readonly requiredSkillRuntimeNames: readonly string[];
  readonly allowedSurfaces: readonly 'interactive'[];
}

/**
 * Plugin subagent definition (official or LOCAL package) frozen with this
 * generation. Selectors use the Custom Agent encoding: `undefined` inherits,
 * `[]` explicitly disables.
 */
export interface AgentHostTurnPluginAgent {
  /** Task target `<plugin>:<agent>`. */
  readonly scopedName: string;
  readonly pluginName: string;
  /** Marketplace segment of the owning Plugin's id; absent means `local`. */
  readonly pluginMarketplace?: string;
  readonly agentName: string;
  readonly sourceFormat: 'minimax' | '\u0063\u006c\u0061\u0075\u0064\u0065';
  /** Whether the owning package came from the official Marketplace or a LOCAL import. */
  readonly origin: 'official' | 'local';
  readonly packageDigest: string;
  readonly pluginRoot: string;
  readonly description: string;
  readonly displayName?: string;
  readonly pluginIconUrl?: string;
  readonly pluginDarkIconUrl?: string;
  /** Unsubstituted Markdown body. */
  readonly systemPrompt: string;
  readonly model?: string;
  /** Follow tier; mutually exclusive with `model`. Absent = Auto. */
  readonly modelMode?: 'follow';
  readonly effort?: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly mcpServers?: readonly string[];
  readonly skills?: readonly string[];
  readonly extensionSkills?: readonly string[];
  /** MCP server names this Plugin package declares, whether or not they published tools. */
  readonly declaredMcpServers?: readonly string[];
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export interface AgentHostTurnPluginAgentRoster {
  list(): readonly AgentHostTurnPluginAgent[];
  /** Case-insensitive `<plugin>:<agent>` lookup within this Turn lease. */
  resolve(scopedName: string): AgentHostTurnPluginAgent | undefined;
}

export function createPluginAgentRoster(
  agents: readonly AgentHostTurnPluginAgent[],
): AgentHostTurnPluginAgentRoster {
  const byName = new Map(agents.map((agent) => [pluginAgentKey(agent.scopedName), agent]));
  return Object.freeze({
    list: () => agents,
    resolve: (scopedName: string) => byName.get(pluginAgentKey(scopedName)),
  });
}

/** Scoped-name key of the Plugin Agent roster; grant matching uses the same one. */
export function pluginAgentKey(name: string): string {
  return name.trim().normalize('NFKC').toLowerCase();
}

export type AgentHostTurnToolMode = 'omit' | 'inline' | 'tool_search';

/**
 * What a Plugin's contribution runs as. The tier alone decides whether its MCP tools inherit
 * allow rules, which store its extension writes and which host activation serves it; the same
 * content under another tier or source is another activation.
 */
export interface ActivationIdentity {
  readonly pluginId: string;
  readonly tier: 'installed' | 'preview';
  /** Plugin package source, e.g. `LOCAL_MINIMAX`, or `LOCAL_PREVIEW` for a session preview. */
  readonly source: string;
  /** Digest of the package content (for an extension, its artifact digest). */
  readonly artifactDigest: string;
}

/** Rule identity `(plugin, declared server, tool)` of a Plugin MCP tool, as permission matches it. */
export interface PluginMcpRuleSubject {
  readonly plugin: string;
  readonly server: string;
  readonly tool: string;
  /** `false` for a preview: only an allow granted in its own session applies. */
  readonly inheritAllow: boolean;
}

/**
 * The rule subject of a Plugin MCP tool for every caller — the agent and an extension's
 * `ctx.mcp.call` — from the activation that publishes its server.
 */
export function pluginMcpRuleSubject(
  publisher: Pick<ActivationIdentity, 'pluginId' | 'tier'>,
  server: string,
  tool: string,
): PluginMcpRuleSubject {
  return { plugin: publisher.pluginId, server, tool, inheritAllow: publisher.tier !== 'preview' };
}

export interface AgentHostTurnRuntimeToolBinding {
  readonly kind: 'app' | 'mcp';
  readonly source: string;
  readonly pluginName?: string;
  /** Original remote tool identity, independent of its allocated runtime alias. */
  readonly mcpToolName?: string;
  readonly toolMode?: AgentHostTurnToolMode;
  /** The Plugin activation that publishes this MCP tool. */
  readonly activation?: ActivationIdentity;
  readonly tool: RuntimeTool;
}

/** Immutable Plugin/App/MCP projection captured for exactly one v2 execution. */
export interface AgentHostTurnCapabilityView {
  /** A channel or cron turn addressed to a local main conversation can edit its document in the background. */
  readonly canvasDocumentOnly?: boolean;
  readonly revision: string;
  readonly plugins: readonly AgentHostTurnPluginCapability[];
  readonly skills: readonly AgentHostTurnSkillCapability[];
  readonly runtimeTools: readonly RuntimeTool[];
  readonly runtimeToolBindings: readonly AgentHostTurnRuntimeToolBinding[];
  readonly hostBindings?: readonly AgentHostTurnHostBinding[];
  readonly hooks?: readonly AgentHostPluginHookHandler[];
  readonly agents?: readonly AgentHostTurnPluginAgent[];
}

export interface AgentHostTurnCapabilityProvider {
  waitUntilReady(options?: { readonly allowPendingPublication: boolean }): Promise<void>;
  /** With a session: that session's view (its preview overlay applied). */
  captureTurnCapabilities(input?: { readonly sessionId: string }): AgentHostTurnCapabilityView;
  retainTurnCapabilities?(capabilities: AgentHostTurnCapabilityView): void;
  releaseTurnCapabilities?(capabilities: AgentHostTurnCapabilityView): void;
  onHostIdle(): void;
}

export interface AgentHostTurnPublicationPort {
  readonly activeTurnCount: number;
  tryPublish(publish: () => Promise<void>): Promise<void> | undefined;
}

export interface AgentHostTurnCapabilityLease {
  readonly capabilities?: AgentHostTurnCapabilityView;
  release(): boolean;
}

interface PublicationGate {
  readonly token: object;
  readonly promise: Promise<void>;
}

interface InFlightTurn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly capabilities?: AgentHostTurnCapabilityView;
}

/**
 * Owns the v2 execution/publication boundary. TurnSystem remains the authority
 * for session admission; this lifecycle leases the capability generation
 * captured by every accepted execution while allowing a newer generation to
 * publish atomically for subsequently admitted turns.
 */
export class AgentHostTurnCapabilityLifecycle {
  private excludedPlugins?: (sessionId: string) => Promise<readonly string[]>;
  private provider: AgentHostTurnCapabilityProvider | undefined;
  private publicationGate: PublicationGate | undefined;
  private readonly inFlight = new Map<object, InFlightTurn>();

  attach(
    provider: AgentHostTurnCapabilityProvider,
    excludedPlugins?: (sessionId: string) => Promise<readonly string[]>,
  ): AgentHostTurnPublicationPort {
    if (this.provider) throw new Error('AgentHost turn capability provider is already attached');
    this.provider = provider;
    if (excludedPlugins) this.excludedPlugins = excludedPlugins;
    const activeTurnCount = () => this.inFlight.size;
    return {
      get activeTurnCount() {
        return activeTurnCount();
      },
      tryPublish: (publish) => this.tryPublish(publish),
    };
  }

  async acquire(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly captureCapabilities?: boolean;
    readonly beforeCapabilityCapture?: () => void;
  }): Promise<AgentHostTurnCapabilityLease> {
    const provider = this.provider;
    const allowPendingPublication = [...this.inFlight.values()].some(
      (turn) => turn.sessionId === input.sessionId,
    );
    if (provider) await provider.waitUntilReady({ allowPendingPublication });
    const excluded =
      provider && input.captureCapabilities !== false && this.excludedPlugins
        ? await this.excludedPlugins(input.sessionId)
        : [];
    await this.waitForPublication();

    // No await below this point: capture + registration is one JS critical section.
    input.beforeCapabilityCapture?.();
    const capabilities =
      provider && input.captureCapabilities !== false
        ? omitPlugins(provider.captureTurnCapabilities({ sessionId: input.sessionId }), excluded)
        : undefined;
    if (capabilities) provider?.retainTurnCapabilities?.(capabilities);
    const token = {};
    const turn = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      ...(capabilities ? { capabilities } : {}),
    };
    this.inFlight.set(token, turn);
    return {
      ...(capabilities ? { capabilities } : {}),
      release: () => this.release(token, turn),
    };
  }

  /** Capability views captured by this Session's in-flight executions. */
  capturedCapabilities(sessionId: string): readonly AgentHostTurnCapabilityView[] {
    return [...this.inFlight.values()].flatMap((turn) =>
      turn.sessionId === sessionId && turn.capabilities ? [turn.capabilities] : [],
    );
  }

  private release(token: object, turn: InFlightTurn): boolean {
    if (this.inFlight.get(token) !== turn) return false;
    this.inFlight.delete(token);
    if (turn.capabilities) this.provider?.releaseTurnCapabilities?.(turn.capabilities);
    if (this.inFlight.size === 0) this.provider?.onHostIdle();
    return true;
  }

  private async waitForPublication(): Promise<void> {
    for (;;) {
      const gate = this.publicationGate;
      if (!gate) return;
      await gate.promise;
    }
  }

  private tryPublish(publish: () => Promise<void>): Promise<void> | undefined {
    if (this.publicationGate) return undefined;
    const token = {};
    const startSignal = createDeferredSignal();
    const completion = runPublication(startSignal.promise, publish);
    const gate = this.settlePublication(token, completion);
    this.publicationGate = { token, promise: gate };
    startSignal.resolve();
    return completion;
  }

  private async settlePublication(token: object, completion: Promise<void>): Promise<void> {
    try {
      await completion;
    } catch {
      // The caller observes publication failure; execution admission only waits for settlement.
    } finally {
      if (this.publicationGate?.token === token) {
        this.publicationGate = undefined;
        if (this.inFlight.size === 0) this.provider?.onHostIdle();
      }
    }
  }
}

async function runPublication(
  startSignal: Promise<void>,
  publish: () => Promise<void>,
): Promise<void> {
  await startSignal;
  await publish();
}

function createDeferredSignal(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function omitPlugins(
  view: AgentHostTurnCapabilityView,
  names: readonly string[],
): AgentHostTurnCapabilityView {
  if (!names.length || !view.plugins.some((plugin) => names.includes(plugin.name))) return view;
  const keep = (entry: { readonly pluginName?: string }) =>
    !entry.pluginName || !names.includes(entry.pluginName);
  const removed = new Set(
    view.runtimeToolBindings.filter((binding) => !keep(binding)).map((binding) => binding.tool),
  );
  return Object.freeze({
    ...view,
    plugins: Object.freeze(view.plugins.filter((plugin) => !names.includes(plugin.name))),
    skills: Object.freeze(view.skills.filter(keep)),
    runtimeTools: Object.freeze(view.runtimeTools.filter((tool) => !removed.has(tool))),
    runtimeToolBindings: Object.freeze(view.runtimeToolBindings.filter(keep)),
    hostBindings: Object.freeze((view.hostBindings ?? []).filter(keep)),
    hooks: Object.freeze((view.hooks ?? []).filter(keep)),
    agents: Object.freeze((view.agents ?? []).filter(keep)),
  });
}

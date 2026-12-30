import type { RuntimeTool } from '@mavis/agent-core/tools';

interface DesktopTurnSkillCapability {
  readonly pluginName: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly location: string;
  readonly sourceKind: string;
}

interface DesktopTurnPluginCapability {
  readonly name: string;
  readonly displayName?: string;
  readonly iconPath?: string;
  readonly appProviders: readonly string[];
}

type DesktopTurnToolMode = 'omit' | 'inline' | 'tool_search';

interface DesktopTurnRuntimeToolBinding {
  readonly kind: 'app' | 'mcp';
  readonly source: string;
  readonly pluginName?: string;
  /** Connector/App 工具加载方式；缺省值继续按 inline 处理。 */
  readonly toolMode?: DesktopTurnToolMode;
  readonly tool: RuntimeTool;
}

/** A Plugin's Host Binding, as the v2 capability view carries it. */
interface DesktopTurnHostBinding {
  readonly pluginName: string;
  readonly hostCapability: {
    readonly id: string;
    readonly version: number;
  };
}

/** Read-only v2 capability projection consumed by retained v1 product adapters. */
export interface DesktopTurnCapabilityView {
  /** A channel or cron turn addressed to a local main conversation can edit its document in the background. */
  readonly canvasDocumentOnly?: boolean;
  readonly revision: string;
  readonly plugins: readonly DesktopTurnPluginCapability[];
  readonly skills: readonly DesktopTurnSkillCapability[];
  readonly runtimeTools: readonly RuntimeTool[];
  readonly runtimeToolBindings: readonly DesktopTurnRuntimeToolBinding[];
  readonly hostBindings?: readonly DesktopTurnHostBinding[];
}

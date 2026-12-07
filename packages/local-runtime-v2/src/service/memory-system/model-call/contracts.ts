import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, Model, Tool } from '@earendil-works/pi-ai';

export type MemoryModelKind = 'capture' | 'consolidation' | 'migration';

interface MemoryToolLoopRequestBase {
  readonly kind: MemoryModelKind;
  readonly modelName: string;
  readonly reasoningEffort: 'low' | 'medium' | 'high';
  readonly systemPrompt: string;
  readonly briefing: string;
  readonly tools: readonly MemoryLoopTool[];
  readonly maxOutputTokens: number;
  readonly signal: AbortSignal;
}

/** 原轮次循环：按完整轮次计预算，被长度截断的回复也占一轮。 */
export interface MemoryTurnLoopRequest extends MemoryToolLoopRequestBase {
  readonly executionMode?: undefined;
  readonly maxTurns: number;
}

/** 整理用独立 Agent 与上下文压缩：按物理模型请求计预算，压缩请求与上游重试都计入。 */
export interface MemoryConsolidationAgentRequest extends MemoryToolLoopRequestBase {
  readonly executionMode: 'consolidation-agent';
  readonly maxRequests: number;
}

/** runToolLoop 的请求形状；工具执行器由 ModelGateway 绑定边界后传入。两种循环的预算单位不同，字段名也不同。 */
export type MemoryToolLoopRequest = MemoryTurnLoopRequest | MemoryConsolidationAgentRequest;

interface MemoryLoopTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Tool['parameters'];
  execute(args: Record<string, unknown>): Promise<{
    readonly text: string;
    readonly isError?: boolean;
  }>;
}

export type MemoryToolLoopResult = { readonly status: 'completed' | 'agent-limit-exceeded' };

/** 整理 Agent 只声明所需能力；装配层注入 Runtime 已有的压缩实现。reminder 是压缩后补回的接续消息。 */
export type MemoryContextCompactorFactory = (
  reminder: () => AgentMessage,
) => (input: {
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly thinkingLevel: 'low' | 'medium' | 'high';
  readonly maxTokens: number;
  readonly signal: AbortSignal;
}) => Promise<readonly AgentMessage[] | undefined>;

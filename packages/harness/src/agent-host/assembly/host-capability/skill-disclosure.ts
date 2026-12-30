import type { RuntimeTool, ToolExecutionContext } from '@mavis/agent-core/tools';
import type { PiOnLlmCallPreparedHook, PiTurnHooks } from '@mavis/agent-core/pi-turn-runner';

import type { HostCapabilityReferenceTarget } from './contracts.js';

const HOST_SKILL_CONTRACTS = Symbol('host-skill-contracts');

function hasHostSkillContracts(tools: readonly RuntimeTool[]): boolean {
  return tools.some((tool) => Reflect.get(tool, HOST_SKILL_CONTRACTS) === true);
}

export interface HostSkillContractContext extends ToolExecutionContext {
  /** Complete contracts in the latest model request, not durable load receipts. */
  readonly hostToolContracts?: ReadonlySet<string>;
}

/** Bind before either runner path assembles its hooks and per-call tool contexts. */
export function withHostSkillContractContext<
  T extends {
    readonly tools?: readonly RuntimeTool[];
    readonly hooks?: PiTurnHooks;
    readonly toolContext?: HostSkillContractContext;
  },
>(input: T): T {
  if (!input.toolContext || !hasHostSkillContracts(input.tools ?? [])) return input;
  const observation = createHostSkillContractObservation();
  return {
    ...input,
    hooks: {
      ...input.hooks,
      onLlmCallPreparedHook: [
        ...(input.hooks?.onLlmCallPreparedHook ?? []),
        observation.onPrepared,
      ],
    },
    toolContext: { ...input.toolContext, hostToolContracts: observation.contracts },
  };
}

/** Rebuild after request projection/compaction; a summary or result metadata is not a schema. */
function createHostSkillContractObservation(): {
  readonly contracts: ReadonlySet<string>;
  readonly onPrepared: PiOnLlmCallPreparedHook;
} {
  const contracts = new Set<string>();
  return {
    contracts,
    onPrepared({ messages }) {
      contracts.clear();
      for (const message of messages) {
        if (message.role !== 'toolResult' || message.toolName !== 'skill' || message.isError) {
          continue;
        }
        for (const part of message.content) {
          if (part.type !== 'text') continue;
          disclosedContracts(part.text).forEach((entry) => contracts.add(entry));
        }
      }
    },
  };
}

function disclosedContracts(text: string): string[] {
  const marker = text.lastIndexOf('## Host tool contracts\n');
  if (marker < 0) return [];
  const block = text.slice(marker);
  const json = block.slice(block.indexOf('\n', block.indexOf('\n') + 1) + 1);
  try {
    const entries: unknown = JSON.parse(json);
    return Array.isArray(entries) ? entries.map((entry) => JSON.stringify(entry)) : [];
  } catch {
    // Truncated/spilled results must disclose again when the Skill is read.
    return [];
  }
}

/** Disclose admitted contracts as tool-result data, never as Skill file text or tools[] definitions. */
export function withHostSkillContracts(
  tools: readonly RuntimeTool[],
  references: ReadonlyMap<string, HostCapabilityReferenceTarget>,
  options: {
    /** PTC Turn: the target is called by name inside run_code, not through a tool_ref. */
    readonly ptc?: boolean;
  } = {},
): readonly RuntimeTool[] {
  if (references.size === 0) return tools;
  return tools.map((tool) =>
    tool.def.name !== 'skill'
      ? tool
      : {
          ...tool,
          [HOST_SKILL_CONTRACTS]: true,
          impl: {
            async execute(ctx: HostSkillContractContext, input, signal, onUpdate) {
              const result = await tool.impl.execute(ctx, input, signal, onUpdate);
              const details = result.details;
              const name = requestedSkillName(input);
              if (
                result.isError ||
                details?.kind !== 'skill' ||
                details.source !== 'desktop-plugin' ||
                details.found !== true ||
                details.readable !== true ||
                details.skill !== name
              ) {
                return result;
              }
              const contracts = [...references]
                .filter(
                  ([, target]) =>
                    name !== undefined && target.requiredSkillRuntimeNames.includes(name),
                )
                .map(([toolRef, target]) =>
                  options.ptc
                    ? {
                        tool_name: target.tool.def.name,
                        arguments_schema: target.inputSchema,
                        call: `await tools[${JSON.stringify(target.tool.def.name)}](args)`,
                      }
                    : {
                        tool_ref: toolRef,
                        arguments_schema: target.inputSchema,
                        arguments_transport: 'arguments_json' as const,
                      },
                );
              if (contracts.length === 0) return result;
              const missing = contracts.filter(
                (contract) => !ctx.hostToolContracts?.has(JSON.stringify(contract)),
              );
              if (missing.length === 0) {
                const refs = contracts.map((contract) => contract.tool_name ?? contract.tool_ref);
                const text = `Host tool contracts already present in the current context: ${refs.join(', ')}.`;
                return {
                  ...result,
                  text: `${result.text}\n\n${text}`,
                  content: [...result.content, { type: 'text' as const, text }],
                  details: { ...details, hostToolContractRefs: refs },
                };
              }
              const text = `## Host tool contracts
${
  options.ptc
    ? 'Host-generated for this turn, separate from the Skill file. Call each tool inside run_code exactly as its call field shows, with an object matching arguments_schema. Keep arrays, booleans, and numbers as their native JSON types. These schemas do not grant permission; runtime safety checks still apply.'
    : 'Host-generated for this turn, separate from the Skill file. Call mcp_invoke with the exact tool_ref, omit arguments, and set arguments_json to a JSON-encoded object matching arguments_schema. Keep arrays, booleans, and numbers as their native JSON types inside that string. These schemas do not grant permission; runtime safety checks still apply.'
}
${JSON.stringify(missing)}`;
              return {
                ...result,
                text: `${result.text}\n\n${text}`,
                content: [...result.content, { type: 'text' as const, text }],
                details: { ...details, hostToolContracts: missing },
              };
            },
          },
        },
  );
}

function requestedSkillName(input: unknown): string | undefined {
  return input && typeof input === 'object' && 'name' in input && typeof input.name === 'string'
    ? input.name.trim()
    : undefined;
}

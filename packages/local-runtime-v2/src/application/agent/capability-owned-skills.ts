import type { RuntimeTool } from '@mavis/agent-core/tools';
import type { AgentPromptSurface } from '../../service/agent/index.js';
import type { SessionRecord } from '../../service/session-system/index.js';

interface CapabilityOwnedSkill {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly location: string;
}

export function withCapabilityOwnedSkills<
  TReader extends {
    listRuntimeSkills(scope: any): Promise<{ readonly skills: readonly any[] }>;
    listCatalogEntries(scope: any): Promise<readonly any[]>;
  },
>(
  base: TReader,
  ownedFor: (surface: AgentPromptSurface | undefined) => readonly CapabilityOwnedSkill[],
): TReader {
  return {
    listRuntimeSkills: async (scope) => {
      const resolved = await base.listRuntimeSkills(scope);
      const owned = ownedFor(scope?.surface);
      if (owned.length === 0) return resolved;
      const seen = new Set(resolved.skills.map((s: any) => s.name));
      return {
        ...resolved,
        skills: [
          ...resolved.skills,
          ...owned
            .filter((s) => !seen.has(s.name))
            .map((s) => ({ ...s, locationUri: s.location, sourceKind: 'builtin' as const })),
        ],
      };
    },
    listCatalogEntries: async (scope) => {
      const entries = await base.listCatalogEntries(scope);
      const owned = ownedFor(scope?.surface);
      if (owned.length === 0) return entries;
      const seen = new Set(entries.map((e: any) => e.name));
      return [
        ...entries,
        ...owned
          .filter((s) => !seen.has(s.name))
          .map((s) => ({ name: s.name, description: s.description, builtin: true })),
      ];
    },
  } as TReader;
}

export function createModelAccessAuthoring(
  _tool: (() => RuntimeTool | undefined) | undefined,
  _runtimeOwnerKind: string | undefined,
) {
  return {
    skillFor: (_surface: AgentPromptSurface | undefined): CapabilityOwnedSkill | undefined => undefined,
    tools: (tools: readonly RuntimeTool[], _session: SessionRecord): readonly RuntimeTool[] => tools,
  };
}

import {
  MAVIS_CAPABILITY_TOOL_NAMES,
  agentNameDescription,
  type LocalRuntimeTool,
} from '@mavis/agent-tools/desktop';
import {
  isBuiltinSkillDisabled,
  isNamespacedOnDemandToolDisabledBySkills,
} from '@mavis/agent-tools/namespaced-tools';
import { SPACE_SKILL_NAME, SPACE_TOOL_NAMES } from '@mavis/agent-tools/space';
import {
  AGENT_BUILTIN_TOOL_IDS,
  isAgentBuiltinToolEnabled,
  type ResolvedAgentCapabilities,
} from '@mavis/config';

const SPACE_TOOL_NAME_SET: ReadonlySet<string> = new Set(SPACE_TOOL_NAMES);

export function filterDisabledBuiltinSkillTools(
  tools: LocalRuntimeTool[],
  options: {
    readonly disabledBuiltinSkillNames?: readonly string[];
    readonly coordinator?: boolean;
  } = {},
): LocalRuntimeTool[] {
  const { disabledBuiltinSkillNames, coordinator } = options;
  if (!disabledBuiltinSkillNames?.length) return tools;
  const hasSkillTool = tools.some((tool) => tool.def.name === 'skill');
  const spaceDisabled =
    hasSkillTool && isBuiltinSkillDisabled(SPACE_SKILL_NAME, disabledBuiltinSkillNames);
  return tools.filter((tool) => {
    if (spaceDisabled && SPACE_TOOL_NAME_SET.has(tool.def.name)) return false;
    return !isNamespacedOnDemandToolDisabledBySkills(tool.def, {
      coordinator,
      disabledSkillNames: disabledBuiltinSkillNames,
    });
  });
}

export function filterLocalBuiltinCapabilityTools(
  tools: LocalRuntimeTool[],
  capabilities: ResolvedAgentCapabilities,
): LocalRuntimeTool[] {
  const configurableToolNames = new Set<string>(AGENT_BUILTIN_TOOL_IDS);
  const capabilityFiltered = tools.filter(
    (tool) =>
      (!MAVIS_CAPABILITY_TOOL_NAMES.includes(tool.def.name) || capabilities.features.mavis) &&
      (!configurableToolNames.has(tool.def.name) ||
        isAgentBuiltinToolEnabled(
          capabilities,
          tool.def.name as (typeof AGENT_BUILTIN_TOOL_IDS)[number],
        )),
  );
  return capabilities.features.mavis
    ? capabilityFiltered
    : capabilityFiltered.map(withoutMavisTaskAgentNameDescription);
}

export function normalizedSkillName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

export function isDesktopExtensionSkillSelected(
  allowedSkillNames: readonly string[] | undefined,
  selected: readonly string[] | undefined,
  pluginName: string,
  skillName: string,
): boolean {
  const name = normalizedSkillName(skillName);
  const qualified = `${normalizedSkillName(pluginName)}:${name}`;
  const includes = (values: readonly string[] | undefined): boolean =>
    values?.some((candidate) => {
      const normalized = normalizedSkillName(candidate);
      return normalized === name || normalized === qualified;
    }) ?? true;
  return includes(allowedSkillNames) && includes(selected);
}

function withoutMavisTaskAgentNameDescription(tool: LocalRuntimeTool): LocalRuntimeTool {
  if (tool.def.name !== 'task') return tool;
  const schema = tool.def.schema as {
    properties?: Record<string, { description?: string }>;
  };
  const agentName = schema.properties?.agent_name;
  if (!agentName) return tool;
  return {
    ...tool,
    def: {
      ...tool.def,
      schema: {
        ...tool.def.schema,
        properties: {
          ...schema.properties,
          agent_name: {
            ...agentName,
            description: agentNameDescription({ includeMavis: false }),
          },
        },
      },
    },
  } as LocalRuntimeTool;
}

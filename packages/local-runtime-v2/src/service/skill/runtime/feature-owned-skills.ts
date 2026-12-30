import {
  availableBuiltinToolNamespaces,
  coordinatorHiddenNamespaces,
  skillsForNamespace,
} from '@mavis/agent-tools';
import { AGENT_BUILTIN_SKILL_IDS, isMemoryV2Enabled } from '@mavis/config';
import type { RuntimeSkillPolicy, RuntimeSkillGates, SkillRuntimeConfig } from '../contracts.js';

export const EXTENSION_CREATOR_SKILL_NAME = 'extension-creator';
const MEMORY_MANAGE_SKILL_NAME = 'memory-manage';
const PRIMARY_MEMORY_AGENT_NAMES: ReadonlySet<string> = new Set(['mavis', 'main']);

function isMemoryManageBuiltinAvailable(
  config: Pick<SkillRuntimeConfig, 'memory'>,
  scope: {
    readonly agentName: string;
    readonly compatibleAgentNames?: readonly string[];
    readonly excludeAgentResources?: boolean;
    readonly trustedBuiltin?: boolean;
  },
): boolean {
  if (scope.excludeAgentResources === true || scope.trustedBuiltin === false) return false;
  if (config.memory?.enabled === false || isMemoryV2Enabled(config.memory)) return false;
  return (
    PRIMARY_MEMORY_AGENT_NAMES.has(scope.agentName) ||
    (scope.compatibleAgentNames?.some((name) => PRIMARY_MEMORY_AGENT_NAMES.has(name)) ?? false)
  );
}

export function resolveDefaultInjectableBuiltinSkillNames(
  shippedBuiltinSkillNames: ReadonlySet<string>,
  config: Pick<SkillRuntimeConfig, 'memory'>,
  scope: {
    readonly agentName: string;
    readonly compatibleAgentNames?: readonly string[];
    readonly excludeAgentResources?: boolean;
    readonly trustedBuiltin?: boolean;
  },
): ReadonlySet<string> | undefined {
  if (
    !shippedBuiltinSkillNames.has(MEMORY_MANAGE_SKILL_NAME) ||
    isMemoryManageBuiltinAvailable(config, scope)
  ) {
    return undefined;
  }
  return new Set([...shippedBuiltinSkillNames].filter((name) => name !== MEMORY_MANAGE_SKILL_NAME));
}

function isAgentBuiltinToolEnabled(capabilities: RuntimeSkillPolicy, name: string): boolean {
  return capabilities.tools === undefined || capabilities.tools.includes(name);
}
export function resolveFeatureAwareBuiltinSkillNames(
  capabilities: RuntimeSkillPolicy,
  gates: RuntimeSkillGates,
): string[] {
  const configuredSkills = capabilities.skills ?? AGENT_BUILTIN_SKILL_IDS;
  const selected = new Set<string>(
    configuredSkills.filter((skillName) => isStandaloneSkillUsable(skillName, capabilities)),
  );

  addFeatureSkills(selected, capabilities, gates);
  addNamespaceSkills(selected, capabilities, gates);
  addRuntimeSkills(selected, capabilities, gates);
  // 桌面端有 show_widget 时，可视化由卡片承担：visual-page 只在云端和未开 GenUI 的桌面保留，
  // 否则它会把该出卡片的请求做成整页 HTML 文件（11-25 benchmark：G03/G04/G06/G10/G15）。
  // 协调者（Bunny）主对话不注册 show_widget，也不提供 visualize 技能。
  if (gates.genUiToolsAvailable === true && gates.coordinator !== true) {
    selected.delete('visual-page');
  }
  for (const skillName of gates.disabledSkillNames ?? []) selected.delete(skillName);
  return [...selected];
}

const STANDALONE_TOOL_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = {
  'code-review': ['read'],
  'deploy-website': ['read', 'write', 'bash', 'website_deploy'],
  'edit-deployed-website': ['read', 'edit', 'bash', 'website_deploy'],
  init: ['read', 'write', 'bash'],
  'plugin-creator': ['read', 'write', 'bash'],
  'skill-creator': ['read', 'write', 'bash'],
  'lark-tools': ['bash'],
  'llm-call': ['bash'],
  'mcode-tools-master': ['bash'],
  'mavis-doctor': ['bash'],
  'skill-refiner': ['read', 'edit'],
  // The space_* tools are on demand and always registered; the Skill needs no built-in tool.
  space: [],
  'visual-page': ['write'],
  'x-link-reader': ['web_fetch'],
};
function isStandaloneSkillUsable(skillName: string, capabilities: RuntimeSkillPolicy): boolean {
  if (skillName === 'deep-research') {
    return (
      hasTools(capabilities, ['read', 'write', 'todowrite']) &&
      (capabilities.features.webSearch ||
        isAgentBuiltinToolEnabled(capabilities, 'web_fetch') ||
        isAgentBuiltinToolEnabled(capabilities, 'bash'))
    );
  }
  const required = STANDALONE_TOOL_REQUIREMENTS[skillName];
  return required !== undefined && hasTools(capabilities, required);
}
function addFeatureSkills(
  selected: Set<string>,
  capabilities: RuntimeSkillPolicy,
  gates: RuntimeSkillGates,
): void {
  // Product knowledge has no Tool or feature owner, so every surface and Agent keeps it.
  selected.add('minimax-code-product');
  if (capabilities.features.mavis) {
    // The composite `mavis` Skill is gone; its references became these. The ones
    // that own a namespace's tools are added by `addNamespaceSkills` below, from
    // the tools the Turn actually registers. These three own no tool at all —
    // they are bash and file-read guidance — so the mavis switch still owns them.
    selected.add('im-routing');
    selected.add('skill-management');
    selected.add('windows-tool-bootstrap');
    selected.add('create-agent');
  }
  if (
    gates.miniappAvailable === true &&
    hasTools(capabilities, ['read', 'write', 'edit', 'bash'])
  ) {
    selected.add('miniapp-creator');
  }
  if (hasTools(capabilities, ['read', 'write', 'edit'])) {
    selected.add(EXTENSION_CREATOR_SKILL_NAME);
  }
  // Workflow guidance owned by the search_plugins / request_plugin extension tools.
  if (gates.pluginRecommendationAvailable === true) selected.add('plugin-management');
  if (gates.inlineActionsAvailable === true && gates.coordinator !== true) {
    selected.add('inline-terminal');
  }
  // GenUI 的触发规则和画法：只在 show_widget 注册了的非协调者回合提供，技能和工具同进同退。
  if (gates.genUiToolsAvailable === true && gates.coordinator !== true) {
    selected.add('visualize');
  }
}

/**
 * The one entry for every namespace Skill: a Skill appears exactly while its own
 * namespace has a tool this Turn can run, and the registry decides which Skill that
 * is. Adding a namespace Skill is a row in BUILTIN_TOOL_NAMESPACES plus its tools —
 * never another `selected.add` here, which is how the gate and the tool filters
 * drifted apart before.
 */
function addNamespaceSkills(
  selected: Set<string>,
  capabilities: RuntimeSkillPolicy,
  gates: RuntimeSkillGates,
): void {
  for (const namespace of availableBuiltinToolNamespaces({
    mavisEnabled: capabilities.features.mavis,
    desktopToolsAvailable: gates.desktopManageAvailable === true,
    cronToolsAvailable: gates.cronToolsAvailable === true,
    memoryToolsAvailable: gates.memoryToolsAvailable === true,
    websiteToolsAvailable: gates.websiteToolsAvailable === true,
    coordinator: gates.coordinator === true,
  })) {
    if (COORDINATOR_HIDDEN_NAMESPACES.has(namespace) && gates.coordinator === true) continue;
    // Every Skill that unlocks the namespace is offered: a namespace's own
    // Skill plus the legacy Skills listed in `unlockSkills`.
    for (const skill of skillsForNamespace(namespace)) selected.add(skill);
  }
}

/**
 * Namespaces a trusted coordinator owns no tool of: the registry's coordinator
 * allowlist names none of their tools, so their Skill would only teach tools it
 * cannot call. Read from the same rule the tool filter reads, so the gate and
 * the filter cannot drift apart.
 */
const COORDINATOR_HIDDEN_NAMESPACES = new Set(coordinatorHiddenNamespaces());

function addRuntimeSkills(
  selected: Set<string>,
  capabilities: RuntimeSkillPolicy,
  gates: RuntimeSkillGates,
): void {
  if (gates.resumeCodexAvailable === true && isAgentBuiltinToolEnabled(capabilities, 'bash')) {
    selected.add('resume-codex');
  }
}

function hasTools(capabilities: RuntimeSkillPolicy, toolNames: readonly string[]): boolean {
  return toolNames.every((toolName) => isAgentBuiltinToolEnabled(capabilities, toolName));
}

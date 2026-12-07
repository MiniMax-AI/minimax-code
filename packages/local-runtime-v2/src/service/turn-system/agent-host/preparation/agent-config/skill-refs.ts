import type { AgentHostTurnCapabilityView, LocalPromptSkill } from '@mavis/harness';
import type { ISkillRef } from '@mavis/protocol';

const MINIMAX_OFFICIAL_SKILL_SOURCE = 1;

export function toSkillRefs(skills: readonly LocalPromptSkill[]): ISkillRef[] {
  return skills.map((skill) => ({
    name: skill.name,
    ...(skill.description ? { description: skill.description } : {}),
    global: skill.sourceType === MINIMAX_OFFICIAL_SKILL_SOURCE,
    mutable: skill.sourceType !== MINIMAX_OFFICIAL_SKILL_SOURCE,
  }));
}

export function toPluginSkillRefs(
  skills: AgentHostTurnCapabilityView['skills'],
  effective: readonly { readonly pluginName: string; readonly name: string }[],
): ISkillRef[] {
  const included = new Set(
    effective.map(
      (skill) => `${normalizedSkillName(skill.pluginName)}\0${normalizedSkillName(skill.name)}`,
    ),
  );
  return skills.flatMap((skill) =>
    included.has(`${normalizedSkillName(skill.pluginName)}\0${normalizedSkillName(skill.name)}`)
      ? [
          {
            name: skill.name,
            ...(skill.description ? { description: skill.description } : {}),
            global: false,
            mutable: false,
          },
        ]
      : [],
  );
}

export function normalizedSkillName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

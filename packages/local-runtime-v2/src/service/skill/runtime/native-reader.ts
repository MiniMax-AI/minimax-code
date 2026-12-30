import { resolveFeatureAwareBuiltinSkillNames } from './feature-owned-skills.js';
import type {
  NativeSkillReadInput,
  NativeSkillReadResult,
  RuntimeSkillCapability,
} from '../contracts.js';

export async function readNativeSkill(
  reads: Pick<RuntimeSkillCapability, 'readSkillByName'>,
  input: NativeSkillReadInput,
): Promise<NativeSkillReadResult | undefined> {
  const { name } = input;

  const skill = await reads.readSkillByName(name, {
    ...input.scope,
    builtinSkillNames: resolveFeatureAwareBuiltinSkillNames(input.policy, input.gates),
  });
  if (skill) {
    return {
      content: skill.content,
      location: skill.locationUri,
      sourceKind: skill.sourceKind,
    };
  }
  const desktopSkill = input.desktopSkills?.find(
    (candidate) =>
      normalizedSkillName(candidate.name) === normalizedSkillName(name) &&
      isDesktopExtensionSkillSelected(
        input.scope.allowedSkillNames,
        input.scope.allowedExtensionSkillNames,
        candidate.pluginName,
        candidate.name,
      ),
  );
  return desktopSkill
    ? {
        content: desktopSkill.content,
        location: desktopSkill.location,
        sourceKind: desktopSkill.sourceKind,
      }
    : undefined;
}
function normalizedSkillName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}
function isDesktopExtensionSkillSelected(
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

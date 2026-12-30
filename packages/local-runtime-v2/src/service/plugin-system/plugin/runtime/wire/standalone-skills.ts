import type { SkillInfo, SkillHubItem } from '@mavis/protocol/local';

export function localStandaloneSkillSummary(skill: SkillInfo): SkillHubItem {
  return {
    id: stableLocalSkillId(skill),
    name: skill.name,
    ...(skill.displayName ? { displayName: skill.displayName } : {}),
    ...(skill.description ? { description: skill.description } : {}),
    ...(skill.displayDescription ? { displayDescription: skill.displayDescription } : {}),
    ...(skill.sourceType !== undefined ? { sourceType: skill.sourceType } : {}),
    ...(skill.creatorInfo ? { creatorInfo: skill.creatorInfo } : {}),
    ...(skill.createdAt !== undefined ? { createdAt: skill.createdAt } : {}),
    ...(skill.updatedAt !== undefined ? { updatedAt: skill.updatedAt } : {}),
    added: true,
  };
}

/** Stable page identity for local Skills that do not own a Marketplace database id. */
function stableLocalSkillId(skill: SkillInfo): number {
  const identity = [skill.locationUri, skill.sourceKind, skill.agentName, skill.name]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join('\u0000');
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < identity.length; index += 1) {
    const code = identity.charCodeAt(index);
    high = Math.imul(high ^ code, 2_654_435_761);
    low = Math.imul(low ^ code, 1_597_334_677);
  }
  high =
    Math.imul(high ^ (high >>> 16), 2_246_822_507) ^ Math.imul(low ^ (low >>> 13), 3_266_489_909);
  low =
    Math.imul(low ^ (low >>> 16), 2_246_822_507) ^ Math.imul(high ^ (high >>> 13), 3_266_489_909);
  const value = 4_294_967_296 * (low & 0x1fffff) + (high >>> 0);
  return -(value || 1);
}

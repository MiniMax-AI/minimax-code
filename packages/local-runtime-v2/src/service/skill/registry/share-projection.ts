import { SkillSourceType, type SkillInfo } from '@mavis/protocol/local';

import type { InstalledSkillHubMetadata } from '@mavis/shared/local-runtime-skills';

/** Skill Hub installs live under the global root but surface this source kind. */
const SKILL_HUB_SOURCE_KIND = 'skill-hub-local';
/** Agent-private roots whose Skills the user authored and may share. */
const SHAREABLE_AGENT_SCOPES: Record<string, true> = { mavis: true, main: true };

/** Prune access to Work Share provenance owned by the Work Share service. */
export interface SkillShareInstallationsPort {
  /** Drops provenance after the Skill at this location is deleted or replaced. */
  forgetSkill(locationUri: string): void;
}

/**
 * Work Share personal-Skill rule (runtime is authoritative; the UI only shows the
 * button): user-global Skills (including share-link, URL and Skill Hub installs)
 * except official Skill Hub installs, `mavis` / `main` Agent-private Skills, and
 * external user tool Skills.
 */
export function isPersonalSkill(input: {
  readonly rootKind: string;
  readonly rootScope?: string;
  /** Installed from Skill Hub with a MiniMax-official publisher. */
  readonly officialHubInstall: boolean;
}): boolean {
  if (input.rootKind === 'global') return !input.officialHubInstall;
  if (input.rootKind === 'agent') return SHAREABLE_AGENT_SCOPES[input.rootScope ?? ''] === true;
  return input.rootKind === 'user';
}

/** Global `SKILL.md` locations whose Skill Hub ledger publisher is MiniMax official. */
export function officialHubLocationUris(
  metadataByLocationUri: ReadonlyMap<string, InstalledSkillHubMetadata> | undefined,
): ReadonlySet<string> {
  const official = new Set<string>();
  for (const [locationUri, metadata] of metadataByLocationUri ?? []) {
    if (metadata.publisherSourceType === SkillSourceType.MINIMAX_OFFICIAL)
      official.add(locationUri);
  }
  return official;
}

/** Adds the runtime Work Share `shareable` flag to a management view. */
export function withShareProjection(
  info: SkillInfo,
  officialHubInstalledLocationUris: ReadonlySet<string>,
): SkillInfo {
  const sourceKind = (info as SkillInfo & { sourceKind?: string }).sourceKind ?? '';
  return {
    ...info,
    shareable: isPersonalSkill({
      rootKind: sourceKind === SKILL_HUB_SOURCE_KIND ? 'global' : sourceKind,
      ...(info.agentName ? { rootScope: info.agentName } : {}),
      officialHubInstall: officialHubInstalledLocationUris.has(info.locationUri ?? ''),
    }),
  };
}

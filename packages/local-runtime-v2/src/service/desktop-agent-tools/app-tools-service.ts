import type {
  LocalAppManageAdapter,
  LocalPluginMutationResult,
  LocalPluginSummary,
  LocalSkillMutationResult,
  LocalSkillSummary,
} from '@mavis/agent-tools';
import {
  SkillScope,
  SkillSourceType,
  type InstalledPluginSummary,
  type SkillInfo,
} from '@mavis/protocol/local';

import type { DesktopAgentToolsServiceOptions } from './contracts.js';
import { DesktopAgentToolError, mapToolError } from '../sidebar-tools/index.js';

/**
 * Backs the `app` plugin and skill tools. Plugin and skill state are the
 * Runtime's own, so these need no UI round trip; each one calls the same owner
 * the settings page uses.
 */

/** The settings page pages at 100; one tool call reads the same window. */
const PLUGIN_PAGE_LIMIT = 100;
const SKILL_PAGE_LIMIT = 100;
const MAX_SKILL_PAGES = 20;

export class DesktopAppToolsService implements LocalAppManageAdapter {
  constructor(private readonly options: DesktopAgentToolsServiceOptions) {}

  async listPlugins(): Promise<{ plugins: LocalPluginSummary[] }> {
    try {
      const page = await this.options.applications.plugins.listInstalledPlugins({
        limit: PLUGIN_PAGE_LIMIT,
      });
      return { plugins: (page.plugins ?? []).map(toPluginSummary) };
    } catch (error) {
      throw mapToolError(error, 'Failed to list the plugins.');
    }
  }

  async setPluginEnabled(req: {
    name: string;
    enabled: boolean;
  }): Promise<LocalPluginMutationResult> {
    try {
      const mutate = req.enabled
        ? this.options.applications.plugins.enablePlugin
        : this.options.applications.plugins.disablePlugin;
      const result = await mutate.call(this.options.applications.plugins, {
        pluginName: req.name,
      });
      return { name: req.name, enabled: result.enabled === true };
    } catch (error) {
      throw mapToolError(error, `Failed to ${req.enabled ? 'enable' : 'disable'} the plugin.`);
    }
  }

  async uninstallPlugin(req: { name: string }): Promise<LocalPluginMutationResult> {
    try {
      const result = await this.options.applications.plugins.uninstallPlugin({
        pluginName: req.name,
      });
      if (result.installExists === true) {
        throw new DesktopAgentToolError(
          'INTERNAL',
          `The plugin ${req.name} is still installed after the uninstall.`,
        );
      }
      return { name: req.name, uninstalled: true };
    } catch (error) {
      throw mapToolError(error, 'Failed to uninstall the plugin.');
    }
  }

  async listSkills(req?: {
    keyword?: string;
    cursor?: string;
    sessionId?: string;
    workspaceDir?: string;
    agentName?: string;
    excludeAgentResources?: boolean;
    expectedAgentInstanceId?: string;
    skipAgentResolution?: boolean;
  }): Promise<{ skills: LocalSkillSummary[]; has_more?: boolean; next_cursor?: string }> {
    try {
      const scope = await this.resolveSkillScope(req);
      const { skills, hasMore, nextCursor } = await this.collectSkills(
        req?.keyword,
        scope,
        req?.cursor,
      );
      return {
        skills: skills.map(toSkillSummary),
        ...(hasMore ? { has_more: true, ...(nextCursor ? { next_cursor: nextCursor } : {}) } : {}),
      };
    } catch (error) {
      throw mapToolError(error, 'Failed to list the skills.');
    }
  }

  async setSkillEnabled(req: {
    name: string;
    enabled: boolean;
    location_uri?: string;
    sessionId?: string;
    workspaceDir?: string;
    agentName?: string;
    excludeAgentResources?: boolean;
    expectedAgentInstanceId?: string;
    skipAgentResolution?: boolean;
  }): Promise<LocalSkillMutationResult> {
    try {
      const skillName = req.name.trim();
      const locationUri = req.location_uri?.trim();
      const scope = await this.resolveSkillScope(req);
      const result = await this.options.applications.skills.setSkillEnabled(
        {
          skillName,
          ...(locationUri ? { locationUri } : {}),
          ...scope,
        },
        req.enabled,
      );
      if (!result) {
        throw await this.missingOrAmbiguousSkillError(skillName, locationUri, scope);
      }
      return await this.verifySkillToggle(result, req.enabled, locationUri, scope);
    } catch (error) {
      throw mapToolError(error, `Failed to ${req.enabled ? 'enable' : 'disable'} the skill.`);
    }
  }

  private async verifySkillToggle(
    result: {
      readonly name: string;
      readonly enabled: boolean;
      readonly locationUri?: string;
    },
    requestedEnabled: boolean,
    locationUri: string | undefined,
    scope: SkillCallScope,
  ): Promise<LocalSkillMutationResult> {
    // Read back the persisted state from the skill registry so the caller
    // gets verified confirmation that the toggle actually took effect,
    // including for shadowed copies that only exact locationUri lookup resolves.
    const targetLocationUri = result.locationUri ?? locationUri;
    let matched: SkillInfo | undefined;
    if (this.options.applications.skills.getSkill && targetLocationUri) {
      const detail = await this.options.applications.skills.getSkill({
        skillName: result.name,
        locationUri: targetLocationUri,
        ...scope,
      });
      matched = detail?.skill;
    } else {
      const { skills: listed } = await this.collectSkills(undefined, scope);
      matched = listed.find(
        (entry) =>
          entry.name === result.name &&
          (!targetLocationUri || entry.locationUri === targetLocationUri),
      );
    }
    const observedEnabled = matched ? matched.enabled !== false : undefined;
    if (observedEnabled !== undefined && observedEnabled !== requestedEnabled) {
      throw new DesktopAgentToolError(
        'INTERNAL',
        `The skill "${result.name}" still reports enabled=${String(observedEnabled)} after toggling to ${String(requestedEnabled)}.`,
      );
    }
    const resolvedLocationUri = matched?.locationUri ?? targetLocationUri;
    return {
      name: result.name,
      enabled: observedEnabled ?? result.enabled,
      verified: observedEnabled === requestedEnabled,
      ...(resolvedLocationUri ? { location_uri: resolvedLocationUri } : {}),
    };
  }

  private async missingOrAmbiguousSkillError(
    skillName: string,
    locationUri: string | undefined,
    scope: SkillCallScope,
  ): Promise<DesktopAgentToolError> {
    if (!locationUri) {
      const { skills: listed } = await this.collectSkills(skillName, scope);
      const sameName = selectDisambiguationCandidates(listed, skillName);
      if (sameName.length >= 1) {
        const candidates = sameName.map((entry) => {
          const scopeLabel = formatSkillScope(entry.scope);
          return {
            name: entry.name,
            ...(scopeLabel ? { scope: scopeLabel } : {}),
            ...(entry.sourceKind ? { source_kind: entry.sourceKind } : {}),
            ...(entry.locationUri ? { location_uri: entry.locationUri } : {}),
          };
        });
        return new DesktopAgentToolError(
          'INVALID_ARGUMENT',
          `Skill "${skillName}" is ambiguous across scopes or requires an explicit location_uri. Call skill_list first and pass the exact name and location_uri to toggle the intended one. Candidates: ${JSON.stringify(candidates)}`,
        );
      }
    }
    return new DesktopAgentToolError(
      'NOT_FOUND',
      `Skill "${skillName}" was not found. Call skill_list first to check the exact skill name.`,
    );
  }

  private async resolveSkillScope(req?: {
    sessionId?: string;
    workspaceDir?: string;
    agentName?: string;
    excludeAgentResources?: boolean;
    expectedAgentInstanceId?: string;
    skipAgentResolution?: boolean;
  }): Promise<SkillCallScope> {
    const trimmedSessionId = req?.sessionId?.trim();
    let session: { readonly workspaceDir?: string; readonly agentName?: string } | undefined;
    if (trimmedSessionId && this.options.sessions) {
      session = await this.options.sessions.get(trimmedSessionId);
      if (!session) {
        throw new DesktopAgentToolError(
          'SESSION_NOT_ACTIVE',
          `Session "${trimmedSessionId}" is no longer active.`,
        );
      }
    }
    return assembleSkillCallScope(req, session);
  }

  private async collectSkills(
    keyword?: string,
    scope: SkillCallScope = {},
    startCursor?: string,
  ): Promise<{ skills: SkillInfo[]; hasMore: boolean; nextCursor?: string }> {
    const collected: SkillInfo[] = [];
    let cursor: string | undefined = startCursor?.trim() || undefined;
    let hasMore = false;
    let nextCursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_SKILL_PAGES; pageIndex += 1) {
      const page = await this.options.applications.skills.listSkills(
        buildSkillListInput(keyword, scope, cursor),
      );
      collected.push(...(page.skills ?? []));
      if (!page.hasMore || !page.nextCursor) {
        hasMore = false;
        nextCursor = undefined;
        break;
      }
      hasMore = true;
      nextCursor = page.nextCursor;
      cursor = page.nextCursor;
    }
    return { skills: collected, hasMore, nextCursor };
  }
}

interface SkillCallScope {
  workspaceDir?: string;
  agentName?: string;
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  skipAgentResolution?: boolean;
}

function assembleSkillCallScope(
  req?: {
    workspaceDir?: string;
    agentName?: string;
    excludeAgentResources?: boolean;
    expectedAgentInstanceId?: string;
    skipAgentResolution?: boolean;
  },
  session?: { readonly workspaceDir?: string; readonly agentName?: string },
): SkillCallScope {
  const workspaceDir = req?.workspaceDir?.trim() || session?.workspaceDir?.trim();
  const agentName = req?.agentName?.trim() || session?.agentName?.trim();
  const expectedAgentInstanceId = req?.expectedAgentInstanceId?.trim();
  return {
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(agentName ? { agentName } : {}),
    ...(req?.excludeAgentResources ? { excludeAgentResources: true } : {}),
    ...(expectedAgentInstanceId ? { expectedAgentInstanceId } : {}),
    ...(req?.skipAgentResolution ? { skipAgentResolution: true } : {}),
  };
}

function normalizeSkillSelector(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function isBuiltinSkillInfo(entry: SkillInfo): boolean {
  return (
    entry.sourceKind === 'builtin-global' ||
    entry.sourceKind === 'builtin-agent' ||
    (!entry.sourceKind && entry.sourceType === SkillSourceType.MINIMAX_OFFICIAL)
  );
}

function selectDisambiguationCandidates(
  listed: readonly SkillInfo[],
  skillName: string,
): SkillInfo[] {
  const normalizedTarget = normalizeSkillSelector(skillName);
  const normalizedMatches = listed.filter(
    (entry) => normalizeSkillSelector(entry.name) === normalizedTarget,
  );
  if (normalizedMatches.length === 0) return [];
  if (normalizedMatches.some(isBuiltinSkillInfo)) {
    return normalizedMatches;
  }
  const exactMatches = normalizedMatches.filter((entry) => entry.name === skillName);
  return exactMatches.length > 1 ? exactMatches : normalizedMatches;
}

function buildSkillListInput(
  keyword: string | undefined,
  scope: SkillCallScope,
  cursor: string | undefined,
) {
  return {
    limit: SKILL_PAGE_LIMIT,
    includeShadowed: true,
    ...scope,
    ...(keyword ? { keyword } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

function toPluginSummary(plugin: InstalledPluginSummary): LocalPluginSummary {
  return {
    name: plugin.name,
    ...(plugin.displayName ? { display_name: plugin.displayName } : {}),
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.description ? { description: plugin.description } : {}),
    enabled: plugin.enabled === true,
    ...(plugin.marketplace ? { source: plugin.marketplace } : {}),
  };
}

function formatSkillScope(scope: SkillInfo['scope']): string | undefined {
  if (scope === undefined) return undefined;
  if (scope === SkillScope.AGENT) return 'agent';
  if (scope === SkillScope.GLOBAL) return 'global';
  return String(scope);
}

function formatSkillSourceType(sourceType: SkillInfo['sourceType']): string | undefined {
  if (sourceType === undefined) return undefined;
  if (sourceType === SkillSourceType.MINIMAX_OFFICIAL) return 'minimax_official';
  if (sourceType === SkillSourceType.USER_CONTRIBUTION) return 'user_contribution';
  return String(sourceType);
}

function toSkillSummary(skill: SkillInfo): LocalSkillSummary {
  const scope = formatSkillScope(skill.scope);
  const sourceType = formatSkillSourceType(skill.sourceType);
  return {
    name: skill.name,
    ...(skill.displayName ? { display_name: skill.displayName } : {}),
    ...(skill.description ? { description: skill.description } : {}),
    ...(scope ? { scope } : {}),
    ...(sourceType ? { source_type: sourceType } : {}),
    ...(skill.sourceKind ? { source_kind: skill.sourceKind } : {}),
    enabled: skill.enabled !== false,
    ...(skill.locationUri ? { location_uri: skill.locationUri } : {}),
    ...(skill.agentName ? { agent_name: skill.agentName } : {}),
  };
}

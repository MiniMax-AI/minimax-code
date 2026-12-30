import type { LocalSkillService } from '../../service/skill/index.js';
import * as managementApplication from './skill-management-application.js';
import type {
  ListRuntimeSkillsReq,
  ListRuntimeSkillsResp,
  SkillInfo,
} from '@mavis/protocol/local';

interface LocalRuntimeSkillScope {
  readonly agentName?: string;
  readonly workspaceDir?: string;
}

export interface RuntimePluginSkillSummary {
  readonly runtimeName: string;
  readonly pluginName: string;
  readonly skillName: string;
  readonly pluginDisplayName?: string;
  readonly skillDisplayName?: string;
  readonly description?: string;
  readonly pluginIconUrl?: string;
  readonly pluginDarkIconUrl?: string;
}

interface RuntimeSkillApplicationOptions {
  readonly management: LocalSkillService;
  readonly agents: {
    resolveAgentReadScope(requestRef: string): Promise<{
      readonly compatibleNames: readonly string[];
    }>;
  };
  readonly standalone: {
    listRuntimeSkills(scope?: LocalRuntimeSkillScope): Promise<{
      skills: SkillInfo[];
      refreshedAt: number;
    }>;
    setSkillEnabled(
      input: { skillName: string; locationUri?: string; agentName?: string },
      enabled: boolean,
    ): Promise<{ ok: true; name: string; enabled: boolean } | undefined>;
  };
  readonly plugins: {
    listEnabledPluginSkillSummaries(): Promise<readonly RuntimePluginSkillSummary[]>;
  };
  readonly sessions: {
    find(sessionId: string): Promise<
      | {
          readonly agentName: string;
          readonly workspaceDir: string;
        }
      | undefined
    >;
  };
  readonly nowMs?: () => number;
}

/** Cross-domain Desktop application for the existing Runtime Skill roster surface. */
export class RuntimeSkillApplication {
  private readonly nowMs: () => number;

  constructor(private readonly options: RuntimeSkillApplicationOptions) {
    this.nowMs = options.nowMs ?? Date.now;
  }

  listSkills(req: Parameters<typeof managementApplication.listDesktopSkills>[1]) {
    return managementApplication.listDesktopSkills(this.options.management, req);
  }

  listSkillHub(req: Parameters<typeof managementApplication.listDesktopSkillHub>[1]) {
    return managementApplication.listDesktopSkillHub(this.options.management, req);
  }

  installSkill(req: Parameters<typeof managementApplication.installDesktopSkill>[1]) {
    return managementApplication.installDesktopSkill(this.options.management, req);
  }

  previewSkill(req: Parameters<typeof managementApplication.previewDesktopSkill>[1]) {
    return managementApplication.previewDesktopSkill(this.options.management, req);
  }

  createSkill(req: Parameters<typeof managementApplication.createDesktopSkill>[1]) {
    return managementApplication.createDesktopSkill(this.options.management, req);
  }

  getSkill(req: Parameters<typeof managementApplication.getDesktopSkill>[1]) {
    return managementApplication.getDesktopSkill(this.options.management, req);
  }

  listSkillFiles(req: Parameters<typeof managementApplication.listDesktopSkillFiles>[1]) {
    return managementApplication.listDesktopSkillFiles(this.options.management, req);
  }

  getSkillFile(req: Parameters<typeof managementApplication.getDesktopSkillFile>[1]) {
    return managementApplication.getDesktopSkillFile(this.options.management, req);
  }

  deleteSkill(req: Parameters<typeof managementApplication.deleteDesktopSkill>[1]) {
    return managementApplication.deleteDesktopSkill(this.options.management, req);
  }

  setSkillEnabled(
    input: { skillName: string; locationUri?: string; agentName?: string },
    enabled: boolean,
  ): Promise<{ ok: true; name: string; enabled: boolean } | undefined> {
    return this.options.standalone.setSkillEnabled(input, enabled);
  }

  async listRuntimeSkills(req: ListRuntimeSkillsReq): Promise<ListRuntimeSkillsResp> {
    const scope = await this.resolveScope(req);
    if (!scope) return { skills: [], refreshedAt: this.nowMs() };

    if (req.includePluginSkills !== true) {
      return this.options.standalone.listRuntimeSkills(scope);
    }

    const [standaloneResult, pluginResult] = await Promise.allSettled([
      this.options.standalone.listRuntimeSkills(scope),
      this.options.plugins.listEnabledPluginSkillSummaries(),
    ]);
    if (standaloneResult.status === 'rejected' && pluginResult.status === 'rejected') {
      throw standaloneResult.reason;
    }
    const standalone =
      standaloneResult.status === 'fulfilled'
        ? standaloneResult.value
        : { skills: [], refreshedAt: this.nowMs() };
    const pluginSkills = pluginResult.status === 'fulfilled' ? pluginResult.value : [];
    return {
      ...standalone,
      skills: mergeRuntimeSkills(standalone.skills, pluginSkills),
    };
  }

  private async resolveScope(req: ListRuntimeSkillsReq): Promise<LocalRuntimeSkillScope | null> {
    const requestedAgentRef = normalizeNonEmptyString(req.agentName);
    const requestedSessionId = normalizeNonEmptyString(req.sessionId);
    const requestedWorkspaceDir = normalizeNonEmptyString(req.workspaceDir);
    let compatibleAgentNames: readonly string[] | undefined;
    try {
      compatibleAgentNames = requestedAgentRef
        ? (await this.options.agents.resolveAgentReadScope(requestedAgentRef)).compatibleNames
        : undefined;
    } catch {
      return null;
    }
    if (!requestedSessionId) {
      return { agentName: requestedAgentRef, workspaceDir: requestedWorkspaceDir };
    }
    let session: Awaited<ReturnType<RuntimeSkillApplicationOptions['sessions']['find']>>;
    try {
      session = await this.options.sessions.find(requestedSessionId);
    } catch {
      session = undefined;
    }
    if (!session || (compatibleAgentNames && !compatibleAgentNames.includes(session.agentName))) {
      return null;
    }
    return {
      // Keep explicit agent:<name> reads exact in the Skill resource resolver;
      // bare primary aliases use the same trusted family as ordinary Agent reads.
      agentName: requestedAgentRef ?? session.agentName,
      workspaceDir: normalizeNonEmptyString(session.workspaceDir) ?? requestedWorkspaceDir,
    };
  }
}

export function createRuntimeSkillApplication(
  pluginSystem: {
    readonly skill: RuntimeSkillApplicationOptions['standalone'];
    readonly plugin: RuntimeSkillApplicationOptions['plugins'];
  },
  sessions: RuntimeSkillApplicationOptions['sessions'],
  agents: RuntimeSkillApplicationOptions['agents'],
  options: Pick<RuntimeSkillApplicationOptions, 'nowMs' | 'management'>,
): RuntimeSkillApplication {
  return new RuntimeSkillApplication({
    agents,
    ...options,
    standalone: pluginSystem.skill,
    plugins: pluginSystem.plugin,
    sessions,
  });
}

function mergeRuntimeSkills(
  standalone: readonly SkillInfo[],
  plugins: readonly RuntimePluginSkillSummary[],
): SkillInfo[] {
  const seen = new Set(standalone.map((skill) => normalizedName(skill.name)));
  const appended = [...plugins]
    .sort((left, right) => left.runtimeName.localeCompare(right.runtimeName))
    .flatMap((skill): SkillInfo[] => {
      const name = skill.runtimeName.trim();
      const key = normalizedName(name);
      if (!name || seen.has(key)) return [];
      seen.add(key);
      const description = skill.description?.trim() ?? '';
      return [
        {
          name,
          displayName: skill.skillDisplayName?.trim() || name,
          description,
          displayDescription: description,
          sourceKind: 'plugin',
          enabled: true,
        },
      ];
    });
  return [...standalone, ...appended];
}

function normalizeNonEmptyString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function normalizedName(value: string): string {
  return value.trim().toLowerCase();
}

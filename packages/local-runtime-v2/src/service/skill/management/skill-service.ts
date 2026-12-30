import { logger } from '@mavis/shared/local-runtime-logging';

import type { SkillFileInfo, SkillInfo } from '@mavis/protocol/local';

import type { Config } from '@mavis/config';
import {
  configReviewBlocks,
  type ContentSafetyReviewPort as ContentSafetyChecker,
} from '../../content-safety/index.js';
import { createLocalSkill, type LocalSkillCreateResult } from './api.js';
import type {
  SkillTelemetryHost as SubagentTelemetryHost,
  RuntimeSkillCapability,
  LocalRegistrySkillReadResult,
  LocalSkillFileRequestInput,
  LocalSkillListInput,
  LocalSkillRequestInput,
} from '@mavis/shared/local-runtime-skills';
import {
  LocalSkillHubInstallError,
  type LocalSkillHubListItem,
  type LocalSkillHubStore,
  type LocalSkillPreviewResp,
  skillLocationUri,
} from './hub-api.js';
import {
  officialHubLocationUris,
  withShareProjection,
  type SkillShareInstallationsPort,
} from '../registry/share-projection.js';

type LocalRuntimeConfig = Pick<Config, 'dataDir'> & { beta?: Partial<Config['beta']> };

export interface LocalSkillServiceDeps {
  configGetter: () => LocalRuntimeConfig;
  runtime: RuntimeSkillCapability;
  /** Agent read-through is resolved by the owning Agent runtime port. */
  resolveAgentReadScope?: (requestedName: string) => Promise<{
    canonicalName: string;
    compatibleNames?: readonly string[];
    trustedBuiltin?: boolean;
  }>;
  /** New skill writes always use the canonical stable agent key. */
  resolveAgentWriteTarget?: (requestedName: string) => Promise<string>;
  skillHubStore?: LocalSkillHubStore;
  /**
   * Content-safety gate for user-authored skill writes (name / description /
   * content). The production owner always provides the v2 safety service.
   */
  reviewContent: ContentSafetyChecker;
  /** Bounded local-runtime telemetry for legacy resource ambiguity. */
  resourceAmbiguityTelemetry?: SubagentTelemetryHost;
  /**
   * Work Share provenance pruned when a share-installed Skill is deleted or replaced
   * by a Skill Hub / URL / git install.
   */
  shareInstallations?: SkillShareInstallationsPort;
}

/** Resolved runtime skill scope. Session → scope resolution stays in the
 *  DesktopService boundary; the skill domain never sees session records. */
interface LocalRuntimeSkillScope {
  /** Exclude private roots when the frozen owner incarnation cannot be verified. */
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
  /** Frozen configuration is authoritative even while optional same-instance resources exist. */
  skipAgentResolution?: boolean;
  agentName?: string;
  workspaceDir?: string;
  /** Undefined keeps every Builtin Skill; [] selects none. Extension skills are unaffected. */
  builtinSkillNames?: readonly string[];
  /** Agent canonical selector for every discovered standalone Skill; undefined inherits, [] closes it. */
  allowedSkillNames?: readonly string[];
  /** Agent canonical selector for extension standalone Skills. */
  allowedExtensionSkillNames?: readonly string[];
  /** Frozen session capability; used to expose the matching owner-controlled Skill. */
  computerUseActive?: boolean;
}

interface LocalSkillCreateInput {
  name: string;
  description: string;
  content: string;
  agentName?: string;
}

interface LocalSkillHubListInput {
  keyword?: string;
  limit?: number;
  cursor?: string;
  sourceType?: number | string;
  sortType?: number | string;
}

interface LocalSkillInstallInput {
  url?: string;
  agentName?: string;
  isFromGit?: boolean;
  displayName?: string;
  creatorInfo?: unknown;
  publisherSourceType?: number;
}

interface LocalSkillReadScope {
  canonicalName: string;
  compatibleNames: readonly string[];
  trustedBuiltin?: boolean;
}

export interface LocalSkillService {
  readonly runtime: RuntimeSkillCapability;
  listSkills(input: LocalSkillListInput): Promise<{
    skills: SkillInfo[];
    hasMore: boolean;
    nextCursor?: string;
  }>;
  listRuntimeSkills(scope?: LocalRuntimeSkillScope): Promise<{
    skills: SkillInfo[];
    refreshedAt: number;
  }>;
  readSkillByName(
    name: string,
    scope?: LocalRuntimeSkillScope,
  ): Promise<LocalRegistrySkillReadResult | undefined>;
  getSkill(
    input: LocalSkillRequestInput,
    options?: { includeBody?: boolean },
  ): Promise<{ skill: SkillInfo; content?: string } | undefined>;
  listSkillFiles(input: LocalSkillRequestInput): Promise<SkillFileInfo[] | undefined>;
  readSkillFile(input: LocalSkillFileRequestInput): Promise<string | undefined>;
  createSkill(input: LocalSkillCreateInput): Promise<LocalSkillCreateResult>;
  deleteSkill(
    input: LocalSkillRequestInput,
  ): Promise<{ ok: true; name: string } | 'protected' | undefined>;
  setSkillEnabled(
    input: LocalSkillRequestInput,
    enabled: boolean,
  ): Promise<{ ok: true; name: string; enabled: boolean; locationUri?: string } | undefined>;
  listSkillHub(input: LocalSkillHubListInput): Promise<{
    skills: LocalSkillHubListItem[];
    hasMore: boolean;
    nextCursor: string;
  }>;
  installSkill(input: LocalSkillInstallInput): Promise<{ ok: unknown; skill: unknown }>;
  previewSkill(input: { url: string; ref?: string }): Promise<LocalSkillPreviewResp>;
  /**
   * Registers a synchronous invalidation listener for consumers that derive
   * turn capability reservations from the standalone Skill registry.
   */
  onDidChangeRuntimeSkills?(listener: () => void): () => void;
}

export function createLocalSkillService(deps: LocalSkillServiceDeps): LocalSkillService {
  const runtime = deps.runtime;
  const notifyRuntimeSkillsChanged = () => runtime.notifyRuntimeSkillsChanged();

  const resolveReadScope = (name: string | undefined, skip = false) =>
    resolveManagementReadScope(deps, name, skip);
  const resolveWriteTarget = async (
    requestedName: string | undefined,
  ): Promise<string | undefined> => {
    if (!requestedName) return undefined;
    const requested = normalizeAgentName(requestedName);
    return (await deps.resolveAgentWriteTarget?.(requested))?.trim() || requested;
  };
  const resolveRequestScope = async <T extends LocalSkillRequestInput>(input: T): Promise<T> => {
    // A physical location is already an exact identity. Do not infer an agent
    // from it (or reassign it to the default agent) when the caller omitted one.
    if (input.locationUri && !input.agentName) {
      return {
        ...input,
        ...(deps.resourceAmbiguityTelemetry
          ? { resourceAmbiguityTelemetry: deps.resourceAmbiguityTelemetry }
          : {}),
      };
    }
    const readScope = await resolveReadScope(input.agentName, shouldSkipAgentResolution(input));
    return {
      ...input,
      agentName: readScope.canonicalName,
      ...(deps.resolveAgentReadScope ? { compatibleAgentNames: readScope.compatibleNames } : {}),
      ...(deps.resourceAmbiguityTelemetry
        ? { resourceAmbiguityTelemetry: deps.resourceAmbiguityTelemetry }
        : {}),
    };
  };
  const betaFlags = (): Readonly<Record<string, boolean | undefined>> => ({
    ...(deps.configGetter().beta ?? {}),
  });

  const requireHub = (): LocalSkillHubStore => {
    if (!deps.skillHubStore) {
      throw new LocalSkillHubInstallError(
        'Desktop skill hub store is not configured',
        'SKILL_HUB_UNAVAILABLE',
        503,
      );
    }
    return deps.skillHubStore;
  };

  return {
    runtime,
    async listSkills(input) {
      return runtime.withRegistry(async (lease) => {
        const scope = await resolveReadScope(input.agentName, shouldSkipAgentResolution(input));
        const installedHubMetadataByLocationUri =
          await deps.skillHubStore?.getInstalledGlobalMetadataByLocation();
        const page = await lease.registry.listSkills(
          {
            ...input,
            agentName: scope.canonicalName,
            ...(deps.resolveAgentReadScope ? { compatibleAgentNames: scope.compatibleNames } : {}),
            ...(scope.trustedBuiltin !== undefined ? { trustedBuiltin: scope.trustedBuiltin } : {}),
            betaFlags: betaFlags(),
          },
          installedHubMetadataByLocationUri,
        );
        const officialHub = officialHubLocationUris(installedHubMetadataByLocationUri);
        return {
          ...page,
          skills: page.skills.map((skill) => withShareProjection(skill, officialHub)),
        };
      });
    },
    listRuntimeSkills: (scope) => runtime.listRuntimeSkills(scope),
    readSkillByName: (name, scope) => runtime.readSkillByName(name, scope),
    async getSkill(input, options = {}) {
      return runtime.withRegistry(async (lease) => {
        const resolved = await resolveRequestScope(input);
        return lease.registry.getSkillDetail(resolved, options);
      });
    },
    async listSkillFiles(input) {
      return runtime.withRegistry(async (lease) => {
        return lease.registry.listSkillFiles(await resolveRequestScope(input));
      });
    },
    async readSkillFile(input) {
      return runtime.withRegistry(async (lease) => {
        return lease.registry.readSkillFile(await resolveRequestScope(input));
      });
    },
    async createSkill(input) {
      return runtime.withRegistry(async (lease) => {
        const dataDir = deps.configGetter().dataDir;
        if (!dataDir) {
          return {
            ok: false,
            status: 503,
            code: 'SKILL_UNAVAILABLE',
            message: 'Desktop skill dataDir is not configured',
          };
        }
        // Gate user-authored skill text before persisting. Same fail policy as the
        // agent config gate (configReviewBlocks): rejected / local_error block,
        // api_error degrade-passes. The 422 stays generic so no review detail leaks.
        if (
          await configReviewBlocks(deps.reviewContent, [
            input.name,
            input.description,
            input.content,
          ])
        ) {
          return {
            ok: false,
            status: 422,
            code: 'CONTENT_POLICY_VIOLATION',
            message: 'Content validation failed',
          };
        }
        const agentName = await resolveWriteTarget(input.agentName);
        const result = await createLocalSkill({
          dataDir,
          ...input,
          hasBuiltinSkill: lease.hasBuiltinSkill,
          ...(agentName ? { agentName } : {}),
        });
        if (result.ok) {
          await lease.registry.refresh({ agentName });
          notifyRuntimeSkillsChanged();
        }
        return result;
      });
    },
    async deleteSkill(input) {
      return runtime.withRegistry(async (lease) => {
        // The Desktop adapter always includes the optional `agentName` field,
        // even when the request is a global name-only delete. Preserve that
        // ingress shape so the registry can address global skills directly;
        // direct domain callers without the field still resolve through the
        // default agent scope and retain the exact-delete contract.
        const transportGlobalDelete =
          Object.hasOwn(input, 'agentName') && !input.agentName && !input.locationUri;
        const scopedInput = transportGlobalDelete ? input : await resolveRequestScope(input);
        const target = await readShareProvenanceTarget(deps, lease.registry, scopedInput);
        const deleted = await lease.registry.deleteSkill(scopedInput);
        if (deleted === 'protected') return 'protected';
        if (!deleted) {
          const uninstalled = transportGlobalDelete
            ? await deps.skillHubStore?.uninstall(input.skillName)
            : false;
          if (uninstalled) {
            notifyRuntimeSkillsChanged();
            return { ok: true, name: input.skillName };
          }
          return undefined;
        }
        // Clear the hub `installed` record for any global (non-agent) skill delete
        // so the market "added" badge resets — even when the caller passed a
        // locationUri. Key by the actually-deleted entry's name, which matches the
        // identity install stores under.
        if (!input.agentName) await deps.skillHubStore?.uninstall(deleted.name);
        if (target) forgetShareProvenance(deps, target);
        notifyRuntimeSkillsChanged();
        return deleted;
      });
    },
    async setSkillEnabled(input, enabled) {
      const resolved = await resolveRequestScope(input);
      return runtime.setSkillEnabled(resolved, enabled);
    },
    async listSkillHub(input) {
      return runtime.withRegistry(async () => {
        const resp = await requireHub().list({
          keyword: input.keyword,
          limit: input.limit,
          nextToken: input.cursor,
          sourceType: input.sourceType,
          sortType: input.sortType,
        });
        return {
          skills: resp.skill_list,
          hasMore: resp.has_more,
          nextCursor: resp.next_token,
        };
      });
    },
    async installSkill(input) {
      return runtime.withRegistry(async (lease) => {
        const agentName = await resolveWriteTarget(input.agentName);
        const resp = await requireHub().install({
          url: input.url,
          agent_name: agentName,
          is_from_git: input.isFromGit,
          display_name: input.displayName,
          creator_info: input.creatorInfo,
          publisher_source_type: input.publisherSourceType,
        });
        await lease.registry.refresh({ agentName });
        // The global copy was rewritten from another source; any share provenance for
        // this location no longer describes it.
        const written = agentName ? undefined : installedSkillLocationUri(resp.skill);
        if (written) forgetShareProvenance(deps, written);
        notifyRuntimeSkillsChanged();
        return { ok: resp.ok, skill: resp.skill };
      });
    },
    previewSkill(input) {
      return runtime.withRegistry(() => requireHub().preview(input));
    },
    onDidChangeRuntimeSkills: (listener) => runtime.onDidChangeRuntimeSkills(listener),
  };
}

function shouldSkipAgentResolution(input: {
  skipAgentResolution?: boolean;
  excludeAgentResources?: boolean;
  expectedAgentInstanceId?: string;
}): boolean {
  return Boolean(
    input.skipAgentResolution || input.excludeAgentResources || input.expectedAgentInstanceId,
  );
}

function normalizeAgentName(agentName: string | undefined): string {
  const trimmed = agentName?.trim();
  return trimmed || 'mavis';
}

async function resolveManagementReadScope(
  deps: LocalSkillServiceDeps,
  requestedName: string | undefined,
  skipAgentResolution = false,
): Promise<LocalSkillReadScope> {
  const requested = normalizeAgentName(requestedName);
  if (skipAgentResolution || !deps.resolveAgentReadScope) {
    return { canonicalName: requested, compatibleNames: [requested] };
  }
  const resolved = await deps.resolveAgentReadScope(requested);
  const canonicalName = resolved.canonicalName.trim() || requested;
  const compatibleNames = [canonicalName, ...(resolved.compatibleNames ?? [])].filter(
    (name, index, names): name is string =>
      name.trim().length > 0 &&
      names.findIndex((candidate) => candidate.trim() === name.trim()) === index,
  );
  return {
    canonicalName,
    compatibleNames,
    ...(resolved.trustedBuiltin !== undefined ? { trustedBuiltin: resolved.trustedBuiltin } : {}),
  };
}

/** Location whose share provenance must be dropped if this delete succeeds. */
async function readShareProvenanceTarget(
  deps: LocalSkillServiceDeps,
  registry: RuntimeSkillCapability['registry'],
  input: LocalSkillRequestInput,
): Promise<string | undefined> {
  if (!deps.shareInstallations) return undefined;
  return (await registry.getSkillDetail(input))?.skill.locationUri;
}

/**
 * Share provenance is display-only; the delete or install already happened, so a failed
 * cleanup is logged instead of failing the operation.
 */
function forgetShareProvenance(deps: LocalSkillServiceDeps, locationUri: string): void {
  try {
    deps.shareInstallations?.forgetSkill(locationUri);
  } catch (error) {
    logger.warn(
      { locationUri, error: error instanceof Error ? error.message : String(error) },
      'Failed to clear Work Share provenance for a Skill',
    );
  }
}

/** `files://` location of the SKILL.md a hub install wrote (registry `locationUri` form). */
function installedSkillLocationUri(skill: unknown): string | undefined {
  const location = (skill as { location?: unknown } | undefined)?.location;
  if (typeof location !== 'string' || !location) return undefined;
  return skillLocationUri(location);
}

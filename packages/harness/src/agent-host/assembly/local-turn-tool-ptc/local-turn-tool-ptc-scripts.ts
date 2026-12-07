import type { RuntimeTool } from '@mavis/agent-core/tools';
import { filterCanonicalNativeToolCeiling } from '@mavis/agent-tools/tool-policy';
import type {
  PtcScriptHost,
  PtcScriptRoots,
  PtcScriptSaveEnvironment,
} from '@mavis/agent-tools/ptc-script';

/**
 * The Host's PTC script port for one Turn: agent-tools' directory resolver plus
 * the two capabilities that own the filesystem. This module is a Host-neutral
 * concrete adapter, so it may reach neither `@mavis/agent-tools/desktop` (whose
 * save tool carries `node:fs` and `node:path`) nor `node:path` itself; the Host
 * that owns the filesystem injects both through this narrow port.
 */
export interface LocalTurnPtcScriptHost extends PtcScriptHost {
  /**
   * Builds `save_run_code_script`, which writes files directly. The harness only
   * decides whether this Turn offers the tool this returns, and gates it with the
   * same rules it applies to every other native tool.
   */
  readonly createSaveTool: (environment: PtcScriptSaveEnvironment) => RuntimeTool;
  /**
   * The directory holding a resolved script directory: the boundary the save
   * tool's symlink check walks down from. Splitting a path is the owner's, so
   * this is a port rather than path arithmetic here.
   */
  readonly containingDirectory: (directory: string) => string;
}

/** The Turn facts the script directories and the save boundary are derived from. */
export interface PtcScriptSupportInput {
  readonly workspaceDir?: string;
  readonly agentName?: string;
  readonly isDefaultWorkspace?: boolean;
  readonly ptcScripts?: LocalTurnPtcScriptHost;
  /**
   * This Turn's frozen Agent resource policy. The two fields are the skill
   * registry's own scope fields; nothing here decides what they mean, they are
   * forwarded to the skill-root reader the host was built with, so the roots
   * PTC's loader allowlist gets obey the same rule the `skill` tool obeys.
   */
  readonly agentProfile?: {
    readonly expectedAgentInstanceId?: string;
    readonly excludeAgentResources?: boolean;
  };
}

/**
 * The script directories and the save tool's boundaries for this Turn, or
 * undefined when the host wired no script support (every current caller except
 * the Desktop production composition, and every non-PTC Turn).
 */
export function ptcScriptSupport(input: PtcScriptSupportInput):
  | {
      readonly roots: PtcScriptRoots;
      readonly save: PtcScriptSaveEnvironment;
    }
  | undefined {
  if (!input.ptcScripts) return undefined;
  const directories = {
    workspaceDir: input.workspaceDir ?? '',
    agentName: input.agentName ?? '',
    ...(input.isDefaultWorkspace ? { isDefaultWorkspace: true } : {}),
    ...(input.agentProfile?.expectedAgentInstanceId
      ? { expectedAgentInstanceId: input.agentProfile.expectedAgentInstanceId }
      : {}),
    ...(input.agentProfile?.excludeAgentResources ? { excludeAgentResources: true } : {}),
  };
  // The loader and the catalog get the roots that survived the symlink check,
  // so a project directory reached through a link is not importable and not
  // listed. The save tool gets the directory as it really is, so such a link
  // is refused by its own check, with its own message.
  const roots = input.ptcScripts.importable(directories);
  const saveRoots = input.ptcScripts.resolve(directories);
  return {
    roots,
    save: {
      ...(saveRoots.project
        ? { project: { directory: saveRoots.project, boundary: saveRoots.workspaceDir } }
        : {}),
      // The boundary is the data directory, not the `ptc` directory itself:
      // the check walks the segments below the boundary, so this is what makes
      // it look at `ptc` at all, while a data directory that is itself a
      // symlink (a legitimate profile alias) is never inspected.
      user: {
        directory: saveRoots.user,
        boundary: input.ptcScripts.containingDirectory(saveRoots.user),
      },
      assertNoSymlink: input.ptcScripts.assertNoSymlink,
      refusedImport: input.ptcScripts.refusedImport,
    },
  };
}

/** The Agent facts the canonical role ceiling reads; the catalog's profile satisfies it. */
export interface PtcSaveScriptProfileFacts {
  readonly canonicalRole?: string;
  readonly trustedBuiltin: boolean;
}

/**
 * Whether this Turn may offer `save_run_code_script`. It is a builtin native tool
 * that PTC creates after `filterLocalTurnCapabilityInventory` ran, so the two
 * gates that inventory applies to a native tool are repeated here: the Agent
 * and model gates, then the canonical role ceiling. Without this the `tools`
 * allowlist, `disallowedTools` and the explore / verifier / worker ceilings
 * could not reach it.
 *
 * The first gate is `isReadyTurnToolAllowed`, which stays private to
 * local-turn-tool-catalog.ts and reads that Turn's own gates, so the caller passes
 * it in as `isToolAllowed` rather than this module importing the catalog:
 * the catalog already imports this module for the script roots, and the reverse
 * import would make the two depend on each other.
 */
export function isPtcSaveScriptAllowed(
  tool: RuntimeTool,
  profile: PtcSaveScriptProfileFacts | undefined,
  isToolAllowed: (tool: RuntimeTool) => boolean,
): boolean {
  if (!isToolAllowed(tool)) return false;
  return (
    filterCanonicalNativeToolCeiling(
      [tool],
      profile?.canonicalRole,
      profile?.trustedBuiltin === true,
    ).length > 0
  );
}

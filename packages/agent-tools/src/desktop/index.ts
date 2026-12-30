import { AsyncLocalStorage } from 'node:async_hooks';
import { buildLocalCronTools } from './local-cron-tools.js';
import { buildLocalImNotifyTools, type LocalImNotifyAdapter } from './local-im-notify-tools.js';
import { buildLocalAssignmentTools } from './local-assignment-tools.js';
import { buildLocalTaskFileTools, type LocalTaskFileAdapter } from './local-task-file-tools.js';
import { buildLocalSessionCreateTool } from './local-session-create-tool.js';
import { buildLocalSidebarSectionTools } from './local-section-tools.js';
import { buildLocalSidebarTools } from './local-sidebar-tools.js';
import {
  buildLocalSidebarManageTools,
  buildLocalSidebarUiTools,
} from './local-sidebar-manage-tools.js';
import {
  buildLocalSessionManageTools,
  buildLocalSessionOpenTool,
} from './local-session-manage-tools.js';
import { buildLocalAppUiTools, buildLocalPluginTools } from './local-app-manage-tools.js';
import { buildLocalPanelTools } from './local-panel-tools.js';
import { buildLocalDesktopNotifyTool } from './local-desktop-notify-tool.js';
import { toRuntimeTool } from '@mavis/agent-core/tools';
import type { LocalBashEnvPolicySource } from './permission-execution.js';

import { LocalAskUserTool } from '../ask-user/local-ask-user.js';
import { LocalFeatureEnableTool } from '../ask-user/local-feature-enable.js';
import {
  LocalBashTool,
  LocalEditTool,
  LocalReadTool,
  LocalWriteTool,
  type WriteGuardCheckObserver,
} from './local-pi-tools.js';
import type { LocalHostTrashRuntime } from './host-trash-executor.js';
import { LocalGlobTool } from './local-glob.js';
import { LocalGrepTool } from './local-grep.js';
import { LocalSkillTool } from './local-skill.js';
import { LocalMavisTool } from './local-mavis.js';
import { buildLocalMavisNamespacedTools } from './local-mavis-namespaced-tools.js';
import { withCoordinatorToolGuard } from './local-coordinator-tool-guard.js';
import { buildLocalBunnySpaceTools } from './local-bunny-space-tools.js';
import { LocalMemoryTool } from './local-memory.js';
import { LocalCodeReviewTool } from './local-code-review.js';
import {
  LocalTaskOutputTool,
  LocalTaskQueryTool,
  LocalTaskStopTool,
} from './local-task-control.js';
import { LocalTaskTool } from './local-task.js';
import { LocalTaskAppendTool } from './local-task-append.js';
import { LocalTodoWriteTool } from './local-todowrite.js';
import { LocalWebFetchTool } from './local-webfetch.js';
import { LocalWebSearchTool } from './local-web-search.js';
import { LocalWebsiteDeployTool } from './local-website-deploy.js';
import { buildLocalWebsiteManageTools } from './local-website-manage-tools.js';
import { buildLocalGenUiTools } from './local-gen-ui.js';
import {
  buildSpaceTools,
  nodeFsSpaceLocalFileAccess,
  sharedSpaceSkillGate,
  SpaceError,
  trackSpaceSkillLoads,
  type SpaceDriveBackend,
  type SpaceLocalFileAccess,
} from '../space/index.js';
import { resolveDesktopSpaceLocalPath } from './space-drive-backend.js';
import type {
  LocalAskUserAdapter,
  LocalBashAdapter,
  LocalRuntimeTool,
  LocalRuntimeToolContext,
  LocalSkillReader,
  LocalTaskAdapter,
  LocalTaskAppendAdapter,
  LocalTaskControlAdapter,
  LocalTodoEventSink,
  LocalWebFetchAdapter,
  LocalWebSearchAdapter,
  LocalWebsiteDeployAdapter,
  LocalWebsiteManagementAdapter,
  LocalMemoryAdapter,
  LocalCodeReviewAdapter,
  LocalMavisAgentAdapter,
  LocalMavisCronAdapter,
  LocalMavisMcpAdapter,
  LocalMavisSessionAdapter,
  LocalSandboxBashOperationsFactory,
  LocalAppManageAdapter,
  LocalSessionManageAdapter,
  LocalSidebarManageAdapter,
  LocalSidebarToolsAdapter,
  LocalUiRequestAdapter,
} from './types.js';

export * from './builtin-defs.js';
export * from './canonical-tool-policy.js';
export * from '../ask-user/local-ask-user.js';
export * from '../ask-user/local-feature-enable.js';
export * from './local-browser.js';
export * from './local-browser-program.js';
export * from './local-pi-tools.js';
export * from './desktop-tool-result.js';
export * from './ptc-result-projection.js';
export * from './local-bash-result.js';
export {
  formatManagedBashFailureOutput,
  formatManagedBashFullOutputReceipt,
  stripManagedBashLogTrailers,
} from '../core-tools/managed-bash-log-trailers.js';
export * from './local-bash-timing.js';
export * from './local-bash-input.js';
export * from './local-bash-contract.js';
export * from './permission-execution.js';
export { executeLocalHostTrashIfRequested } from './host-trash-executor.js';
export type { LocalHostTrashRuntime } from './host-trash-executor.js';
export * from './local-glob.js';
export * from './local-grep.js';
export * from './local-rg-runner.js';
export * from './local-skill.js';
export * from './local-mavis.js';
export * from './local-assignment-tools.js';
export {
  SESSION_MESSAGES_MAX_OUTPUT_CHARS,
  projectSessionMessagesPage,
  sessionMessagesView,
  type SessionMessagesView,
} from './local-mavis-session-messages.js';
export {
  PLAIN_TEXT_ENDING_FOLLOW_UP,
  emptyEndingFollowUp,
  plainTextEndingFollowUpAfterDelivery,
  TEXT_BEFORE_SEND_TO_USER_RETRY,
} from './local-mavis-coordinator-text.js';
export * from './local-mavis-commands.js';
export * from './local-mavis-coordinator.js';
export * from './local-mavis-ptc.js';
export * from './local-mavis-namespaced-tools.js';
export * from './local-bunny-space-tools.js';
export * from './local-mavis-cron-adapter.js';
export * from './local-im-notify-tools.js';
export * from './local-desktop-notify-tool.js';
export * from './local-memory.js';
export * from './local-code-review.js';
export * from './local-task-control.js';
export * from './local-task.js';
export * from './local-task-append.js';
export * from './saved-ptc-scripts.js';
export * from './ptc-script-roots.js';
export * from './ptc-script-save.js';
export * from './ptc-script-catalog.js';
export * from './ptc-script-text.js';
export * from './task-verification.js';
export * from './local-todowrite.js';
export * from './local-webfetch.js';
export * from './local-web-search.js';
export * from './local-website-deploy.js';
export * from './local-gen-ui.js';
export * from '../account-hold.js';
export * from './matrix-client.js';
export * from './managed-routing.js';
export * from './matrix-env.js';
export * from './matrix-media-client.js';
export * from './matrix-mcp-server.js';
export * from './matrix-tools.js';
export * from './space-drive-backend.js';
export * from './types.js';
export * from './subagent-roles.js';
export * from '../shared/web-search.js';
export {
  DEFAULT_BROAD_FILE_EXCLUDES,
  DEFAULT_SCAN_DIRECTORY_NAMES,
  isDefaultBroadFileExcluded,
  isDefaultScanNoisePath,
} from '../shared/rg-scan-policy.js';
export { isSensitiveSearchPath, isSensitiveSearchRoot } from './local-sensitive.js';

export interface LocalToolRegistryDeps {
  workspaceRoot: string;
  /**
   * The active profile's `dataDir`. grep / glob prune it (and `<home>/.minimax`)
   * from any search root that contains it, so a home-directory workspace can be
   * searched without exposing private runtime state. Absent → only
   * `<home>/.minimax` is pruned.
   */
  dataDir?: string;
  /**
   * Observes every desktop write's overwrite check (see
   * {@link WriteGuardCheckObserver}). Absent → the write path is unchanged.
   */
  writeGuardCheckObserver?: WriteGuardCheckObserver;
  skillReader?: LocalSkillReader;
  todoEventSink?: LocalTodoEventSink;
  askUserAdapter?: LocalAskUserAdapter;
  bashAdapter?: LocalBashAdapter;
  sandboxOperationsFactory?: LocalSandboxBashOperationsFactory;
  hostTrashRuntime?: LocalHostTrashRuntime;
  /**
   * Layer B env sanitize policy for bash subprocesses (Layer A boundary strip
   * is always on). REQUIRED so every assembly names its policy explicitly —
   * production passes a callback resolving the current runtime policy (rm-shim
   * PATH + spawn preflight); tests typically pass `{ mode: 'off' }`. See
   * design/tools-optimize/bash-tool-optimization.md.
   */
  bashEnvPolicy: LocalBashEnvPolicySource;
  webFetchAdapter?: LocalWebFetchAdapter;
  webSearchAdapter?: LocalWebSearchAdapter;
  taskAdapter?: LocalTaskAdapter;
  taskAppendAdapter?: LocalTaskAppendAdapter;
  taskControlAdapter?: LocalTaskControlAdapter;
  websiteDeployAdapter?: LocalWebsiteDeployAdapter;
  /** The website management gateway; adds website_read / domain / traffic / lifecycle. */
  websiteManagementAdapter?: LocalWebsiteManagementAdapter;
  /** 新版 GenUI（show_widget）；只有桌面应用自己的 Runtime、且功能开关打开时提供。 */
  genUiAvailable?: boolean;
  /**
   * Drive of the signed-in user; adds the on-demand space_* tools. fetchImpl carries the
   * pre-signed object storage transfers (default global fetch).
   */
  space?: {
    backend: SpaceDriveBackend;
    fetchImpl?: typeof fetch;
    assertLocalWriteAllowed?: (
      absolutePath: string,
      signal?: AbortSignal,
      toolContext?: LocalRuntimeToolContext,
    ) => void | Promise<void>;
  };
  memoryAdapter?: LocalMemoryAdapter;
  codeReviewAdapter?: LocalCodeReviewAdapter;
  mavisAgentAdapter?: LocalMavisAgentAdapter;
  mavisCronAdapter?: LocalMavisCronAdapter;
  mavisMcpAdapter?: LocalMavisMcpAdapter;
  mavisSessionAdapter?: LocalMavisSessionAdapter;
  /** Desktop sidebar capabilities; present only where the sidebar UI exists. */
  sidebarToolsAdapter?: LocalSidebarToolsAdapter;
  /** Sidebar writes the first slice left out: projects, pinned order, favorites. */
  sidebarManageAdapter?: LocalSidebarManageAdapter;
  /** Fork and wait, which the Runtime owns. */
  sessionManageAdapter?: LocalSessionManageAdapter;
  /** Installed plugins, which the Runtime owns. */
  appManageAdapter?: LocalAppManageAdapter;
  /** Capabilities only the desktop window has; absent on hosts without one. */
  uiRequestAdapter?: LocalUiRequestAdapter;
  /**
   * config.yaml `bunny.verdictGate`, already resolved by the caller. Absent or false omits
   * `review_of` and `assignment_claim_verdict`; true enables both on the assignment tool surface.
   *
   * The product default is off and lives in `@mavis/config`.
   */
  bunnyVerdictGate?: boolean;
  /** True only when sshAssignmentEnabled holds; absent/false keeps tool surface byte-identical. */
  bunnySshAssignmentEnabled?: boolean;
  /** Read-only task workspace file adapter; mounted only when bunnySshAssignmentEnabled is true. */
  taskFileAdapter?: LocalTaskFileAdapter;
  /**
   * Proactive IM notification capability. Absent on every host without a bound
   * IM subsystem (cloud, CLI without IM), where `listIMBots` / `sendIMMsg` are
   * not registered at all.
   */
  imNotifyAdapter?: LocalImNotifyAdapter;
}

/** grep / glob prune the profile's private directory from any search root containing it. */
function privateRuntimeSearchOptions(deps: Pick<LocalToolRegistryDeps, 'dataDir'>): {
  privateRuntimeRoots?: readonly string[];
} {
  return deps.dataDir ? { privateRuntimeRoots: [deps.dataDir] } : {};
}

export function buildLocalToolRegistry(deps: LocalToolRegistryDeps): Map<string, LocalRuntimeTool> {
  const tools: LocalRuntimeTool[] = [
    toRuntimeTool(new LocalReadTool(deps.workspaceRoot)),
    toRuntimeTool(new LocalWriteTool(deps.workspaceRoot, deps.writeGuardCheckObserver)),
    toRuntimeTool(new LocalEditTool(deps.workspaceRoot)),
    toRuntimeTool(
      new LocalBashTool(
        deps.workspaceRoot,
        deps.bashAdapter,
        deps.bashEnvPolicy,
        deps.hostTrashRuntime,
        deps.sandboxOperationsFactory,
      ),
    ),
    toRuntimeTool(new LocalGrepTool(deps.workspaceRoot, privateRuntimeSearchOptions(deps))),
    toRuntimeTool(new LocalGlobTool(deps.workspaceRoot, privateRuntimeSearchOptions(deps))),
    toRuntimeTool(new LocalTodoWriteTool(deps.todoEventSink)),
  ];
  if (deps.skillReader) {
    tools.push(trackSpaceSkillLoads(toRuntimeTool(new LocalSkillTool(deps.skillReader))));
  }
  if (deps.memoryAdapter) {
    tools.push(toRuntimeTool(new LocalMemoryTool(deps.memoryAdapter)));
  }
  if (deps.codeReviewAdapter) {
    tools.push(toRuntimeTool(new LocalCodeReviewTool(deps.codeReviewAdapter)));
  }
  if (deps.mavisAgentAdapter) {
    // One executor, two shapes: the namespaced tools are what the model calls,
    // and the composite `mavis` tool stays only as the execution identity those
    // calls run as, never as something a catalog lists.
    const mavis = toRuntimeTool(
      new LocalMavisTool(
        deps.mavisAgentAdapter,
        deps.mavisCronAdapter,
        deps.mavisSessionAdapter,
        deps.mavisMcpAdapter,
      ),
    );
    tools.push(...buildLocalMavisNamespacedTools(mavis), mavis);
    if (deps.mavisSessionAdapter)
      tools.push(...buildLocalBunnySpaceTools(deps.mavisAgentAdapter, deps.mavisSessionAdapter));
  }
  if (deps.mavisSessionAdapter)
    tools.push(
      ...buildLocalAssignmentTools({
        sessionAdapter: deps.mavisSessionAdapter,
        ...(deps.bunnyVerdictGate === true ? { verdictGate: true } : {}),
        ...(deps.bunnySshAssignmentEnabled === true ? { sshAssignmentEnabled: true } : {}),
      }),
    );
  if (deps.bunnySshAssignmentEnabled === true && deps.taskFileAdapter) {
    tools.push(...buildLocalTaskFileTools(deps.taskFileAdapter));
  }
  if (deps.mavisAgentAdapter && deps.mavisSessionAdapter) {
    tools.push(
      buildLocalSessionCreateTool({
        agentAdapter: deps.mavisAgentAdapter,
        sessionAdapter: deps.mavisSessionAdapter,
      }),
    );
  }
  if (deps.mavisAgentAdapter && deps.sidebarToolsAdapter) {
    tools.push(...buildLocalSidebarTools(deps.sidebarToolsAdapter));
    tools.push(...buildLocalSidebarSectionTools(deps.sidebarToolsAdapter));
  }
  if (deps.mavisAgentAdapter && deps.sidebarManageAdapter) {
    tools.push(...buildLocalSidebarManageTools(deps.sidebarManageAdapter));
  }
  if (deps.mavisAgentAdapter && deps.sessionManageAdapter) {
    tools.push(...buildLocalSessionManageTools(deps.sessionManageAdapter));
  }
  if (deps.mavisAgentAdapter && deps.appManageAdapter) {
    tools.push(...buildLocalPluginTools(deps.appManageAdapter));
  }
  // Only a host with a desktop window can raise a system notification, so the
  // UI-request adapter alone gates it; cloud and UI-less CLI hosts never see it.
  if (deps.uiRequestAdapter) {
    tools.push(buildLocalDesktopNotifyTool(deps.uiRequestAdapter));
  }
  if (deps.mavisAgentAdapter && deps.uiRequestAdapter) {
    tools.push(buildLocalSessionOpenTool(deps.uiRequestAdapter));
    tools.push(...buildLocalSidebarUiTools(deps.uiRequestAdapter));
    tools.push(...buildLocalAppUiTools(deps.uiRequestAdapter));
    tools.push(...buildLocalPanelTools(deps.uiRequestAdapter));
  }
  if (deps.mavisAgentAdapter && deps.mavisCronAdapter) {
    tools.push(
      ...buildLocalCronTools({
        agentAdapter: deps.mavisAgentAdapter,
        cronAdapter: deps.mavisCronAdapter,
        sessionAdapter: deps.mavisSessionAdapter,
        workspaceRoot: deps.workspaceRoot,
      }),
    );
  }
  if (deps.imNotifyAdapter) {
    tools.push(
      ...buildLocalImNotifyTools({
        adapter: deps.imNotifyAdapter,
        workspaceRoot: deps.workspaceRoot,
      }),
    );
  }
  if (deps.askUserAdapter) {
    tools.push(toRuntimeTool(new LocalAskUserTool(deps.askUserAdapter)));
    tools.push(toRuntimeTool(new LocalFeatureEnableTool(deps.askUserAdapter)));
  }
  if (deps.webFetchAdapter) {
    tools.push(toRuntimeTool(new LocalWebFetchTool(deps.webFetchAdapter)));
  }
  if (deps.webSearchAdapter) {
    tools.push(toRuntimeTool(new LocalWebSearchTool(deps.webSearchAdapter)));
  }
  if (deps.taskAdapter) {
    tools.push(toRuntimeTool(new LocalTaskTool(deps.taskAdapter)));
  }
  if (deps.taskAppendAdapter) {
    tools.push(toRuntimeTool(new LocalTaskAppendTool(deps.taskAppendAdapter)));
  }
  if (deps.taskControlAdapter) {
    tools.push(
      toRuntimeTool(new LocalTaskQueryTool(deps.taskControlAdapter)),
      toRuntimeTool(new LocalTaskOutputTool(deps.taskControlAdapter)),
      toRuntimeTool(new LocalTaskStopTool(deps.taskControlAdapter)),
    );
  }
  if (deps.websiteDeployAdapter) {
    tools.push(
      toRuntimeTool(new LocalWebsiteDeployTool(deps.websiteDeployAdapter, deps.workspaceRoot)),
    );
  }
  if (deps.websiteManagementAdapter) {
    tools.push(...buildLocalWebsiteManageTools(deps.websiteManagementAdapter));
  }
  if (deps.genUiAvailable === true) {
    tools.push(...buildLocalGenUiTools());
  }
  if (deps.space) {
    const spaceToolContext = new AsyncLocalStorage<LocalRuntimeToolContext>();
    const spaceTools = buildSpaceTools<LocalRuntimeToolContext>({
      backend: deps.space.backend,
      ...(deps.space.fetchImpl ? { fetchImpl: deps.space.fetchImpl } : {}),
      ...(deps.space.assertLocalWriteAllowed
        ? {
            localFiles: createGuardedSpaceLocalFiles(
              deps.space.assertLocalWriteAllowed,
              spaceToolContext,
            ),
          }
        : {}),
      resolveLocalPath: (input) => resolveDesktopSpaceLocalPath(input, deps.workspaceRoot),
      // Only with a `skill` tool registered: a gated tool the model cannot ungate would be
      // blocked forever.
      ...(deps.skillReader ? { skillGate: sharedSpaceSkillGate } : {}),
    }).map((spaceTool) => ({
      ...spaceTool,
      impl: {
        ...spaceTool.impl,
        execute: (ctx: LocalRuntimeToolContext, args: unknown, signal?: AbortSignal) =>
          spaceToolContext.run(ctx, () => spaceTool.impl.execute(ctx, args as never, signal)),
      },
    }));
    tools.push(...spaceTools);
  }

  const map = new Map<string, LocalRuntimeTool>();
  for (const tool of tools) {
    if (map.has(tool.def.name)) {
      throw new Error(`buildLocalToolRegistry: duplicate tool name '${tool.def.name}'`);
    }
    // One entry for every namespaced tool: a trusted coordinator calling one
    // outside its allowlist is refused here, whichever adapter backs it.
    map.set(tool.def.name, withCoordinatorToolGuard(tool));
  }
  return map;
}

function createGuardedSpaceLocalFiles(
  assertLocalWriteAllowed: (
    absolutePath: string,
    signal?: AbortSignal,
    toolContext?: LocalRuntimeToolContext,
  ) => void | Promise<void>,
  spaceToolContext: AsyncLocalStorage<LocalRuntimeToolContext>,
): SpaceLocalFileAccess {
  const guard = async (target: string, signal?: AbortSignal): Promise<void> => {
    try {
      await assertLocalWriteAllowed(target, signal, spaceToolContext.getStore());
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      throw new SpaceError('NOT_ALLOWED', error instanceof Error ? error.message : String(error));
    }
  };
  return {
    ...nodeFsSpaceLocalFileAccess,
    async mkdirp(absolutePath, signal) {
      await guard(absolutePath, signal);
      await nodeFsSpaceLocalFileAccess.mkdirp(absolutePath, signal);
    },
    async receive(input) {
      await guard(input.destination, input.signal);
      return nodeFsSpaceLocalFileAccess.receive(input);
    },
  };
}

export {
  CloudSessionReader,
  CloudSessionReadError,
  readRemoteMessageResult,
  remoteMessageBody,
  type CloudSessionReaderOptions,
  type RemoteMessageResult,
} from './cloud-session-reader.js';
export { RcSessionReader, type RcControlledDevice } from './rc-session-reader.js';
export { buildCanvasPluginTools } from './canvas-plugin-tool.js';
export { buildLocalCronTools } from './local-cron-tools.js';
export {
  buildLocalTaskFileTools,
  TASK_FILE_READ_CHUNK_LIMIT_BYTES,
  TASK_FILE_TOOL_NAMES,
  type LocalTaskFileAdapter,
  type LocalTaskFileReadResult,
  type LocalTaskFileSearchResult,
} from './local-task-file-tools.js';
export {
  buildLocalSidebarSectionTools,
  sidebarSectionToolDefinitions,
} from './local-section-tools.js';
export {
  buildLocalSidebarManageTools,
  buildLocalSidebarUiTools,
} from './local-sidebar-manage-tools.js';

export {
  CRON_TOOL_NAMES,
  MAVIS_CAPABILITY_TOOL_NAMES,
  LocalSelfReminderToolDef,
  LocalSelfReminderToolDef as SelfReminderToolDef,
  cronToolDefinitions,
  selfReminderIntervalMinutes,
} from '../cron/tool-defs.js';
export {
  DESKTOP_BASH_PREVIEW_BYTES,
  DESKTOP_BASH_MAX_OUTPUT_BYTES,
  DESKTOP_BASH_MAX_PENDING_OUTPUT_BYTES,
  PTC_CHILD_FULL_OUTPUT_MAX_BYTES,
} from './output-limit.js';

export * from './background-task-runtime.js';

export {
  callMatrixTool,
  callMatrixToolRaw,
  MATRIX_TOOL_PATHS,
  MATRIX_TOOL_TIMEOUTS,
  MATRIX_WEB_FETCH_TOOL_NAME,
  readMatrixAuthRequiredReason,
  type MatrixToolContext,
  type MatrixToolLogger,
} from '../cloud/matrix-tools/index.js';

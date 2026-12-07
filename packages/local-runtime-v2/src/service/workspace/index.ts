export * from './contracts.js';
export { initializeWorkspaceSystem, type WorkspaceSystem } from './initialize.js';
export {
  HTML_PREVIEW_BRIDGE_SCRIPT_MAX_BYTES,
  WorkspaceHtmlPreviewService,
} from './html-preview.service.js';
export { WorkspaceGitService } from './workspace-git.service.js';
export { isGitRepo } from './operations/changes.js';

export { generateDefaultWorktreeBranch } from './worktree-branch.js';
export { resolveExistingWorktreeRepository } from './operations/worktree-registry.js';

export { git } from './operations/git-process.js';
export interface WorkspaceFileService {
  bindSaveInterceptor(
    interceptor: (path: string, content: string, save: () => Promise<any>) => Promise<any>,
    matches?: (path: string) => Promise<boolean>,
  ): void;
}

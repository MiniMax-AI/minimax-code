export * from './contracts.js';
export { initializeWorkspaceSystem, type WorkspaceSystem } from './initialize.js';
export {
  HTML_PREVIEW_BRIDGE_SCRIPT_MAX_BYTES,
  WorkspaceHtmlPreviewService,
} from './html-preview.service.js';
export { WorkspaceGitService } from './orchestration/workspace-git.service.js';
export { encodeWorkspaceFileChunk, MAX_RAW_CHUNK_BYTES, WorkspaceFileError } from './operations/filesystem/files.js';
export { searchWorkspaceFiles } from './operations/filesystem/file-search.js';
export { ManagedWorktreeService, type ManagedWorktreeServicePort } from './git/managed-worktrees.js';
export { isGitRepo } from './operations/changes.js';

export { generateDefaultWorktreeBranch } from './worktree-branch.js';
export {
  addWorktreeWithNewBranch,
  canonicalWorktreePath,
  resolveExistingWorktreeRepository,
} from './operations/worktree-registry.js';

export { git, gitRoot } from './operations/git-process.js';
export interface WorkspaceFileService {
  bindSaveInterceptor(
    interceptor: (path: string, content: string, save: () => Promise<any>) => Promise<any>,
    matches?: (path: string) => Promise<boolean>,
  ): void;
}

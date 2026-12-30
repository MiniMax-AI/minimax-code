import { WorkspaceFileSearchService } from './workspace-file-search.service.js';
import {
  DEFAULT_MAX_INLINE_FILE_BYTES,
  getFileSystemGitInfo,
  listFileSystemDirectories,
  listWorkspaceFileTree,
  previewWorkspaceFile,
  readWorkspaceFile,
  resolveWorkspaceFileWritePath,
  saveWorkspaceFile,
  searchWorkspaceFiles,
  WorkspaceFileError,
  WorkspaceFileUploads,
} from '../operations/filesystem/files.js';
import type { InitializeWorkspaceFileServiceOptions, WorkspaceFileService } from '../contracts.js';
import { WorkspaceFileWatcher } from '../operations/filesystem/file-watch.js';

export class WorkspaceFileServiceImpl implements WorkspaceFileService {
  private readonly searches = new WorkspaceFileSearchService();
  private readonly maxInlineFileBytes: number;
  private readonly pendingSaves = new Map<string, Promise<unknown>>();
  private readonly watcher = new WorkspaceFileWatcher();
  private readonly uploads = new WorkspaceFileUploads({
    admitTarget: (target) => this.admitChunkedTarget(target),
  });
  private closing: Promise<void> | undefined;
  private saveInterceptor?: Parameters<WorkspaceFileService['bindSaveInterceptor']>[0];
  private interceptedPath?: Parameters<WorkspaceFileService['bindSaveInterceptor']>[1];

  bindSaveInterceptor(
    interceptor: Parameters<WorkspaceFileService['bindSaveInterceptor']>[0],
    managesPath?: Parameters<WorkspaceFileService['bindSaveInterceptor']>[1],
  ): void {
    this.saveInterceptor = interceptor;
    this.interceptedPath = managesPath;
  }

  watchFiles(targets: Parameters<WorkspaceFileWatcher['open']>[0]) {
    return this.watcher.open(targets);
  }

  constructor(private readonly options: InitializeWorkspaceFileServiceOptions = {}) {
    const maxInlineFileBytes = options.maxInlineFileBytes;
    this.maxInlineFileBytes =
      Number.isSafeInteger(maxInlineFileBytes) && (maxInlineFileBytes as number) > 0
        ? (maxInlineFileBytes as number)
        : DEFAULT_MAX_INLINE_FILE_BYTES;
  }

  streamSearch(...args: Parameters<WorkspaceFileSearchService['search']>) {
    return this.searches.search(...args);
  }

  stopSearch(searchId: string): void {
    this.searches.stop(searchId);
  }

  listFileTree(input: Parameters<typeof listWorkspaceFileTree>[0]) {
    return listWorkspaceFileTree(input);
  }

  readFile(workspace: string, filePath: string, options?: Parameters<typeof readWorkspaceFile>[2]) {
    return readWorkspaceFile(workspace, filePath, options, this.maxInlineFileBytes);
  }

  async saveFile(input: Parameters<typeof saveWorkspaceFile>[0]) {
    const save = () => this.saveFileInOrder(input);
    return this.options.runFileMutation
      ? this.options.runFileMutation(input.workspace, save)
      : save();
  }

  beginUpload(input: Parameters<WorkspaceFileUploads['begin']>[0]) {
    return this.uploads.begin(input);
  }

  appendUpload(input: Parameters<WorkspaceFileUploads['append']>[0]) {
    return this.uploads.append(input);
  }

  /**
   * Ordered with whole-file saves of the same target, under the same mutation guard; every
   * attempt, including a retry after an incomplete commit, takes the guard.
   */
  async commitUpload(input: { uploadId: string }) {
    const { target, workspace } = this.uploads.ownerOf(input.uploadId);
    const commit = () => this.inTargetOrder(target, () => this.uploads.commit(input));
    return this.options.runFileMutation
      ? this.options.runFileMutation(workspace, commit)
      : commit();
  }

  abortUpload(input: { uploadId: string }) {
    return this.uploads.abort(input);
  }

  /**
   * Files the save interceptor owns (Bunny memory: validated text, written under its lock) are
   * saved whole only, so the interceptor sees the full content. Without a path predicate an
   * interceptor owns every path.
   */
  private async admitChunkedTarget(target: string): Promise<void> {
    if (!this.saveInterceptor) return;
    if (this.interceptedPath && !(await this.interceptedPath(target))) return;
    throw new WorkspaceFileError(
      'CHUNKED_UPLOAD_UNSUPPORTED',
      'This file cannot be saved in chunks; save the whole file instead',
    );
  }

  private async saveFileInOrder(input: Parameters<typeof saveWorkspaceFile>[0]) {
    const target = await resolveWorkspaceFileWritePath(input.workspace, input.filePath);
    const save = () => saveWorkspaceFile(input);
    return this.inTargetOrder(target, () =>
      this.saveInterceptor
        ? this.saveInterceptor(
            target,
            input.content ?? Buffer.from(input.contentBase64 ?? '', 'base64').toString('utf8'),
            save,
          )
        : save(),
    );
  }

  private async inTargetOrder<T>(target: string, write: () => Promise<T>): Promise<T> {
    const previous = this.pendingSaves.get(target) ?? Promise.resolve();
    const saving = (async () => {
      try {
        await previous;
      } catch {
        // A rejected save must not block later writes to this file.
      }
      return write();
    })();
    this.pendingSaves.set(target, saving);
    try {
      return await saving;
    } finally {
      if (this.pendingSaves.get(target) === saving) this.pendingSaves.delete(target);
    }
  }

  searchFiles(workspace: string, query: string, limit?: number, includeDirectories?: boolean) {
    return searchWorkspaceFiles(workspace, query, limit, includeDirectories);
  }

  previewFile(filePath: string) {
    return previewWorkspaceFile(filePath, this.maxInlineFileBytes);
  }

  listFsDirs(input: Parameters<typeof listFileSystemDirectories>[0]) {
    return listFileSystemDirectories(input);
  }

  getFsGitInfo(path: string) {
    return getFileSystemGitInfo(path);
  }

  /** Settles once uploads stopped, in-flight begins and commits ended, and temporary files went. */
  close(): Promise<void> {
    this.searches.close();
    this.watcher.close();
    // Never rejects: each pending upload only removes its own temporary file.
    this.closing ??= this.uploads.dispose();
    return this.closing;
  }
}

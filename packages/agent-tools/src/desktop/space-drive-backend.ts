import { homedir } from 'node:os';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseBatchDeleteResult,
  parseBatchItemResults,
  parseDeletePreview,
  parseDriveNode,
  parseNodeList,
  parseNodeWithPath,
  parsePreparedUpload,
  requireDownloadUrl,
  SpaceError,
  spaceErrorFromHttpStatus,
  throwIfDriveBusinessFailure,
  toDriveNumber,
  type BatchDeleteParams,
  type BatchMoveParams,
  type DriveBatchDeleteResult,
  type DriveBatchItemResult,
  type DriveDeletePreview,
  type DriveNode,
  type DriveNodeList,
  type DriveNodeWithPath,
  type DriveParent,
  type DriveQuota,
  type ListChildrenParams,
  type PrepareUploadParams,
  type PreparedDriveUpload,
  type SearchFilesParams,
  type SpaceDriveBackend,
  type UpdateFavoriteParams,
} from '../space/index.js';
import {
  accountOnHoldToolText,
  isAccountOnHoldErrorCode,
  isAccountOnHoldPayload,
  readAccountHoldWindowFromPayload,
} from '../account-hold.js';
import { readMatrixAuthRequiredReason } from '../cloud/matrix-tools/types.js';
import {
  DesktopGatewayHttpError,
  DesktopMatrixAuthError,
  readGatewayErrorMessage,
  type DesktopGatewayQuery,
  type DesktopGatewayRequest,
} from './matrix-client.js';

/** archon-biz drive routes, the same API the Space page uses, on the managed gateway host. */
export const DESKTOP_SPACE_DRIVE_PREFIX = '/minimax-cloud/api/v1/drive';
/** Classic library download on the same gateway; drive routes reject classic (`cs_`) items. */
export const DESKTOP_LIBRARY_DOWNLOAD_PATH = '/matrix/api/v1/library/download';
const DESKTOP_SPACE_DRIVE_TIMEOUT_MS = 60_000;

/** The part of DesktopMatrixClient the Space backend uses. */
export interface DesktopSpaceGateway {
  requestGatewayJson(request: DesktopGatewayRequest): Promise<Record<string, unknown>>;
}

/** SpaceDriveBackend over archon-biz HTTP, signed in as the Desktop user. */
export class DesktopSpaceDriveBackend implements SpaceDriveBackend {
  constructor(
    private readonly gateway: DesktopSpaceGateway,
    private readonly timeoutMs = DESKTOP_SPACE_DRIVE_TIMEOUT_MS,
  ) {}

  async listChildren(params: ListChildrenParams, signal?: AbortSignal): Promise<DriveNodeList> {
    return parseNodeList(
      await this.get(
        'folder/children',
        {
          parent_id: params.parentId,
          parent_path: params.parentPath,
          node_type: params.nodeType,
          order_by: params.orderBy,
          order_desc: params.orderDesc,
          favorite_only: params.favoriteOnly,
          // biz takes the multi-select filters as comma-separated strings; sources are the
          // numeric DriveNodeSource values.
          categories: params.categories?.join(','),
          sources: params.sources?.join(','),
          file_exts: params.fileExts?.join(','),
          offset: params.offset,
          limit: params.limit,
        },
        signal,
      ),
    );
  }

  async getFile(nodeId: string, signal?: AbortSignal): Promise<DriveNodeWithPath> {
    return parseNodeWithPath(await this.get(filePath(nodeId), undefined, signal));
  }

  async getFileByPath(path: string, signal?: AbortSignal): Promise<DriveNodeWithPath> {
    return parseNodeWithPath(await this.get('file/by-path', { path }, signal));
  }

  async searchFiles(params: SearchFilesParams, signal?: AbortSignal): Promise<DriveNodeList> {
    return parseNodeList(
      await this.get(
        'file',
        // Legacy (cs_) items are rejected by every drive route; leave them out.
        {
          keyword: params.keyword,
          node_type: params.nodeType,
          limit: params.limit,
          offset: params.offset,
          exclude_legacy: true,
        },
        signal,
      ),
    );
  }

  async getDownloadUrl(nodeId: string, signal?: AbortSignal): Promise<string> {
    return requireDownloadUrl(await this.get(filePath(nodeId, 'download-url'), undefined, signal));
  }

  /**
   * Signed URL of a classic library file, by the numeric id after `cs_`. Desktop only: the
   * Space page downloads classic items through the same library route.
   */
  async getLibraryDownloadUrl(libraryFileId: string, signal?: AbortSignal): Promise<string> {
    // Sent as a JSON number like the Space page does, so only ids a double holds exactly pass:
    // a larger one would silently name another file.
    if (!/^\d{1,16}$/u.test(libraryFileId) || !Number.isSafeInteger(Number(libraryFileId))) {
      throw new SpaceError('INVALID_ARGS', 'Invalid classic library file id.');
    }
    const response = await this.request({
      method: 'POST',
      pathname: DESKTOP_LIBRARY_DOWNLOAD_PATH,
      // The gateway takes the classic id as an i64 number, as the Space page sends it.
      body: { library_file_id: Number(libraryFileId) },
      signal,
    });
    // gateway-app answers with top-level fields; tolerate a `data` envelope as well.
    const data = response.data;
    return requireDownloadUrl(
      data && typeof data === 'object' && !Array.isArray(data)
        ? { ...(data as Record<string, unknown>), ...response }
        : response,
    );
  }

  async prepareUpload(
    params: PrepareUploadParams,
    signal?: AbortSignal,
  ): Promise<PreparedDriveUpload> {
    return parsePreparedUpload(await this.post('upload/prepare', { ...params }, signal));
  }

  async commitUpload(
    params: { node_id: string; upload_id: string; size_bytes: number },
    signal?: AbortSignal,
  ): Promise<DriveNode | undefined> {
    const response = await this.post('upload/commit', { ...params }, signal);
    return response.node === undefined || response.node === null
      ? undefined
      : parseDriveNode(response.node);
  }

  async createFolder(
    params: { name: string; conflict_policy: number } & DriveParent,
    signal?: AbortSignal,
  ): Promise<DriveNode> {
    return parseDriveNode((await this.post('folder', { ...params }, signal)).node);
  }

  async moveNode(
    nodeId: string,
    newParentPath: string,
    conflictPolicy: number | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.post(
      filePath(nodeId, 'move'),
      {
        new_parent_id: '',
        new_parent_path: newParentPath,
        ...(conflictPolicy === undefined ? {} : { conflict_policy: conflictPolicy }),
      },
      signal,
    );
  }

  async renameNode(nodeId: string, newName: string, signal?: AbortSignal): Promise<void> {
    await this.post(filePath(nodeId, 'rename'), { new_name: newName }, signal);
  }

  async previewDelete(nodeId: string, signal?: AbortSignal): Promise<DriveDeletePreview> {
    return parseDeletePreview(
      await this.request({
        method: 'DELETE',
        route: filePath(nodeId),
        query: { dry_run: true },
        signal,
      }),
    );
  }

  async deleteNode(nodeId: string, signal?: AbortSignal): Promise<void> {
    await this.request({ method: 'DELETE', route: filePath(nodeId), signal });
  }

  async updateFavorite(
    params: UpdateFavoriteParams,
    signal?: AbortSignal,
  ): Promise<DriveBatchItemResult[]> {
    return parseBatchItemResults(
      await this.post(
        'batch/favorite',
        { node_ids: params.node_ids, is_favorited: params.favorited },
        signal,
      ),
    );
  }

  async batchMove(params: BatchMoveParams, signal?: AbortSignal): Promise<DriveBatchItemResult[]> {
    return parseBatchItemResults(
      await this.post(
        'batch/move',
        {
          node_ids: params.node_ids,
          new_parent_id: params.new_parent_id,
          ...(params.conflict_policy === undefined
            ? {}
            : { conflict_policy: params.conflict_policy }),
        },
        signal,
      ),
    );
  }

  async batchDelete(
    params: BatchDeleteParams,
    signal?: AbortSignal,
  ): Promise<DriveBatchDeleteResult> {
    return parseBatchDeleteResult(
      await this.post(
        'batch/delete',
        { node_ids: params.node_ids, dry_run: params.dry_run },
        signal,
      ),
    );
  }

  async getQuota(signal?: AbortSignal): Promise<DriveQuota> {
    const response = await this.get('quota', undefined, signal);
    return {
      used_bytes: toDriveNumber(response.used_bytes) ?? 0,
      quota_bytes: toDriveNumber(response.quota_bytes) ?? 0,
      available_bytes: toDriveNumber(response.available_bytes) ?? 0,
      max_file_bytes: toDriveNumber(response.max_file_bytes) ?? 0,
    };
  }

  private get(
    route: string,
    query: DesktopGatewayQuery | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    return this.request({ method: 'GET', route, ...(query ? { query } : {}), signal });
  }

  private post(
    route: string,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    return this.request({ method: 'POST', route, body, signal });
  }

  private async request(input: {
    method: DesktopGatewayRequest['method'];
    /** A drive route, or a full gateway pathname for routes outside the drive prefix. */
    route?: string;
    pathname?: string;
    query?: DesktopGatewayQuery;
    body?: Record<string, unknown>;
    signal: AbortSignal | undefined;
  }): Promise<Record<string, unknown>> {
    let response: Record<string, unknown>;
    try {
      response = await this.gateway.requestGatewayJson({
        method: input.method,
        pathname: input.pathname ?? `${DESKTOP_SPACE_DRIVE_PREFIX}/${input.route ?? ''}`,
        ...(input.query ? { query: input.query } : {}),
        ...(input.body ? { body: input.body } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        timeoutMs: this.timeoutMs,
      });
    } catch (error) {
      throw gatewayFailure(error);
    }
    // The gateway answers a hold with HTTP 200 and `errorCode`, so it is read
    // before the drive business-failure mapping.
    const serverMessage = readGatewayErrorMessage(response);
    if (isAccountOnHoldPayload(response)) {
      throw accountOnHoldSpaceError(
        readAccountHoldWindowFromPayload(response)?.endAt,
        serverMessage,
      );
    }
    throwIfDriveBusinessFailure(response, serverMessage);
    const gatewayCode = toDriveNumber(response.errorCode ?? response.error_code);
    if (gatewayCode) {
      throw new SpaceError(
        'UPSTREAM',
        serverMessage ?? 'Space request failed',
        false,
        undefined,
        serverMessage,
      );
    }
    return response;
  }
}

/**
 * Desktop policy for a model-supplied local path: `~` is the home folder, relative paths start
 * at the workspace. Access outside the workspace is left to the permission engine, which sees
 * the same `local_path`.
 */
export async function resolveDesktopSpaceLocalPath(
  input: string,
  workspaceRoot: string,
): Promise<string> {
  let path = input.trim();
  if (!path) throw new SpaceError('INVALID_ARGS', 'local_path is empty.');
  if (path.startsWith('file://')) path = fileURLToPath(path);
  if (path === '~') return homedir();
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    path = resolvePath(homedir(), path.slice(2));
  }
  return isAbsolute(path) ? resolvePath(path) : resolvePath(workspaceRoot, path);
}

function filePath(nodeId: string, suffix?: string): string {
  const base = `file/${encodeURIComponent(nodeId)}`;
  return suffix ? `${base}/${suffix}` : base;
}

function accountOnHoldSpaceError(endAtMs: number | undefined, serverMessage?: string): SpaceError {
  return new SpaceError(
    'ACCOUNT_ON_HOLD',
    accountOnHoldToolText(endAtMs),
    false,
    undefined,
    serverMessage,
  );
}

function gatewayFailure(error: unknown): unknown {
  if (readMatrixAuthRequiredReason(error) === 'account_on_hold') {
    const endAt = (error as { accountHoldEndAt?: unknown }).accountHoldEndAt;
    return accountOnHoldSpaceError(typeof endAt === 'number' ? endAt : undefined);
  }
  if (error instanceof DesktopMatrixAuthError) {
    return new SpaceError(
      'UNAUTHORIZED',
      'Not signed in to MiniMax Code. Ask the user to sign in, then retry.',
    );
  }
  if (error instanceof DesktopGatewayHttpError) {
    if (isAccountOnHoldErrorCode(error.errorCode)) {
      return accountOnHoldSpaceError(
        readHoldEndAtFromText(error.responsePreview),
        error.serverMessage,
      );
    }
    if (error.statusCode === 401) {
      return spaceErrorFromHttpStatus(
        error.statusCode,
        'Authentication failed. Ask the user to sign in to MiniMax Code again, then retry.',
        error.serverMessage,
      );
    }
    return spaceErrorFromHttpStatus(
      error.statusCode,
      `${error.serverMessage ?? `HTTP ${error.statusCode}`} (path=${error.pathname})`,
      error.serverMessage,
    );
  }
  // Network failures and timeouts: toSpaceError marks them retryable UPSTREAM.
  return error;
}

/** Hold end carried by a non-2xx body preview, which is text rather than a parsed object. */
function readHoldEndAtFromText(text: string): number | undefined {
  try {
    return readAccountHoldWindowFromPayload(JSON.parse(text) as unknown)?.endAt;
  } catch {
    return undefined;
  }
}

import { SpaceError, spaceErrorFromBusinessStatus } from './errors.js';

export const DRIVE_NODE_TYPE_FOLDER = 1;
export const DRIVE_NODE_TYPE_FILE = 2;

export const DRIVE_CONFLICT_FAIL = 1;
export const DRIVE_CONFLICT_OVERWRITE = 2;
export const DRIVE_CONFLICT_AUTO_RENAME = 3;
export const DRIVE_CONFLICT_MERGE = 4;

/**
 * Move conflict policy (`DriveConflictPolicy`). Unset / 0 also means fail. This is a different
 * enum from the upload `conflict_policy` above, even though the numbers line up.
 */
export const DRIVE_MOVE_CONFLICT_FAIL = 1;
export const DRIVE_MOVE_CONFLICT_OVERWRITE = 2;
export const DRIVE_MOVE_CONFLICT_AUTO_RENAME = 3;
export const DRIVE_MOVE_CONFLICT_MERGE = 4;

/** List order (`DriveListOrderBy`). Unset / 0 is name ascending; folders always come first. */
export const DRIVE_LIST_ORDER_BY_NAME = 1;
export const DRIVE_LIST_ORDER_BY_SIZE = 2;
export const DRIVE_LIST_ORDER_BY_UPDATED_AT = 3;

/** Node provenance (`DriveNodeSource`). */
export const DRIVE_NODE_SOURCE_USER_UPLOAD = 1;
export const DRIVE_NODE_SOURCE_AGENT_DELIVERABLE = 2;
export const DRIVE_NODE_SOURCE_SYSTEM_GENERATED = 3;

/** The only `categories` values the server accepts; anything else is INVALID_PARAMS. */
export const SPACE_LIST_CATEGORIES = [
  'documents',
  'excel',
  'ppt',
  'images',
  'videos',
  'audio',
  'website',
  'other',
  'link',
] as const;

/** Server cap on one batch request, counted after de-duplication. */
export const SPACE_BATCH_MAX_NODES = 100;

/** DriveNode with i64 fields normalized to numbers. */
export interface DriveNode {
  node_id: string;
  node_type: number;
  parent_id: string;
  name: string;
  file_ext?: string;
  category?: string;
  mime_type?: string;
  size_bytes: number;
  cdn_url?: string;
  oss_key?: string;
  child_count?: number;
  created_at?: number;
  updated_at: number;
  metadata?: unknown;
  /** Deployed by PublishWebsite (true even after it goes offline). */
  is_deployed_site?: boolean;
  /** Absent when the backend does not report it; never assume false. */
  is_favorited?: boolean;
}

export interface DriveNodeWithPath {
  node: DriveNode;
  path?: string;
}

export interface DriveNodeList {
  nodes: DriveNode[];
  has_more: boolean;
}

export interface DriveUploadInstruction {
  method?: string;
  url: string;
  form_fields: Record<string, string>;
}

export interface PreparedDriveUpload {
  node_id: string;
  upload_id: string;
  /** Signed multipart form target. Absent when the server issued a presigned PUT instead. */
  upload_instruction?: DriveUploadInstruction;
  /** Presigned PUT target; the host transfers the bytes itself. */
  upload_url?: string;
  /** Content-Type bound into the presigned PUT signature; the host must send exactly this. */
  content_type?: string;
  name?: string;
  parent_id?: string;
}

export interface DriveDeletePreview {
  affected_websites: DriveNode[];
  affected_file_count?: number;
  affected_size_bytes?: number;
}

export interface DriveQuota {
  used_bytes: number;
  quota_bytes: number;
  available_bytes: number;
  max_file_bytes: number;
}

export interface ListChildrenParams {
  parentId?: string;
  parentPath?: string;
  nodeType?: number;
  /** `DRIVE_LIST_ORDER_BY_*`; unset is name ascending. Folders always come first. */
  orderBy?: number;
  /** Only applies when orderBy is set. */
  orderDesc?: boolean;
  /** Flattens favorites across folders and ignores parentId / parentPath. */
  favoriteOnly?: boolean;
  /** Filters files only; folders are always returned. */
  categories?: string[];
  /** `DRIVE_NODE_SOURCE_*`; filters files only, folders are always returned. */
  sources?: number[];
  /** Extensions without the dot; filters files only, folders are always returned. */
  fileExts?: string[];
  offset: number;
  limit: number;
}

export interface SearchFilesParams {
  keyword: string;
  /** `DRIVE_NODE_TYPE_*`; unset searches files only. */
  nodeType?: number;
  offset: number;
  limit: number;
}

/** One entry of a batch response. `status_code` 0 or absent means the item succeeded. */
export interface DriveBatchItemResult {
  node_id: string;
  /** Name after the change. Only batch move fills it, and only for the executed root. */
  name?: string;
  status_code?: number;
  status_msg?: string;
}

export interface DriveBatchDeleteResult {
  results: DriveBatchItemResult[];
  affected_websites: DriveNode[];
  /** Dry run only: totals over the deletable items, descendants counted once. */
  affected_file_count?: number;
  affected_size_bytes?: number;
}

export interface UpdateFavoriteParams {
  node_ids: string[];
  favorited: boolean;
}

export interface BatchMoveParams {
  node_ids: string[];
  /** "" is the Space root. */
  new_parent_id: string;
  /** `DRIVE_MOVE_CONFLICT_*`; unset fails on a name taken in the destination. */
  conflict_policy?: number;
}

export interface BatchDeleteParams {
  node_ids: string[];
  dry_run: boolean;
}

export type DriveParent = { parent_id: string } | { parent_path: string };

export type PrepareUploadParams = {
  file_name: string;
  size_bytes: number;
  conflict_policy: number;
} & DriveParent;

/**
 * The drive surface the Space tools need. Desktop implements it on archon-biz, cloud on
 * archon-server RPC. Implementations throw SpaceError for business and HTTP failures.
 */
export interface SpaceDriveBackend {
  listChildren(params: ListChildrenParams, signal?: AbortSignal): Promise<DriveNodeList>;
  getFile(nodeId: string, signal?: AbortSignal): Promise<DriveNodeWithPath>;
  getFileByPath(path: string, signal?: AbortSignal): Promise<DriveNodeWithPath>;
  searchFiles(params: SearchFilesParams, signal?: AbortSignal): Promise<DriveNodeList>;
  getDownloadUrl(nodeId: string, signal?: AbortSignal): Promise<string>;
  prepareUpload(params: PrepareUploadParams, signal?: AbortSignal): Promise<PreparedDriveUpload>;
  commitUpload(
    params: { node_id: string; upload_id: string; size_bytes: number },
    signal?: AbortSignal,
  ): Promise<DriveNode | undefined>;
  createFolder(
    params: { name: string; conflict_policy: number } & DriveParent,
    signal?: AbortSignal,
  ): Promise<DriveNode>;
  /** `conflictPolicy` is `DRIVE_MOVE_CONFLICT_*`; undefined fails on a name taken. */
  moveNode(
    nodeId: string,
    newParentPath: string,
    conflictPolicy: number | undefined,
    signal?: AbortSignal,
  ): Promise<void>;
  renameNode(nodeId: string, newName: string, signal?: AbortSignal): Promise<void>;
  previewDelete(nodeId: string, signal?: AbortSignal): Promise<DriveDeletePreview>;
  deleteNode(nodeId: string, signal?: AbortSignal): Promise<void>;
  getQuota(signal?: AbortSignal): Promise<DriveQuota>;
  /** Idempotent per item. A failing item never fails the batch. */
  updateFavorite(
    params: UpdateFavoriteParams,
    signal?: AbortSignal,
  ): Promise<DriveBatchItemResult[]>;
  /** Moves every item into one destination; descendants follow their ancestor. */
  batchMove(params: BatchMoveParams, signal?: AbortSignal): Promise<DriveBatchItemResult[]>;
  /** `dry_run` previews without deleting; descendants are counted once. */
  batchDelete(params: BatchDeleteParams, signal?: AbortSignal): Promise<DriveBatchDeleteResult>;
}

/** Same rule as the Space page: trust `is_deployed_site`, else metadata and cdn_url. */
export function isDeployedWebsiteNode(node: DriveNode): boolean {
  if (typeof node.is_deployed_site === 'boolean') return node.is_deployed_site;
  const metadata = parseMetadata(node.metadata);
  const subtype = (metadata as { website?: { subtype?: unknown } } | undefined)?.website?.subtype;
  if (subtype === 'deployed_site') return true;
  return node.category === 'website' && !node.oss_key && Boolean(node.cdn_url);
}

/** Link node: its url is `cdn_url` and it has no content. */
export function isLinkNode(node: DriveNode): boolean {
  return node.category === 'link' && !isFolderNode(node);
}

export function isFolderNode(node: DriveNode): boolean {
  return node.node_type === DRIVE_NODE_TYPE_FOLDER;
}

export type DriveMessageSanitizer = (raw: string | undefined) => string | undefined;

/** Business failures arrive as a successful response with a non-zero `base_resp.status_code`. */
export function throwIfDriveBusinessFailure(
  response: Record<string, unknown>,
  serverMessage?: string,
  sanitizeMessage?: DriveMessageSanitizer,
): void {
  const baseResp = response.base_resp;
  if (!baseResp || typeof baseResp !== 'object' || Array.isArray(baseResp)) return;
  const record = baseResp as { status_code?: unknown; status_msg?: unknown };
  const statusCode = toDriveNumber(record.status_code);
  if (statusCode === undefined || statusCode === 0) return;
  const rawMsg =
    typeof record.status_msg === 'string' && record.status_msg.trim()
      ? record.status_msg.trim()
      : undefined;
  const cleanMsg = sanitizeMessage ? sanitizeMessage(rawMsg) : rawMsg;
  const message = cleanMsg && cleanMsg.trim() ? cleanMsg.trim() : 'Space request failed';
  throw spaceErrorFromBusinessStatus(statusCode, message, serverMessage);
}

/** Accept a JSON number or a decimal string (i64 fields). */
export function toDriveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value.trim())) return Number(value.trim());
  return undefined;
}

export function parseDriveNode(value: unknown): DriveNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidResponse('node is missing');
  }
  const item = value as Record<string, unknown>;
  const nodeId = idField(item.node_id);
  if (!nodeId) throw invalidResponse('node.node_id is missing');
  const node: DriveNode = {
    node_id: nodeId,
    node_type: toDriveNumber(item.node_type) ?? DRIVE_NODE_TYPE_FILE,
    parent_id: idField(item.parent_id) ?? '',
    name: typeof item.name === 'string' ? item.name : '',
    size_bytes: toDriveNumber(item.size_bytes) ?? 0,
    updated_at: toDriveNumber(item.updated_at) ?? 0,
  };
  for (const key of ['file_ext', 'category', 'mime_type', 'cdn_url', 'oss_key'] as const) {
    const field = stringField(item[key]);
    if (field) node[key] = field;
  }
  const childCount = toDriveNumber(item.child_count);
  if (childCount !== undefined) node.child_count = childCount;
  const createdAt = toDriveNumber(item.created_at);
  if (createdAt !== undefined) node.created_at = createdAt;
  // archon-biz answers `metadata`, archon-server `metadata_json`.
  const metadata = item.metadata ?? item.metadata_json;
  if (metadata !== undefined && metadata !== null) node.metadata = metadata;
  if (typeof item.is_deployed_site === 'boolean') node.is_deployed_site = item.is_deployed_site;
  const favorited = item.is_favorited ?? item.isFavorited;
  if (typeof favorited === 'boolean') node.is_favorited = favorited;
  else if (typeof favorited === 'number') node.is_favorited = favorited !== 0;
  return node;
}

export function parseNodeWithPath(response: Record<string, unknown>): DriveNodeWithPath {
  const node = parseDriveNode(response.node);
  const path =
    typeof response.path === 'string' && response.path.trim() ? response.path : undefined;
  return path === undefined ? { node } : { node, path };
}

export function parseNodeList(response: Record<string, unknown>): DriveNodeList {
  const nodes = Array.isArray(response.nodes) ? response.nodes.map(parseDriveNode) : [];
  const hasMore = response.has_more ?? response.hasMore;
  return { nodes, has_more: hasMore === true };
}

export function parsePreparedUpload(response: Record<string, unknown>): PreparedDriveUpload {
  const nodeId = idField(response.node_id);
  const uploadId = idField(response.upload_id);
  if (!nodeId || !uploadId) throw invalidResponse('node_id or upload_id is missing');
  // The server issues a PostObject instruction or a presigned PUT, never both.
  const uploadUrl = stringField(response.upload_url);
  const instruction = response.upload_instruction;
  if (!uploadUrl && (instruction === undefined || instruction === null)) {
    throw invalidResponse('upload_instruction or upload_url is missing');
  }
  const contentType = stringField(response.content_type);
  return {
    node_id: nodeId,
    upload_id: uploadId,
    ...(uploadUrl
      ? { upload_url: uploadUrl, ...(contentType ? { content_type: contentType } : {}) }
      : { upload_instruction: parseUploadInstruction(instruction) }),
    ...(stringField(response.name) ? { name: stringField(response.name) } : {}),
    ...(idField(response.parent_id) ? { parent_id: idField(response.parent_id) } : {}),
  };
}

export function parseDeletePreview(response: Record<string, unknown>): DriveDeletePreview {
  const websites = Array.isArray(response.affected_websites)
    ? response.affected_websites.map(parseDriveNode)
    : [];
  const fileCount = toDriveNumber(response.affected_file_count);
  const sizeBytes = toDriveNumber(response.affected_size_bytes);
  return {
    affected_websites: websites,
    ...(fileCount !== undefined ? { affected_file_count: fileCount } : {}),
    ...(sizeBytes !== undefined ? { affected_size_bytes: sizeBytes } : {}),
  };
}

export function parseBatchItemResults(
  response: Record<string, unknown>,
  sanitizeMessage?: DriveMessageSanitizer,
): DriveBatchItemResult[] {
  const raw = Array.isArray(response.results) ? response.results : [];
  return raw.map((value) => {
    const item = (value ?? {}) as Record<string, unknown>;
    const nodeId = idField(item.node_id);
    if (!nodeId) throw invalidResponse('results[].node_id is missing');
    const statusCode = toDriveNumber(item.status_code);
    const name = stringField(item.name);
    const rawStatusMsg = stringField(item.status_msg);
    const statusMsg =
      statusCode !== undefined && statusCode !== 0 && sanitizeMessage
        ? sanitizeMessage(rawStatusMsg)
        : rawStatusMsg;
    return {
      node_id: nodeId,
      ...(name ? { name } : {}),
      ...(statusCode !== undefined ? { status_code: statusCode } : {}),
      ...(statusMsg ? { status_msg: statusMsg } : {}),
    };
  });
}

export function parseBatchDeleteResult(
  response: Record<string, unknown>,
  sanitizeMessage?: DriveMessageSanitizer,
): DriveBatchDeleteResult {
  const fileCount = toDriveNumber(response.affected_file_count);
  const sizeBytes = toDriveNumber(response.affected_size_bytes);
  return {
    results: parseBatchItemResults(response, sanitizeMessage),
    affected_websites: Array.isArray(response.affected_websites)
      ? response.affected_websites.map(parseDriveNode)
      : [],
    ...(fileCount !== undefined ? { affected_file_count: fileCount } : {}),
    ...(sizeBytes !== undefined ? { affected_size_bytes: sizeBytes } : {}),
  };
}

/** A batch item succeeded when it carries no business status code. */
export function isBatchItemOk(item: DriveBatchItemResult): boolean {
  return item.status_code === undefined || item.status_code === 0;
}

/** The per-item failure, mapped through the same contract as a single-item failure. */
export function batchItemError(item: DriveBatchItemResult): SpaceError | undefined {
  if (isBatchItemOk(item)) return undefined;
  return spaceErrorFromBusinessStatus(
    item.status_code ?? 0,
    item.status_msg ?? `${item.node_id} failed`,
  );
}

export function requireDownloadUrl(response: Record<string, unknown>): string {
  const url = stringField(response.download_url);
  if (!url) throw invalidResponse('download_url is missing');
  return url;
}

function parseUploadInstruction(value: unknown): DriveUploadInstruction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidResponse('upload_instruction is missing');
  }
  const item = value as Record<string, unknown>;
  const url = stringField(item.url);
  if (!url) throw invalidResponse('upload_instruction.url is missing');
  const fields: Record<string, string> = {};
  if (item.form_fields !== undefined && item.form_fields !== null) {
    if (typeof item.form_fields !== 'object' || Array.isArray(item.form_fields)) {
      throw invalidResponse('upload_instruction.form_fields is invalid');
    }
    for (const [key, field] of Object.entries(item.form_fields)) {
      if (typeof field !== 'string') {
        throw invalidResponse('upload_instruction.form_fields is invalid');
      }
      fields[key] = field;
    }
  }
  const method = stringField(item.method);
  return method === undefined ? { url, form_fields: fields } : { method, url, form_fields: fields };
}

function parseMetadata(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function idField(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return stringField(value);
}

function invalidResponse(detail: string): SpaceError {
  return new SpaceError('UPSTREAM', `Invalid drive response: ${detail}.`);
}

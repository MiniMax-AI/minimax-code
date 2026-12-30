import { deriveMediaKind, inferAssetMimeType } from '@mavis/shared';
import {
  getCloudDriveNodeId,
  isCommitIdTransportId,
  isHttpUrl,
  type ResolvedArtifactRole,
} from '@mavis/shared/asset-markup';
import { DriveNodeSource, DriveNodeType } from '@mavis/protocol/local';

import type { SessionFileAsset } from '../../service/session-system/index.js';

/**
 * One session file as a drive node. `role` is set for Bunny's work only. A delivered link is a
 * `link` node whose CDN URL is the link itself.
 */
export function toDriveNode(
  sessionId: string,
  file: SessionFileAsset,
  role?: ResolvedArtifactRole,
) {
  const metadata = parseAssetMetadata(file.dataJson);
  const driveNodeId = getCloudDriveNodeId({ path: file.path, ...metadata });
  const name = file.name?.trim() || fileBasename(file.path);
  return {
    nodeId: driveNodeId ?? (isCommitIdTransportId(file.path) ? file.path.slice(10) : ''),
    nodeType: DriveNodeType.File,
    parentId: '',
    name,
    ...kindFields(file, name),
    source: DriveNodeSource.AgentDeliverable,
    sessionId,
    createdAt: file.messageCreatedAtMs,
    ...(file.firstDeliveredAtMs !== undefined
      ? { firstDeliveredAtMs: file.firstDeliveredAtMs }
      : {}),
    updatedAt: file.messageCreatedAtMs,
    path: file.path,
    ...(role ? { artifactRole: role.role, artifactRoleSource: role.source } : {}),
  };
}

/** A link is its own URL; a file is typed by its name and declared type. */
function kindFields(file: SessionFileAsset, name: string) {
  if (isHttpUrl(file.path))
    return { fileExt: '', category: 'link', mimeType: '', cdnUrl: file.path };
  const type = file.assetType ?? undefined;
  return {
    fileExt: fileExtension(file.name || '') || fileExtension(file.path),
    category: deriveCategory({ path: file.path, name, type }),
    mimeType: inferAssetMimeType({ path: file.path, name, type }) ?? '',
    cdnUrl: '',
  };
}

function deriveCategory(input: {
  readonly path: string;
  readonly name: string;
  readonly type?: string;
}): string {
  const type = input.type?.trim().toLowerCase() ?? '';
  if (type === 'website') return 'website';
  const kind = deriveMediaKind(input);
  if (kind === 'image') return 'images';
  if (kind === 'video') return 'videos';
  if (kind === 'audio') return 'audio';
  const extension = fileExtension(input.name) || fileExtension(input.path);
  if (matchesFileCategory(PRESENTATION_TYPES, extension, type)) return 'ppt';
  if (matchesFileCategory(SPREADSHEET_TYPES, extension, type)) return 'excel';
  if (matchesFileCategory(DOCUMENT_TYPES, extension, type)) return 'documents';
  return '';
}

function parseAssetMetadata(raw: string): {
  readonly driveNodeId?: string;
  readonly artifactId?: string;
} {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    const driveNodeId = readMetadataString(record, [
      'driveNodeId',
      'drive_node_id',
      'nodeId',
      'node_id',
    ]);
    const artifactId = readMetadataString(record, ['artifactId', 'artifact_id']);
    return {
      ...(driveNodeId ? { driveNodeId } : {}),
      ...(artifactId ? { artifactId } : {}),
    };
  } catch {
    return {};
  }
}

function readMetadataString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) {
      return typeof value === 'string' ? value : undefined;
    }
  }
  return undefined;
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

function fileExtension(nameOrPath: string): string {
  const base = fileBasename(nameOrPath.split('#')[0]?.split('?')[0] ?? nameOrPath);
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

const PRESENTATION_TYPES = new Set(['ppt', 'pptx', 'key']);
const SPREADSHEET_TYPES = new Set(['xls', 'xlsx', 'csv', 'tsv']);
const DOCUMENT_TYPES = new Set(['doc', 'docx', 'pdf', 'txt', 'md', 'markdown', 'html', 'htm']);

function matchesFileCategory(
  values: ReadonlySet<string>,
  extension: string,
  type: string,
): boolean {
  return values.has(extension) || values.has(type);
}

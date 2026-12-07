import {
  isDeployedWebsiteNode,
  isFolderNode,
  isLinkNode,
  type DriveNode,
  type SpaceDriveBackend,
} from './drive.js';
import { DRIVE_STATUS, SpaceError } from './errors.js';
import { displayPath, libraryPath, pathSegments, serverPath } from './paths.js';

/** Item as the Space tools print it. `path` is a Space path, or null when unknown. */
export interface SpaceNode {
  node_id: string;
  path: string | null;
  name: string;
  type: 'file' | 'folder';
  size_bytes?: number;
  mime_type?: string;
  updated_at: number;
  /** Legacy (cs_) items cannot be read or changed. */
  readonly: boolean;
  /** Absent when the backend does not report it; never read an absent field as false. */
  is_favorited?: boolean;
  website?: true;
  /** Link nodes only: the url (`cdn_url`); a link has no content. */
  link?: string;
}

export function isLegacyNodeId(nodeId: string): boolean {
  return nodeId.startsWith('cs_');
}

/** Every drive route rejects legacy (cs_) items, so the tools refuse them up front. */
export function legacyItemError(nodeId: string): SpaceError {
  return new SpaceError(
    'NOT_ALLOWED',
    `${nodeId} is a legacy item (cs_ id) and cannot be read or changed. Read the local copy of the attachment instead, or ask the user to download it from the legacy items on the Space page.`,
  );
}

export function formatNode(node: DriveNode, path: string | null): SpaceNode {
  const folder = isFolderNode(node);
  const link = isLinkNode(node);
  const output: SpaceNode = {
    node_id: node.node_id,
    path: path === null ? null : displayPath(path, folder),
    name: node.name,
    type: folder ? 'folder' : 'file',
    updated_at: node.updated_at,
    readonly: isLegacyNodeId(node.node_id),
  };
  if (!folder) {
    output.size_bytes = link ? 0 : node.size_bytes;
    if (node.mime_type) output.mime_type = node.mime_type;
  }
  if (isDeployedWebsiteNode(node)) output.website = true;
  if (link) output.link = node.cdn_url ?? '';
  if (node.is_favorited !== undefined) output.is_favorited = node.is_favorited;
  return output;
}

export type SpaceTarget = { kind: 'id'; nodeId: string } | { kind: 'path'; segments: string[] };

/** A target is `space_path` or `node_id`, exactly one. Legacy ids are refused here. */
export function parseTarget(input: { space_path?: string; node_id?: string }): SpaceTarget {
  if (input.space_path !== undefined && input.node_id !== undefined) {
    throw new SpaceError('INVALID_ARGS', 'Give either space_path or node_id, not both.');
  }
  if (input.node_id !== undefined) return { kind: 'id', nodeId: parseNodeId(input.node_id) };
  if (input.space_path === undefined) {
    throw new SpaceError('INVALID_ARGS', 'Give space_path or node_id.');
  }
  return { kind: 'path', segments: pathSegments(input.space_path) };
}

export function parseNodeId(value: string): string {
  const nodeId = value.trim();
  if (!nodeId) throw new SpaceError('INVALID_ARGS', 'node_id must not be empty.');
  if (isLegacyNodeId(nodeId)) throw legacyItemError(nodeId);
  return nodeId;
}

export function assertNotRoot(target: SpaceTarget, action: string): void {
  if (target.kind === 'path' && target.segments.length === 0) {
    throw new SpaceError('INVALID_ARGS', `The Space root is not an item and cannot be ${action}.`);
  }
}

export interface ResolvedNode {
  node: DriveNode;
  /** Space path without trailing slash, or null when unknown. */
  path: string | null;
}

/** A lookup by id answers INVALID_PARAMS for a node that is gone. */
export async function getNodeById(
  drive: SpaceDriveBackend,
  nodeId: string,
  signal?: AbortSignal,
): Promise<ResolvedNode> {
  try {
    const result = await drive.getFile(nodeId, signal);
    return { node: result.node, path: result.path ?? null };
  } catch (error) {
    if (error instanceof SpaceError && error.statusCode === DRIVE_STATUS.INVALID_PARAMS) {
      throw new SpaceError('NOT_FOUND', `No item found with node_id ${nodeId}.`);
    }
    throw error;
  }
}

/** Resolve a target to its node; the root is rejected. */
export async function resolveTarget(
  drive: SpaceDriveBackend,
  target: SpaceTarget,
  signal?: AbortSignal,
): Promise<ResolvedNode> {
  if (target.kind === 'id') return getNodeById(drive, target.nodeId, signal);
  assertNotRoot(target, 'used here');
  const result = await drive.getFileByPath(serverPath(target.segments), signal);
  return { node: result.node, path: result.path ?? libraryPath(target.segments) };
}

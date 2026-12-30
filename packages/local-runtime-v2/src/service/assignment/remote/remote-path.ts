import path from 'node:path';
import {
  SSH_PROJECT_RUNTIME_ID_PREFIX,
  sshProjectIdFromRuntimeId,
} from '@mavis/shared/desktop-runtime';

/** Branded POSIX path living on an SSH host. Never pass through host `path.resolve` / `path.join`. */
export type RemotePath = string & { readonly __remotePathBrand?: never };

export interface ParsedSshProjectReference {
  readonly runtimeId: string;
  readonly subPath?: string;
}

/**
 * Parses an assignment `project` reference targeting an SSH runtime:
 * - `ssh-project:<uuid>`
 * - `ssh-project:<uuid>:relative/sub/dir`
 * Returns undefined for local paths (including Windows drive paths such as `C:\repo`).
 */
export function parseSshProjectReference(
  reference: string | undefined,
): ParsedSshProjectReference | undefined {
  const trimmed = reference?.trim();
  if (!trimmed || !trimmed.startsWith(SSH_PROJECT_RUNTIME_ID_PREFIX)) return undefined;
  const rest = trimmed.slice(SSH_PROJECT_RUNTIME_ID_PREFIX.length);
  const colonIdx = rest.indexOf(':');
  const candidateId =
    colonIdx === -1
      ? trimmed
      : `${SSH_PROJECT_RUNTIME_ID_PREFIX}${rest.slice(0, colonIdx)}`;
  if (!sshProjectIdFromRuntimeId(candidateId)) return undefined;
  if (colonIdx === -1) return { runtimeId: candidateId };
  const rawSub = rest.slice(colonIdx + 1).trim();
  if (!rawSub) return { runtimeId: candidateId };
  return { runtimeId: candidateId, subPath: rawSub };
}

/**
 * Joins a POSIX base directory on an SSH host with an optional relative sub-path using
 * `path.posix` exclusively so Windows coordinators never rewrite `/home/x` to `C:\home\x`.
 */
export function joinRemotePosixPath(baseDir: string, subPath?: string): RemotePath {
  const normalizedBase = path.posix.normalize(baseDir.replace(/\\/gu, '/'));
  if (!subPath?.trim()) return normalizedBase as RemotePath;
  const cleanSub = subPath.trim().replace(/\\/gu, '/');
  if (path.posix.isAbsolute(cleanSub)) {
    throw new Error(`Remote sub-path must be relative: ${subPath}`);
  }
  const joined = path.posix.normalize(path.posix.join(normalizedBase, cleanSub));
  const rel = path.posix.relative(normalizedBase, joined);
  if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) {
    throw new Error(`Remote sub-path escapes project directory: ${subPath}`);
  }
  return joined as RemotePath;
}

export function remoteBasename(remoteDir: string): string {
  const normalized = path.posix.normalize(remoteDir.replace(/\\/gu, '/'));
  return path.posix.basename(normalized) || normalized;
}

/**
 * Approval key scope for SSH assignments: includes runtimeId so a remote path never collides
 * with a local directory sharing the same path string (plan §6 P2 #12).
 */
export function remoteProjectApprovalKey(runtimeId: string, remoteDir: string): string {
  return `${runtimeId}:${joinRemotePosixPath(remoteDir)}`;
}

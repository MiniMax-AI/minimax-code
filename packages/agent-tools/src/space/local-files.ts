import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { PreparedDriveUpload } from './drive.js';
import { SpaceError } from './errors.js';
import {
  downloadToFile,
  postObject,
  readLocalUploadFile,
  type LocalUploadFile,
  type SpaceFetch,
} from './transfer.js';

/**
 * One prepared upload waiting for its bytes.
 *
 * The prepared target carries either a PostObject instruction (desktop, and cloud-runtime
 * before it was retired) or a presigned PUT URL (cloud: compute transfers the bytes straight to
 * object storage, so they never pass through the harness process).
 */
export interface SpaceUploadSend {
  readonly prepared: PreparedDriveUpload;
  readonly fileName: string;
  readonly mimeType: string;
  readonly local: LocalUploadFile;
  readonly fetchImpl: SpaceFetch;
  readonly signal?: AbortSignal;
}

/** One presigned GET to save at a local path. */
export interface SpaceDownloadReceive {
  /** Presigned object URL; it is a credential and never appears in errors. */
  readonly url: string;
  /** Absolute target path; its parent folders may not exist yet. */
  readonly destination: string;
  readonly fetchImpl: SpaceFetch;
  readonly signal?: AbortSignal;
}

/** What a local path names, following symlinks. */
export type SpaceLocalPathKind = 'directory' | 'file';

/**
 * Every local-filesystem touch the space_* tools make, so a host whose files do not live on the
 * harness filesystem can supply its own. All members are required: a partial access that fell
 * back to node:fs would silently read and write the harness's own disk instead of the host's.
 *
 * Desktop uses {@link nodeFsSpaceLocalFileAccess}. Cloud-harness-server injects a compute-backed
 * implementation: `probe` / `kind` / `mkdirp` go through compute.fs, and `send` / `receive`
 * hand the presigned URL to compute.transfer so the sandbox moves the bytes directly — which keeps
 * them off the harness's memory and bandwidth and free of any whole-read size cap.
 */
export interface SpaceLocalFileAccess {
  /** Size, SHA-256 and canonical path of a local file, without holding its bytes. */
  probe(absolutePath: string): Promise<LocalUploadFile>;
  /** Transfer one prepared upload's bytes to the target the server issued. */
  send(input: SpaceUploadSend): Promise<void>;
  /** What `absolutePath` names (following symlinks), or undefined when nothing is there. */
  kind(absolutePath: string): Promise<SpaceLocalPathKind | undefined>;
  /** Create a folder and any missing parents; an existing folder is not an error. */
  mkdirp(absolutePath: string, signal?: AbortSignal): Promise<void>;
  /**
   * Save one presigned GET at `destination`, creating parent folders as needed and replacing the
   * target only after the whole object arrived. Returns the SHA-256 of the saved bytes.
   */
  receive(input: SpaceDownloadReceive): Promise<{ sha256: string }>;
}

/**
 * Default access: node:fs on the local disk. Uploads stream the file as a signed multipart form
 * (PostObject only — a presigned PUT prepared target has no form fields to sign, and no host that
 * uses this default issues one); downloads stream the presigned GET to a sibling temporary file.
 */
export const nodeFsSpaceLocalFileAccess: SpaceLocalFileAccess = {
  probe: readLocalUploadFile,
  async send({ prepared, fileName, mimeType, local, fetchImpl, signal }) {
    const instruction = prepared.upload_instruction;
    if (!instruction) {
      throw new SpaceError(
        'UPSTREAM',
        'Prepared upload carries no PostObject instruction; this host cannot send it.',
      );
    }
    if (instruction.method && instruction.method.toUpperCase() !== 'POST') {
      throw new SpaceError(
        'UPSTREAM',
        `Unsupported upload method ${instruction.method} returned by the server.`,
      );
    }
    await postObject(
      {
        url: instruction.url,
        fields: instruction.form_fields,
        filePath: local.realPath,
        fileName,
        mimeType,
      },
      fetchImpl,
      signal,
    );
  },
  async kind(absolutePath) {
    const info = await stat(absolutePath).catch(() => undefined);
    if (!info) return undefined;
    return info.isDirectory() ? 'directory' : 'file';
  },
  async mkdirp(absolutePath) {
    await mkdir(absolutePath, { recursive: true });
  },
  async receive({ url, destination, fetchImpl, signal }) {
    await mkdir(dirname(destination), { recursive: true });
    const { sha256 } = await downloadToFile(url, destination, fetchImpl, signal);
    return { sha256 };
  },
};

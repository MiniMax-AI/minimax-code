import type { MessageRepository } from '../messages/repo/contract.js';
import type { SessionRepository } from '../sessions/repo/contract.js';
import type { SessionAssetRepository } from './repo/contract.js';
import type { SessionFileSyncRepository } from './repo/file-syncs.js';

export interface SessionFilesServiceOptions {
  readonly messages: Pick<MessageRepository, 'latestDisplayRowId'>;
  readonly assets: SessionAssetRepository;
  readonly fileSyncs: SessionFileSyncRepository;
  readonly sessions: Pick<SessionRepository, 'has'>;
  readonly nowMs?: () => number;
}

export interface SessionFileAsset {
  readonly messageId: string;
  readonly messageCreatedAtMs: number;
  readonly firstDeliveredAtMs?: number;
  readonly assetKey: string;
  readonly sourceTag: string;
  readonly path: string;
  readonly name: string | null;
  readonly assetType: string | null;
  readonly dataJson: string;
}

export interface SessionFilesPage {
  readonly files: readonly SessionFileAsset[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

/** Cloud sync state of one requested local file; `path` echoes the request. */
export interface SessionFileSyncState {
  readonly path: string;
  readonly nodeId: string;
  readonly drivePath?: string;
  /** True when the local file no longer matches the uploaded content. */
  readonly modified: boolean;
}

export type SessionFileSyncFailureReason = 'session-not-found' | 'file-not-found' | 'invalid-input';

export class SessionFileSyncServiceError extends Error {
  constructor(
    readonly reason: SessionFileSyncFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'SessionFileSyncServiceError';
  }
}

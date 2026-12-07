import { logger } from '../../../../infra/logging/logger.js';
import type { SessionRecord } from '../repo/contract.js';
import { isPeekSession } from '../repo/normalization.js';
import { SessionServiceError } from '../errors.js';
import type { SessionFactSink } from './record-service.js';

export interface SessionDeletionServiceOptions {
  readonly sessions: {
    get(sessionId: string): Promise<SessionRecord | undefined>;
    reparentChildren(sessionId: string, parentSessionId: string | null): Promise<void>;
  };
  readonly clearSessionReference: (session: SessionRecord) => Promise<void>;
  readonly records: { deleteSessionRecord(sessionId: string): Promise<void> };

  readonly cleanup: {
    deleteCanvas(sessionId: string): Promise<void>;
    deleteArtifacts(
      sessionId: string,
      options?: { readonly preserveUsage?: boolean },
    ): Promise<void>;
    deleteDiff(sessionId: string): Promise<void>;
    deleteCommunication(sessionId: string): Promise<void>;
    deleteChannelBindings(sessionId: string): Promise<void>;
    deleteQuestionnaires(sessionId: string): Promise<void>;
    /**
     * Assignment tasks live in the Bunny store, which has no foreign key to Sessions.
     * Best effort: a row left behind is removed by the startup orphan sweep.
     */
    deleteAssignment(sessionId: string): Promise<void>;
    deletePermissions(sessionId: string): Promise<void>;
    deleteGoal(sessionId: string): Promise<void>;
    deleteQueryCollapse(sessionId: string): Promise<void>;
    removePin(sessionId: string): Promise<void>;
    markLegacyMigrationDeleted(sessionId: string): Promise<void>;
    /** Private PPT preview snapshot files; their rows cascade with the Session record. */
    deletePptPreview(sessionId: string): Promise<void>;
  };
  readonly sideChats?: { relation(sessionId: string): { mainSessionId: string } | undefined };
  readonly facts: SessionFactSink;
}

export class SessionDeletionService {
  constructor(private readonly options: SessionDeletionServiceOptions) {}

  async deleteSession(sessionId: string): Promise<SessionRecord | undefined> {
    const current = await this.options.sessions.get(sessionId);
    if (!current) return undefined;
    if (current.runtime !== 'pi-agent') {
      throw new SessionServiceError(
        'runtime-unsupported',
        'Legacy opencode Session mutation is unavailable',
      );
    }
    const previousMainSessionId = this.options.sideChats?.relation(sessionId)?.mainSessionId;
    await this.options.cleanup.markLegacyMigrationDeleted(sessionId);
    await this.options.cleanup.deleteCanvas(sessionId);
    // Peek Sessions are ephemeral, but their token/cost ledger is not. Drop
    // transcript, files and every other Session-owned artifact while retaining
    // the usage rows keyed by side sessionId + turnId for attribution.
    if (isPeekSession(current)) {
      await this.options.cleanup.deleteArtifacts(sessionId, { preserveUsage: true });
    } else {
      await this.options.cleanup.deleteArtifacts(sessionId);
    }
    await this.options.cleanup.deleteDiff(sessionId);
    await this.options.cleanup.deleteCommunication(sessionId);
    await this.options.cleanup.deleteChannelBindings(sessionId);
    await this.options.cleanup.deleteQuestionnaires(sessionId);
    await this.deleteAssignmentBestEffort(sessionId);
    await this.options.cleanup.deletePermissions(sessionId);
    await this.options.cleanup.deleteGoal(sessionId);
    await this.options.cleanup.deleteQueryCollapse(sessionId);
    await this.options.cleanup.removePin(sessionId);
    await this.options.sessions.reparentChildren(sessionId, current.parentSessionId ?? null);
    await this.options.clearSessionReference(current);
    // Last before the record: an earlier cleanup failure keeps the Session and
    // its previews intact; a missed file is reclaimed by the startup sweep.
    await this.options.cleanup.deletePptPreview(sessionId);
    await this.options.records.deleteSessionRecord(sessionId);
    this.options.facts.handle({
      kind: 'deleted',
      sessionId,
      ...(previousMainSessionId ? { previousMainSessionId } : {}),
    });
    return current;
  }

  /** The Bunny store never blocks deleting a Session; the startup orphan sweep retries. */
  private async deleteAssignmentBestEffort(sessionId: string): Promise<void> {
    try {
      await this.options.cleanup.deleteAssignment(sessionId);
    } catch (error) {
      logger.warn(
        { sessionId, error: error instanceof Error ? error.message : String(error) },
        'Could not delete the Session task row; the startup orphan sweep removes it',
      );
    }
  }
}

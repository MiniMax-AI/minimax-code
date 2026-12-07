import { AgentServiceError } from '../../../agent/errors.js';
import type { SessionKind, SessionRecord } from '../repo/contract.js';

/**
 * Stable, narrow entry emitted when the startup full-Session-definition backfill
 * deliberately skips a single Session because the historical Agent name no longer
 * resolves. The set of fields is frozen so the runtime / product can rely on
 * them for log filtering and post-incident triage; consumers MUST NOT add
 * `systemPrompt`, captured definition bodies, or any on-disk path content.
 */
export interface SessionAgentDefinitionBackfillSkip {
  readonly code: 'AGENT_NOT_FOUND';
  readonly reason: 'startup-backfill-deleted-agent-skip';
  readonly sessionId: string;
  readonly agentName: string;
  readonly status: SessionRecord['status'];
  readonly sessionKind: SessionKind;
}

export interface SessionBackfillDiagnostics {
  /**
   * One Session in the startup backfill threw AGENT_NOT_FOUND. The Session is
   * intentionally left without a captured definition; subsequent pages continue.
   * Per-Session `ensureSessionAgentDefinition` keeps failing closed so the
   * same dead reference surfaces again the moment the owner explicitly reopens
   * the Session. The hook MUST be best-effort; throwing aborts the backfill.
   */
  reportAgentDefinitionSkip(entry: SessionAgentDefinitionBackfillSkip): void;
}

/**
 * True only when the error is an `AgentServiceError` carrying the stable
 * `AGENT_NOT_FOUND` code. Other `AgentServiceError` codes, Session-level
 * errors, plain Errors, and any wrapped error keep failing the sweep.
 */
export function isAgentNotFoundError(error: unknown): boolean {
  return error instanceof AgentServiceError && error.code === 'AGENT_NOT_FOUND';
}

export function reportDeletedAgentBackfillSkip(
  session: SessionRecord,
  diagnostics: SessionBackfillDiagnostics | undefined,
): void {
  // Telemetry delivery MUST stay best-effort here. The capture layer has
  // already decided this is a deleted-Agent skip and the sweep must continue.
  try {
    diagnostics?.reportAgentDefinitionSkip({
      code: 'AGENT_NOT_FOUND',
      reason: 'startup-backfill-deleted-agent-skip',
      sessionId: session.sessionId,
      agentName: session.agentName,
      status: session.status,
      sessionKind: session.sessionKind,
    });
  } catch (sinkError) {
    // A failing logger or network sink cannot re-escalate the skipped row.
    void sinkError;
  }
}

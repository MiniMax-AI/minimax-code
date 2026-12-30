/**
 * Startup diagnostics the Session system reports while it backfills Agent
 * definitions and repairs historical Project assignments: log lines and
 * failure reports only, no behavior.
 */
import type { LocalAgentService } from '../../service/agent/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import type {
  initializeSessionSystem,
  SessionAgentDefinitionBackfillSkip,
  SessionBackfillDiagnostics,
} from '../../service/session-system/index.js';

export function createSessionBackfillDiagnostics(input: {
  readonly logger: PluginServiceLogger;
  readonly reportFailure: ((scope: string, message: string) => void) | undefined;
}): SessionBackfillDiagnostics {
  return {
    reportAgentDefinitionSkip: (entry: SessionAgentDefinitionBackfillSkip) => {
      input.logger.warn(
        {
          code: entry.code,
          reason: entry.reason,
          sessionId: entry.sessionId,
          agentName: entry.agentName,
          status: entry.status,
          sessionKind: entry.sessionKind,
        },
        'startup_backfill_agent_definition_skipped',
      );
      input.reportFailure?.(
        'startup-backfill',
        `owner=session-system;stage=startup-backfill;reason=${entry.reason};code=${entry.code};sessionId=${entry.sessionId};agentName=${entry.agentName}`,
      );
    },
  };
}

type SessionSystemInput = Parameters<typeof initializeSessionSystem>[0];

export function createProjectHistoryRepairOptions(input: {
  readonly agentService: LocalAgentService;
  readonly logger: PluginServiceLogger;
}): Pick<
  SessionSystemInput,
  | 'rootProjectHistoryRepairDiagnostics'
  | 'legacyDefaultProjectHistoryRepairDiagnostics'
  | 'archivedProjectSidebarBaselineDiagnostics'
  | 'staleEmptySessionSweepDiagnostics'
  | 'getAgentOwnerIdentity'
> {
  return {
    rootProjectHistoryRepairDiagnostics: createRootProjectHistoryRepairDiagnostics({
      logger: input.logger,
    }),
    legacyDefaultProjectHistoryRepairDiagnostics:
      createLegacyDefaultProjectHistoryRepairDiagnostics({ logger: input.logger }),
    archivedProjectSidebarBaselineDiagnostics: createArchivedProjectSidebarBaselineDiagnostics({
      logger: input.logger,
    }),
    staleEmptySessionSweepDiagnostics: createStaleEmptySessionSweepDiagnostics({
      logger: input.logger,
    }),
    getAgentOwnerIdentity: createAgentOwnerIdentityReader(input.agentService),
  };
}

function createAgentOwnerIdentityReader(
  agentService: LocalAgentService,
): NonNullable<Parameters<typeof initializeSessionSystem>[0]['getAgentOwnerIdentity']> {
  return async (agentName) => {
    try {
      const document = await agentService.getConfigDocument(`agent:${agentName}`);
      return {
        exactOwnerName: document.exactOwnerName,
        ownerKind: document.ownerKind,
        ...(document.ownerInstanceId ? { ownerInstanceId: document.ownerInstanceId } : {}),
      };
    } catch {
      // Historical repair is evidence-bound: an unreadable current owner is not proof.
      return undefined;
    }
  };
}

function createRootProjectHistoryRepairDiagnostics(input: {
  readonly logger: PluginServiceLogger;
}): NonNullable<
  Parameters<typeof initializeSessionSystem>[0]['rootProjectHistoryRepairDiagnostics']
> {
  return {
    reportSummary: (summary) =>
      input.logger.info(
        {
          scanned: summary.scanned,
          repaired: summary.repaired,
          repairedSessionIds: summary.repairedSessionIds,
          failed: summary.failed,
          skipped: summary.skipped,
        },
        'startup_root_project_history_repair_summary',
      ),
    reportFailure: (entry) =>
      input.logger.warn(
        {
          stage: entry.stage,
          error: entry.error,
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          ...(entry.agentName ? { agentName: entry.agentName } : {}),
        },
        'startup_root_project_history_repair_failed',
      ),
  };
}

function createLegacyDefaultProjectHistoryRepairDiagnostics(input: {
  readonly logger: PluginServiceLogger;
}): NonNullable<
  Parameters<typeof initializeSessionSystem>[0]['legacyDefaultProjectHistoryRepairDiagnostics']
> {
  return {
    reportSummary: (summary) =>
      input.logger.info(
        {
          scanned: summary.scanned,
          repaired: summary.repaired,
          repairedSessionIds: summary.repairedSessionIds,
          failed: summary.failed,
          skipped: summary.skipped,
        },
        'startup_legacy_default_project_history_repair_summary',
      ),
    reportFailure: (entry) =>
      input.logger.warn(
        {
          stage: entry.stage,
          reason: entry.reason,
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          ...(entry.agentName ? { agentName: entry.agentName } : {}),
        },
        'startup_legacy_default_project_history_repair_failed',
      ),
  };
}

function createArchivedProjectSidebarBaselineDiagnostics(input: {
  readonly logger: PluginServiceLogger;
}): NonNullable<
  Parameters<typeof initializeSessionSystem>[0]['archivedProjectSidebarBaselineDiagnostics']
> {
  return {
    reportSummary: (summary) => {
      if (!summary.applied) return;
      input.logger.info(
        { hiddenProjectIds: summary.hiddenProjectIds },
        'startup_archived_project_sidebar_baseline_applied',
      );
    },
    reportFailure: (error) =>
      input.logger.warn({ error }, 'startup_archived_project_sidebar_baseline_failed'),
  };
}

function createStaleEmptySessionSweepDiagnostics(input: {
  readonly logger: PluginServiceLogger;
}): NonNullable<
  Parameters<typeof initializeSessionSystem>[0]['staleEmptySessionSweepDiagnostics']
> {
  return {
    reportSummary: (summary) => {
      if (summary.status !== 'swept' || summary.archived === 0) return;
      input.logger.info(
        {
          scanned: summary.scanned,
          archived: summary.archived,
          archivedSessionIds: summary.archivedSessionIds,
        },
        'startup_stale_empty_session_sweep_summary',
      );
    },
    reportFailure: (error) =>
      input.logger.warn({ error }, 'startup_stale_empty_session_sweep_failed'),
  };
}

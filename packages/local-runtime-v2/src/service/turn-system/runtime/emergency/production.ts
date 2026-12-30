import { isModelAccountOnHoldError } from '@mavis/shared/account-hold-error';

import { usesSegmentContextProfile } from '@mavis/shared/agent-coordination';

import type { SessionSystemOwner } from '../../../session-system/index.js';
import type { LocalAttachmentImageEncoding } from '@mavis/harness';
import {
  emergencyFilesGrantSource,
  type SessionReadableGrantSource,
} from '../session-readable-grants.js';
import type {
  CoordinatorConfigRepairPort,
  SegmentCompactionPorts,
  SegmentMetricsSink,
} from '../../compaction/segment/ports.js';
import { createEmergencyArtifacts } from './emergency-state.repository.js';
import { createHistoryRepair } from './history-repair.js';
import { classifyTurnFailure } from './turn-failure-classification.js';

type Sessions = Pick<
  SessionSystemOwner,
  'artifacts' | 'canonicalHistory' | 'coordinatorOwnership' | 'repositories' | 'sessions'
>;

/** A root conversation whose Agent declares the segment context profile. */
function isSegmentConversation(
  sessions: Pick<SessionSystemOwner, 'coordinatorOwnership'>,
  session: { readonly agentName?: string; readonly sessionType?: string } | undefined,
): boolean {
  const coordination = sessions.coordinatorOwnership.roster.coordinationOf(session?.agentName);
  return session?.sessionType === 'root' && usesSegmentContextProfile(coordination);
}

/**
 * Sessions on the segment profile: root conversations whose Agent declares it.
 * Side chats keep the default.
 */
export function segmentProfileSessions(
  sessions: Sessions,
  isSideChat: (sessionId: string) => boolean,
): (sessionId: string) => Promise<boolean> {
  return async (sessionId) =>
    !isSideChat(sessionId) &&
    isSegmentConversation(sessions, await sessions.sessions.repository.get(sessionId));
}

/** The emergency rebuild's ports of the production segment compaction (spec 2, 6, 8, 10). */
export function productionEmergencyPorts(input: {
  readonly sessions: Sessions;
  /** How a recalled image is encoded, as the Turn's own input encodes one. */
  readonly getImageEncoding: () => LocalAttachmentImageEncoding;
  readonly configRepair: CoordinatorConfigRepairPort | undefined;
  readonly metrics: SegmentMetricsSink | undefined;
}): Pick<
  SegmentCompactionPorts,
  | 'emergency'
  | 'emergencyFiles'
  | 'classifyFailure'
  | 'isUnrepairablePreparationFailure'
  | 'historyRepair'
  | 'configRepair'
  | 'metrics'
> {
  const artifacts = createEmergencyArtifacts(input.sessions.artifacts);
  return {
    emergency: artifacts.store,
    emergencyFiles: artifacts.files,
    classifyFailure: classifyTurnFailure,
    isUnrepairablePreparationFailure: isModelAccountOnHoldError,
    historyRepair: createHistoryRepair(input.sessions, input.getImageEncoding),
    ...(input.configRepair ? { configRepair: input.configRepair } : {}),
    ...(input.metrics ? { metrics: input.metrics } : {}),
  };
}

/**
 * Reading the files an emergency rebuild moved content into (spec 4.4, 10.2): a
 * segment conversation reads its own, and a task it assigned reads its assigner's.
 */
export function productionEmergencyFilesGrant(sessions: Sessions): SessionReadableGrantSource {
  return emergencyFilesGrantSource({
    conversationOf: async (sessionId) => {
      const session = await sessions.sessions.repository.get(sessionId);
      if (isSegmentConversation(sessions, session)) return sessionId;
      if (!sessions.coordinatorOwnership.isAssignedTask(sessionId)) return undefined;
      return (await sessions.repositories.assignmentTasks.get(sessionId))?.assignerSessionId;
    },
    readableDirectory: createEmergencyArtifacts(sessions.artifacts).readableDirectory,
  });
}

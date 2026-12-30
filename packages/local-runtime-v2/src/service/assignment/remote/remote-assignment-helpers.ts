import {
  isRemoteAssignment,
  type AssignmentOriginChannel,
  type SessionAssignment,
  type SessionRecord,
} from '../../session-system/index.js';
import {
  deliveredArtifacts,
  type AssignmentOptions,
  type AssignmentStatus,
  type ReserveRemoteDispatchInput,
} from '../contracts.js';
import { PEER_RUNTIME_ERROR_CODES, PeerRuntimeError } from '../../peer-runtime/index.js';
import { followUpOrigin, type TakenOver } from '../state/origin-routing.js';
import {
  taskAttachmentPaths,
  turnUserAttachmentPaths,
} from '../../../infra/conversation/dispatch-attachments.js';
import { executionLocationLabel } from '../orchestration/execution-location.js';
import { closureReason } from '../task-input.js';
import { remoteProjectApprovalKey } from './remote-path.js';

export async function remoteApprovalKeyForSession(
  { tasks, remote }: Pick<AssignmentOptions, 'tasks' | 'remote'>,
  sessionId: string,
): Promise<string | undefined> {
  const existing = await tasks.get(sessionId);
  if (!isRemoteAssignment(existing) || !remote) return undefined;
  const view = remote.facts.readCachedView(sessionId, existing);
  return remoteProjectApprovalKey(existing!.executorRuntimeId!, view?.workspaceDir || '/');
}

export function requireRemoteCoordinator(
  remote: AssignmentOptions['remote'],
): NonNullable<AssignmentOptions['remote']> {
  if (!remote) {
    throw new PeerRuntimeError(
      PEER_RUNTIME_ERROR_CODES.UNSUPPORTED_HOST,
      'SSH assignments are only available inside the Electron Desktop host.',
    );
  }
  return remote;
}

export async function requireRemoteSessionView(
  remote: AssignmentOptions['remote'],
  sessionId: string,
  assignment: SessionAssignment,
): Promise<SessionRecord> {
  const view = await remote?.facts.getSessionView(sessionId, assignment);
  if (!view || view.archived) throw new Error(`Session is missing or archived: ${sessionId}`);
  return view;
}

export async function finishRemoteTakeover(
  remote: NonNullable<AssignmentOptions['remote']>,
  original: TakenOver,
  reserved: Awaited<ReturnType<typeof remote.prepareDispatch>>,
  closeLedger: () => Promise<void>,
): Promise<void> {
  try {
    await remote.closeRemoteBeforeLedger(original.sessionId, original.assignment, 'taken_over');
    await closeLedger();
  } catch (error) {
    await reserved.fail();
    throw error;
  }
}

export function buildFollowUpAssignment(
  base: SessionAssignment,
  current: SessionAssignment | undefined,
  originChannel: AssignmentOriginChannel | undefined,
): SessionAssignment {
  if (!current) return { ...base, ...followUpOrigin(originChannel, undefined) };
  return {
    ...base,
    ...carriedTaskFields(current),
    ...followUpOrigin(originChannel, current),
    ...carriedRemoteFields(current),
  };
}

function carriedTaskFields(current: SessionAssignment): Partial<SessionAssignment> {
  return {
    ...(current.external ? { external: current.external } : {}),
    ...(current.goal ? { goal: current.goal } : {}),
    ...(current.doneWhen ? { doneWhen: current.doneWhen } : {}),
    ...(current.userWords ? { userWords: current.userWords } : {}),
    ...(current.reviewOf ? { reviewOf: { ...current.reviewOf } } : {}),
    ...(current.completion ? { completion: current.completion } : {}),
    ...(current.requestId
      ? {
          requestId: current.requestId,
          requestAssignerSessionId: current.requestAssignerSessionId,
        }
      : {}),
  };
}

function carriedRemoteFields(current: SessionAssignment): Partial<SessionAssignment> {
  return {
    ...(current.executorRuntimeId ? { executorRuntimeId: current.executorRuntimeId } : {}),
    ...(current.executorId ? { executorId: current.executorId } : {}),
    ...(current.dispatchState ? { dispatchState: current.dispatchState } : {}),
    ...(current.executorViewJson !== undefined
      ? { executorViewJson: current.executorViewJson }
      : {}),
  };
}

function extractRemoteAttachmentRef(att: unknown): { formatted: string; raw: string } | undefined {
  if (!att || typeof att !== 'object') return undefined;
  const remoteRt = Reflect.get(att, 'remote_runtime_id') ?? Reflect.get(att, 'remoteRuntimeId');
  const rawPath =
    Reflect.get(att, 'file_path') ??
    Reflect.get(att, 'filePath') ??
    Reflect.get(att, 'desktop_path');
  if (typeof rawPath !== 'string' || !rawPath.trim()) return undefined;
  const raw = rawPath.trim();
  const formatted =
    typeof remoteRt === 'string' && remoteRt.startsWith('ssh-project:')
      ? `${remoteRt}:${raw}`
      : raw;
  return { formatted, raw };
}

function extractUserTurnAttachments(msg: unknown): readonly { formatted: string; raw: string }[] {
  if (!msg || typeof msg !== 'object' || Reflect.get(msg, 'role') !== 'user') return [];
  const atts = Reflect.get(msg, 'attachments');
  if (!Array.isArray(atts)) return [];
  return atts.flatMap((att) => {
    const parsed = extractRemoteAttachmentRef(att);
    return parsed ? [parsed] : [];
  });
}

export async function remoteDispatchAttachments(
  facts: AssignmentOptions['facts'],
  { attachments, callerSessionId, callerTurnId }: ReserveRemoteDispatchInput['input'],
) {
  if (attachments !== undefined) {
    return {
      attachments: attachments.map((path) => path.trim()).filter(Boolean),
      userAttached: await turnUserAttachmentPaths(callerTurnId, (turnId) =>
        facts.messages(callerSessionId, turnId),
      ),
    };
  }
  const inherited = await collectRemoteTurnAttachmentPaths(facts, callerSessionId, callerTurnId);
  return { attachments: inherited, userAttached: new Set(inherited) };
}

async function collectRemoteTurnAttachmentPaths(
  facts: AssignmentOptions['facts'],
  callerSessionId: string,
  callerTurnId: string | undefined,
): Promise<string[]> {
  const localFiles = await taskAttachmentPaths(undefined, callerTurnId, (turnId) =>
    facts.messages(callerSessionId, turnId),
  );
  if (!callerTurnId) return [...localFiles];
  const seen = new Set<string>(localFiles);
  const combined = [...localFiles];
  try {
    const messages = await facts.messages(callerSessionId, callerTurnId);
    for (const ref of messages.flatMap(extractUserTurnAttachments)) {
      if (!seen.has(ref.formatted) && !seen.has(ref.raw)) {
        seen.add(ref.formatted);
        combined.push(ref.formatted);
      }
    }
  } catch {
    // Best-effort turn attachment extraction.
  }
  return combined;
}

function resolveRemoteConnectionState(
  identityChanged: boolean | undefined,
  runtime:
    | {
        readonly connected: boolean;
        readonly features: readonly string[];
        readonly state?: string;
      }
    | undefined,
): AssignmentStatus['connectionState'] {
  if (identityChanged) return 'identity_changed';
  if (!runtime) return undefined;
  if (!runtime.connected)
    return (runtime.state as AssignmentStatus['connectionState']) ?? 'disconnected';
  return runtime.features.includes('assignment.executor.v1') ? 'connected' : 'outdated';
}

function optionalRemoteGitFields(meta?: {
  readonly gitBranch?: string;
  readonly gitAheadCount?: number;
  readonly gitDirtyCount?: number;
}): Pick<AssignmentStatus, 'gitBranch' | 'gitAheadCount' | 'gitDirtyCount'> {
  return {
    ...(meta?.gitBranch ? { gitBranch: meta.gitBranch } : {}),
    ...(meta?.gitAheadCount !== undefined ? { gitAheadCount: meta.gitAheadCount } : {}),
    ...(meta?.gitDirtyCount !== undefined ? { gitDirtyCount: meta.gitDirtyCount } : {}),
  };
}

export function computeRemoteStatusFields(
  remote: AssignmentOptions['remote'],
  session: SessionRecord,
  assignment: SessionAssignment | undefined,
): Pick<
  AssignmentStatus,
  | 'projectName'
  | 'executorRuntimeId'
  | 'host'
  | 'connectionState'
  | 'gitBranch'
  | 'gitAheadCount'
  | 'gitDirtyCount'
> {
  if (!isRemoteAssignment(assignment) || !assignment?.executorRuntimeId) {
    return { projectName: executionLocationLabel(session) };
  }
  const meta = remote?.facts.readCachedView(session.sessionId, assignment);
  const runtime = remote?.facts.getRuntimeMeta(assignment.executorRuntimeId);
  const host = meta?.host ?? runtime?.hostDisplayName ?? runtime?.host;
  const connectionState = resolveRemoteConnectionState(meta?.identityChanged, runtime);
  return {
    projectName: meta?.projectName ?? executionLocationLabel(session),
    executorRuntimeId: assignment.executorRuntimeId,
    ...(host ? { host } : {}),
    ...(connectionState ? { connectionState } : {}),
    ...optionalRemoteGitFields(meta),
  };
}

export async function completeRemoteAssignment(
  ports: {
    readonly remote: NonNullable<AssignmentOptions['remote']>;
    readonly tasks: AssignmentOptions['tasks'];
    readonly assets: AssignmentOptions['assets'];
    readonly nowMs: AssignmentOptions['nowMs'];
    readonly serialize: <T>(fn: () => Promise<T>) => Promise<T>;
    readonly closable: (
      sessionId: string,
      input: { by: 'assigner' | 'user'; callerSessionId?: string },
    ) => Promise<SessionAssignment>;
    readonly onClosedInQueue: (sessionId: string) => Promise<void>;
    readonly status: (
      session: SessionRecord,
      assignment: SessionAssignment,
    ) => Promise<AssignmentStatus>;
  },
  input: {
    readonly sessionId: string;
    readonly state: 'completed' | 'cancelled';
    readonly by: 'assigner' | 'user';
    readonly callerSessionId?: string;
    readonly summary?: string;
  },
): Promise<AssignmentStatus> {
  const existing = await ports.closable(input.sessionId, input);
  if (input.state === 'cancelled' && !existing.pendingStart) {
    // Online stop/cancel on SSH host must succeed before writing cancelled to local ledger.
    await ports.remote.closeRemoteBeforeLedger(input.sessionId, existing, 'cancelled');
  }
  const closed = await ports.serialize(async () => {
    const current = await ports.closable(input.sessionId, input);
    if (
      current.assignerSessionId !== existing.assignerSessionId ||
      current.assignedAt !== existing.assignedAt ||
      current.executorRuntimeId !== existing.executorRuntimeId ||
      (existing.pendingStart && !current.pendingStart)
    ) {
      throw new Error('SSH assignment changed while closing');
    }
    const updated = await ports.tasks.close(input.sessionId, {
      state: input.state,
      by: input.by,
      at: ports.nowMs(),
      reason: closureReason(input),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.state === 'completed'
        ? await deliveredArtifacts(ports.assets, input.sessionId)
        : {}),
    });
    if (!updated) throw new Error('Assignment target was deleted');
    await ports.onClosedInQueue(input.sessionId);
    return updated;
  });
  if (input.state === 'completed') {
    await ports.remote.notifyRemoteCompleted(input.sessionId, closed);
  }
  const session = await requireRemoteSessionView(ports.remote, input.sessionId, closed);
  return ports.status(session, closed);
}

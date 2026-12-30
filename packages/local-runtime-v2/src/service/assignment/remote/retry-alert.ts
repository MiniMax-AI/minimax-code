import { isRemoteAssignment } from '../../session-system/index.js';
import type { AssignmentStatus } from '../contracts.js';
import type { AssignmentService } from '../orchestration/assignment.service.js';

/** A retry sends a follow-up to an existing execution, never a new dispatch. */
export function canRetryAssignmentAlert(task: AssignmentStatus): boolean {
  const { assignment, turnStartedAt, turnEndedAt } = task;
  return (
    !isRemoteAssignment(assignment) ||
    (!!assignment?.executorId &&
      assignment.dispatchState !== 'dispatch_failed' &&
      (turnStartedAt !== undefined || turnEndedAt !== undefined))
  );
}

export async function retryAssignmentAlert(
  service: Pick<AssignmentService, 'sendRemote' | 'resolveAlertCaller'>,
  task: AssignmentStatus,
  alertId: string,
  retryLocal: (sessionId: string) => Promise<void>,
): Promise<void> {
  const { assignment, session } = task;
  if (assignment && isRemoteAssignment(assignment)) {
    await service.sendRemote({
      callerSessionId: await service.resolveAlertCaller(assignment),
      sessionId: session.sessionId,
      content: '请从上次中断处继续执行任务。',
      delivery: 'queue',
      idempotencyKey: alertId,
      expectedAlertTurn: {
        stalled: assignment.completion?.reason === 'stalled',
        ...(task.turnStartedAt !== undefined ? { turnStartedAt: task.turnStartedAt } : {}),
        ...(task.turnEndedAt !== undefined ? { turnEndedAt: task.turnEndedAt } : {}),
      },
    });
    return;
  }
  await retryLocal(session.sessionId);
}

/** Application errors for a Session that is missing or a Turn submission that was rejected. */
import { ApplicationError, turnAdmissionError } from './errors.js';

export function sessionNotFound(sessionId: string): ApplicationError {
  return new ApplicationError(404, 'local_session_not_found', `Session not found: ${sessionId}`);
}

export function submissionApplicationError(
  reason:
    | 'invalid-session'
    | 'invalid-input'
    | 'active-turn'
    | 'compaction-active'
    | 'session-deleting'
    | 'session-mutating'
    | 'priority-blocked'
    | 'ingress-conflict'
    | `policy:${string}`
    | 'duplicate',
  sessionId: string,
): ApplicationError {
  if (reason === 'invalid-input') {
    return new ApplicationError(400, 'local_queue_invalid', 'Queue message is invalid');
  }
  return compactionRejectionError(reason, sessionId);
}

export function compactionRejectionError(
  ...args: Parameters<typeof genericRejectionError>
): ApplicationError {
  const admissionError = turnAdmissionError(args[0]);
  return admissionError
    ? new ApplicationError(admissionError.status, admissionError.key, admissionError.message)
    : genericRejectionError(...args);
}

function genericRejectionError(
  reason:
    | 'invalid-session'
    | 'active-turn'
    | 'compaction-active'
    | 'session-deleting'
    | 'session-mutating'
    | 'priority-blocked'
    | 'ingress-conflict'
    | `policy:${string}`
    | 'duplicate'
    | 'invalid-input',
  sessionId: string,
): ApplicationError {
  if (reason === 'invalid-session') return sessionNotFound(sessionId);
  if (reason === 'invalid-input') {
    return new ApplicationError(400, 'local_turn_invalid_input', 'Turn input is invalid');
  }
  if (reason === 'priority-blocked') {
    return new ApplicationError(
      409,
      'local_session_has_queued_messages',
      'An earlier queued message has priority',
    );
  }
  if (reason === 'ingress-conflict') {
    return new ApplicationError(409, 'local_turn_ingress_conflict', 'Turn ingress conflicts');
  }
  const policyError = policyRejectionError(reason);
  if (policyError) return policyError;
  if (reason === 'duplicate') {
    return new ApplicationError(409, 'local_turn_duplicate', 'Turn was already accepted');
  }
  if (reason === 'session-deleting') {
    return new ApplicationError(409, 'local_session_deleting', 'Session is being deleted');
  }
  if (reason === 'session-mutating') {
    return new ApplicationError(
      409,
      'local_session_mutating',
      'Session conversation is being changed',
    );
  }
  if (reason === 'compaction-active') {
    return new ApplicationError(409, 'local_session_compacting', 'Session compaction is active');
  }
  return new ApplicationError(
    409,
    'local_session_busy',
    'Session already has an active Turn. Retry with queueing enabled to deliver it later.',
  );
}

function policyRejectionError(
  reason:
    | 'invalid-session'
    | 'active-turn'
    | 'compaction-active'
    | 'session-deleting'
    | 'session-mutating'
    | 'priority-blocked'
    | 'ingress-conflict'
    | `policy:${string}`
    | 'duplicate'
    | 'invalid-input',
): ApplicationError | undefined {
  if (reason === 'policy:runtime:draining') {
    return new ApplicationError(
      503,
      'local_runtime_draining',
      'MCode is preparing to restart. Retry after reconnecting.',
    );
  }
  if (reason === 'policy:plan:lifecycle-active') {
    return new ApplicationError(
      409,
      'local_plan_lifecycle_active',
      'Plan review processing must finish before this request can run',
    );
  }
  if (reason === 'policy:plan:questionnaire-active') {
    return new ApplicationError(
      409,
      'local_plan_questionnaire_active',
      'Resolve the pending questionnaire before entering Plan Mode',
    );
  }
  if (reason === 'policy:plan:entry-disabled') {
    return new ApplicationError(
      409,
      'local_plan_entry_disabled',
      'New Plan Mode entry is temporarily disabled',
    );
  }
  if (reason === 'policy:plan:mode-conflict') {
    return new ApplicationError(
      409,
      'local_plan_mode_conflict',
      'Session mode changed before Plan Mode entry',
    );
  }
  return undefined;
}

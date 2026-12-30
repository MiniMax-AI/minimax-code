import { isLocalDirectTaskPurpose } from '../../session-system/index.js';

/**
 * §8.2: the Session V2 facts that make a Session a direct task child. Both
 * `task_append` and a user action in that child require exactly this set, so
 * one predicate decides it: a branch Session of kind `task` created for a
 * local direct task. `archived` and the owner relation stay with the callers —
 * one rejects the append, the other falls back to today's behavior.
 */
export function isDirectTaskChildSession(child: {
  readonly sessionType?: string;
  readonly sessionKind?: string;
  readonly purpose?: string;
}): boolean {
  return (
    child.sessionType === 'branch' &&
    child.sessionKind === 'task' &&
    isLocalDirectTaskPurpose(child.purpose)
  );
}

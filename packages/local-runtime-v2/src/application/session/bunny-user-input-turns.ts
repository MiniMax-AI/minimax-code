import { settleInBackground } from '../../service/plugin-system/index.js';
import type { AssignmentDispatchTrigger } from '../../service/session-system/index.js';
import {
  isUserSourcedWakeReason,
  type TurnStateLayerPort,
  type TurnWakeReason,
} from '../../service/turn-system/index.js';

export const USER_INPUT_TURN_LIMIT = 64;

/**
 * The recent Bunny Turns that took the user's own input, newest last, and what woke each
 * recent Turn, for the trigger of the tasks it dispatches.
 */
export class UserInputTurns {
  private readonly turns = new Set<string>();
  private readonly wakes = new Map<string, Exclude<AssignmentDispatchTrigger, 'unknown'>>();
  record(turnId: string): void {
    this.turns.delete(turnId);
    this.turns.add(turnId);
    if (this.turns.size > USER_INPUT_TURN_LIMIT) {
      const oldest = this.turns.values().next().value;
      if (oldest !== undefined) this.turns.delete(oldest);
    }
  }
  /** A Turn was prepared with these wake reasons. */
  woke(turnId: string, reasons: readonly TurnWakeReason[]): void {
    this.wakes.delete(turnId);
    this.wakes.set(turnId, dispatchTriggerOf(reasons));
    if (this.wakes.size > USER_INPUT_TURN_LIMIT) {
      const oldest = this.wakes.keys().next().value;
      if (oldest !== undefined) this.wakes.delete(oldest);
    }
  }
  /** What woke the Turn that dispatched a task; the user's input counts first. */
  trigger(turnId: string | undefined): AssignmentDispatchTrigger {
    if (!turnId) return 'unknown';
    if (this.turns.has(turnId)) return 'user';
    return this.wakes.get(turnId) ?? 'unknown';
  }
}

/**
 * A dispatching Turn's trigger: the user's input, then a task report it followed up on, then a
 * cron run; any other wake reads as other.
 */
function dispatchTriggerOf(
  reasons: readonly TurnWakeReason[],
): Exclude<AssignmentDispatchTrigger, 'unknown'> {
  if (reasons.some(isUserSourcedWakeReason)) return 'user';
  if (reasons.includes('task_report')) return 'task_report';
  if (reasons.includes('cron')) return 'cron';
  return 'other';
}

export function recordingUserInputTurns(
  port: TurnStateLayerPort,
  turns: UserInputTurns,
  onTurnPrepared?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly agentName: string;
    readonly wakeReasons: readonly TurnWakeReason[];
  }) => void | Promise<void>,
  onBeforePrepare?: (input: Parameters<TurnStateLayerPort['prepare']>[0]) => void,
): TurnStateLayerPort {
  return {
    ...port,
    prepare: async (input) => {
      turns.woke(input.turnId, input.wakeReasons);
      if (input.wakeReasons.some(isUserSourcedWakeReason)) turns.record(input.turnId);
      try {
        onBeforePrepare?.(input);
      } catch {
        // Optional proactive brief bookkeeping must never fail Bunny's Turn state assembly.
      }
      const prepared = await port.prepare(input);
      try {
        const pending = onTurnPrepared?.(input);
        if (pending) settleInBackground(pending);
      } catch {
        // Extension observation never interferes with turn state preparation.
      }
      return prepared;
    },
    steeredRecallPointers: (input) => {
      turns.record(input.turnId);
      return port.steeredRecallPointers?.(input) ?? '';
    },
  };
}

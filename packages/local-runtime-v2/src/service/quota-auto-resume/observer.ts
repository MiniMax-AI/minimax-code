import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { ProtocolErrorCode } from '@mavis/protocol';

import { quotaAutoResumeTurnKey as turnKey, type QuotaAutoResumeService } from './contracts.js';

interface TurnIdentity {
  readonly sessionId: string;
  readonly turnId: string;
}

type LifecycleStatus = 'running' | 'completed' | 'failed' | 'aborted';

/**
 * Bridges AgentHost Turn facts to the auto-resume owner: a started Turn means
 * the user is attending the Session again, and a terminal Turn carries the
 * product quota code the settlement needs.
 */
export class QuotaAutoResumeTurnObserver {
  private readonly quotaFailures = new Set<string>();

  constructor(private readonly service: QuotaAutoResumeService) {}

  async observeRuntimeEvent(input: {
    readonly context: TurnIdentity;
    readonly event: RuntimeEvent;
  }): Promise<void> {
    const status = lifecycleStatus(input.event);
    if (!status) return;
    if (status === 'running') {
      await this.guard(() => this.service.noteTurnStarted(input.context));
      return;
    }
    if (status === 'failed' && isQuotaExceeded(input.event)) {
      this.quotaFailures.add(turnKey(input.context));
      this.service.noteQuotaFailureObserved?.(input.context);
    }
  }

  /** Post-settlement participant: never rejects, so a Turn outcome cannot change. */
  readonly settlement = {
    settle: async (input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: 'completed' | 'failed' | 'aborted';
    }): Promise<void> => {
      const quotaExceeded = this.quotaFailures.delete(turnKey(input));
      await this.guard(() => this.service.settleTurn({ ...input, quotaExceeded }));
    },
    abandon: async (input: {
      readonly sessionId: string;
      readonly turnId: string;
    }): Promise<void> => {
      this.quotaFailures.delete(turnKey(input));
      await this.guard(() => this.service.abandonTurn(input));
    },
  };

  private async guard(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch {
      // Auto-resume is best effort: any failure leaves today's failed Turn as is.
    }
  }
}

function isQuotaExceeded(event: RuntimeEvent): boolean {
  return event.payload.error?.code === ProtocolErrorCode.USAGE_LIMIT_EXCEEDED;
}

function lifecycleStatus(event: RuntimeEvent): LifecycleStatus | undefined {
  if (
    event.type !== RuntimeEventType.SESSION_STATUS &&
    event.type !== RuntimeEventType.TURN_TERMINAL
  ) {
    return undefined;
  }
  if (event.payload.status === RuntimeEventStatus.RUNNING) return 'running';
  if (event.payload.status === RuntimeEventStatus.COMPLETED) return 'completed';
  if (event.payload.status === RuntimeEventStatus.FAILED) return 'failed';
  return event.payload.status === RuntimeEventStatus.ABORTED ? 'aborted' : undefined;
}

import type { DisplayMessageRecord, MessageRepository } from './repo/contract.js';

export interface StaleCompactionMessageRepairOptions {
  readonly messages: Pick<MessageRepository, 'upsert'>;
  readonly processStartedAtMs: number;
}

export class StaleCompactionMessageRepair {
  constructor(private readonly options: StaleCompactionMessageRepairOptions) {}

  needsRepair(messages: readonly DisplayMessageRecord[]): boolean {
    return messages.some((message, index) => this.isStale(message, index, messages.length));
  }

  async repair(
    sessionId: string,
    messages: readonly DisplayMessageRecord[],
  ): Promise<readonly DisplayMessageRecord[]> {
    const reconciled = [...messages];
    for (const [index, message] of messages.entries()) {
      if (!this.isStale(message, index, messages.length)) continue;
      const patched: DisplayMessageRecord = { ...message, kind: 'compaction_failed' };
      await this.options.messages.upsert({ sessionId, message: patched });
      reconciled[index] = patched;
    }
    return reconciled;
  }

  private isStale(message: DisplayMessageRecord, index: number, length: number): boolean {
    if (message.kind !== 'compaction_start') return false;
    const emittedByThisProcess =
      typeof message.timestamp === 'number' && message.timestamp >= this.options.processStartedAtMs;
    return !emittedByThisProcess || index !== length - 1;
  }
}

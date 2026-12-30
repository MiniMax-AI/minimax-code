import type { BunnyDb } from '../../infra/db/bunny-store.js';
import type { BunnyOutbox, BunnyOutboxTelemetry } from './contracts.js';
import type { BunnyOutboxFaultHooks } from './faults.js';
import { BunnyOutboxRepository } from './outbox.repository.js';
import { BunnyOutboxService } from './outbox.service.js';

export interface BunnyOutboxInput {
  readonly bunnyDb: BunnyDb;
  readonly nowMs: () => number;
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  readonly telemetry?: BunnyOutboxTelemetry;
  /** Test faults (verify-archon G3); absent in production builds. */
  readonly fault?: BunnyOutboxFaultHooks;
}

/** Bunny's outbox over the Bunny store, with dispatch's asynchronous outlets. */
export function initializeBunnyOutbox(input: BunnyOutboxInput): BunnyOutbox {
  return new BunnyOutboxService({
    repository: new BunnyOutboxRepository(input.bunnyDb),
    nowMs: input.nowMs,
    logger: input.logger,
    ...(input.telemetry ? { telemetry: input.telemetry } : {}),
    ...(input.fault ? { fault: input.fault } : {}),
  });
}

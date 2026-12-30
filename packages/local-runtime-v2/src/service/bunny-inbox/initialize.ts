import type { BunnyDb } from '../../infra/db/bunny-store.js';
import type { BunnyInbox, BunnyInboxTelemetry } from './contracts.js';
import type { BunnyInboxFaultHooks } from './faults.js';
import { BunnyInboxRepository } from './inbox.repository.js';
import { BunnyInboxService } from './inbox.service.js';

export interface BunnyInboxInput {
  readonly bunnyDb: BunnyDb;
  readonly nowMs: () => number;
  readonly logger: { warn(fields: Record<string, unknown>, message: string): void };
  readonly telemetry?: BunnyInboxTelemetry;
  /** Test faults (verify-archon G3); absent in production builds. */
  readonly fault?: BunnyInboxFaultHooks;
}

/** Bunny's inbox and its Worker over the Bunny store. */
export function initializeBunnyInbox(input: BunnyInboxInput): BunnyInbox {
  return new BunnyInboxService({
    repository: new BunnyInboxRepository(input.bunnyDb),
    nowMs: input.nowMs,
    logger: input.logger,
    ...(input.telemetry ? { telemetry: input.telemetry } : {}),
    ...(input.fault ? { fault: input.fault } : {}),
  });
}

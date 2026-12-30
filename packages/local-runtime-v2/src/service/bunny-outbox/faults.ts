/**
 * Test faults for the outbox (verify-archon G3), set by the instance config like
 * `startupRecoveryFault`: writes of some kinds fail, or handing records of some kinds to an outlet fails. The config is read again on every write,
 * so a scenario can switch the fault off while the instance runs. Production builds ignore it.
 */
export interface BunnyOutboxFaultConfig {
  /**
   * Writes fail: of these record kinds (absent: every kind), these operations (`append`,
   * `update`; absent: both), the first `fail` of them or `'always'`.
   */
  readonly write?: { readonly kinds?: unknown; readonly ops?: unknown; readonly fail?: unknown };
  /** Handing records of these kinds (absent: every kind) to an asynchronous outlet fails. */
  readonly outlet?: { readonly kinds?: unknown };
}

export interface BunnyOutboxFaultHooks {
  /** Throws for a write the fault fails. */
  beforeWrite(op: 'append' | 'update', kind: string): void;
  /** Throws for a record the fault keeps an outlet from taking. */
  beforeHand(kind: string): void;
}

/** A write or a hand-over the test fault failed. */
class BunnyOutboxFaultError extends Error {
  override readonly name = 'BunnyOutboxFaultError';
  readonly code = 'bunny_outbox_test_fault';
}

/** The fault hooks, or undefined in a production build or when no fault is configured. */
export function resolveBunnyOutboxFault(
  read: () => BunnyOutboxFaultConfig | undefined,
  buildEnv: string,
): BunnyOutboxFaultHooks | undefined {
  if (buildEnv === 'prod' || !isObject(read())) return undefined;
  let failed = 0;
  return {
    beforeWrite: (op, kind) => {
      const config = read();
      const write = isObject(config) ? config.write : undefined;
      if (!isObject(write) || !listed(write.kinds, kind) || !listed(write.ops, op)) return;
      const fail = write.fail;
      const failing =
        fail === 'always' || (typeof fail === 'number' && Number.isInteger(fail) && failed < fail);
      if (!failing) return;
      failed += 1;
      throw new BunnyOutboxFaultError(`Bunny outbox test fault: ${op} of ${kind} fails`);
    },
    beforeHand: (kind) => {
      const config = read();
      const outlet = isObject(config) ? config.outlet : undefined;
      if (isObject(outlet) && listed(outlet.kinds, kind))
        throw new BunnyOutboxFaultError(`Bunny outbox test fault: handing ${kind} over fails`);
    },
  };
}

/** A missing list names everything. */
function listed(values: unknown, value: string): boolean {
  return values === undefined || (Array.isArray(values) && values.includes(value));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

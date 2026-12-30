/**
 * Test faults for the inbox (verify-archon G3), set by the instance config like
 * `startupRecoveryFault`: the Worker does not take some event types up, the delivery of some types
 * never returns or throws, the function an entry hands over for a user input throws, or writes of
 * some types fail. The config is read again on every check, so a
 * scenario can switch a fault off while the instance runs. Production builds ignore it.
 */
export interface BunnyInboxFaultConfig {
  /** The Worker takes no event of these types up; absent types: every type. */
  readonly hold?: { readonly types?: unknown };
  /** Delivering these types never returns: the claim stays until its lease runs out. */
  readonly stall?: { readonly types?: unknown };
  /** Delivering these types throws: each try fails and is retried until the event is given up. */
  readonly throw?: { readonly types?: unknown };
  /**
   * When the Worker starts a user input of these types (absent: every user input), the function its
   * entry handed over fails instead of running: the submitter gets that error.
   */
  readonly entry?: { readonly types?: unknown };
  /** Writes of these types (absent: every type) fail: the first `fail` of them, or `'always'`. */
  readonly write?: { readonly types?: unknown; readonly fail?: unknown };
}

/** The Worker's fault hooks; see {@link resolveBunnyInboxFault}. */
export interface BunnyInboxFaultHooks {
  /** Throws for a write the fault fails. */
  beforeWrite(type: string): void;
  /** True while the Worker must not take events of this type up. */
  holds(type: string): boolean;
  /** True while delivering this type must hang. */
  stalls(type: string): boolean;
  /** Throws while delivering this type must fail. */
  beforeDeliver(type: string): void;
  /**
   * True while the function an entry handed over for this user input type must fail; the relay
   * fails it with an error the entry's callers know.
   */
  failsEntry(type: string): boolean;
}

/** A write or a delivery the test fault failed. */
class BunnyInboxFaultError extends Error {
  override readonly name = 'BunnyInboxFaultError';
  readonly code = 'bunny_inbox_test_fault';
}

/**
 * The fault hooks, or undefined in a production build or when no fault is configured at
 * startup. Once configured, every check reads the config again.
 */
export function resolveBunnyInboxFault(
  read: () => BunnyInboxFaultConfig | undefined,
  buildEnv: string,
): BunnyInboxFaultHooks | undefined {
  if (buildEnv === 'prod' || !isObject(read())) return undefined;
  const current = (): BunnyInboxFaultConfig => {
    const value = read();
    return isObject(value) ? value : {};
  };
  let writesFailed = 0;
  return {
    beforeWrite: (type) => {
      const write = current().write;
      if (!isObject(write) || !matches(write.types, type)) return;
      const fail = write.fail;
      const failing =
        fail === 'always' ||
        (typeof fail === 'number' && Number.isInteger(fail) && writesFailed < fail);
      if (!failing) return;
      writesFailed += 1;
      throw new BunnyInboxFaultError(`Bunny inbox test fault: writing ${type} fails`);
    },
    holds: (type) => {
      const hold = current().hold;
      return isObject(hold) && matches(hold.types, type);
    },
    stalls: (type) => {
      const stall = current().stall;
      return isObject(stall) && Array.isArray(stall.types) && stall.types.includes(type);
    },
    beforeDeliver: (type) => {
      const failing = current().throw;
      if (isObject(failing) && Array.isArray(failing.types) && failing.types.includes(type))
        throw new BunnyInboxFaultError(`Bunny inbox test fault: delivering ${type} fails`);
    },
    failsEntry: (type) => {
      const entry = current().entry;
      return isObject(entry) && matches(entry.types, type);
    },
  };
}

/** A missing type list matches every type. */
function matches(types: unknown, type: string): boolean {
  return types === undefined || (Array.isArray(types) && types.includes(type));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

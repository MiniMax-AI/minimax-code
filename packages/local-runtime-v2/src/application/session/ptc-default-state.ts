import type { PtcRemoteApply, PtcUserCohort } from '@mavis/config';

interface PtcDeviceCohortRecord {
  readonly cohort: 'new' | 'existing';
  readonly decidedAt: number;
  readonly appVersion: string;
  /** Set once Apollo has had its one and only chance at this device. */
  readonly ptcRemoteApplied?: true;
}

/** Throwing from `read` or `hasSessions` means "could not tell", not "nothing there". */
interface PtcDeviceCohortStore {
  read(): unknown;
  /** First write wins, so a concurrent process can never pull the device back to undecided. */
  writeIfAbsent(record: PtcDeviceCohortRecord): void;
  /** Adds `ptcRemoteApplied` to the stored record; a missing record is left alone. */
  markApplied(): void;
  /** Whether this data directory holds any Session row, archived or deleted ones included. */
  hasSessions(): boolean;
}

interface PtcDeviceCohortLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

interface PtcDeviceCohortInput {
  readonly store: PtcDeviceCohortStore;
  readonly readExplicitPtc: () => boolean | undefined;
  readonly appVersion: string;
  readonly nowMs: () => number;
  readonly logger: PtcDeviceCohortLogger;
}

/** One Apollo answer from the renderer, plus the two local writes applying it needs. */
interface PtcRemoteApplyInput {
  /** Whether Apollo sent a `ptc_default` this build can act on. */
  readonly configured: boolean;
  /** The `beta.ptc` value Apollo wants written; read only when `configured` and `hit`. */
  readonly value?: boolean | undefined;
  /** Whether this account is in the allowlist or inside the rollout percentage. */
  readonly hit?: boolean | undefined;
  readonly version?: string | undefined;
  /** `beta.ptc` as config.yaml holds it right now, absent when nobody chose. */
  readonly readExplicitPtc: () => boolean | undefined;
  /** Writes `beta.ptc`; rejects when the write did not land. */
  readonly writeBetaPtc: (value: boolean) => Promise<void>;
}

/** The device decision Apollo gets exactly once, and the one endpoint that applies it. */
export interface RuntimePtcDefault {
  cohort(): PtcUserCohort;
  /** Whether Apollo has already had its chance at this device. */
  applied(): boolean;
  decideCohort(input: PtcDeviceCohortInput): void;
  /** Called before a Session is created, so the first Session cannot turn `new` into `existing`. */
  retryCohortWrite(): void;
  applyRemoteDefault(input: PtcRemoteApplyInput): Promise<PtcRemoteApply>;
}

function log(
  logger: PtcDeviceCohortLogger,
  level: 'info' | 'warn',
  fields: Record<string, unknown>,
  message: string,
): void {
  try {
    logger[level](fields, message);
  } catch {
    // Diagnostics must not affect startup, Session creation or the remote default.
  }
}

/**
 * `existing` counts as applied even without the flag: startup marks those devices, and a record
 * written by an older build never carried one.
 */
function readStoredRecord(
  value: unknown,
): { cohort: PtcDeviceCohortRecord['cohort']; applied: boolean } | undefined {
  const record = value as { cohort?: unknown; ptcRemoteApplied?: unknown } | null | undefined;
  const cohort = record?.cohort;
  if (cohort !== 'new' && cohort !== 'existing') return undefined;
  return { cohort, applied: cohort === 'existing' || record?.ptcRemoteApplied === true };
}

export function createRuntimePtcDefault(): RuntimePtcDefault {
  let cohort: PtcUserCohort = 'unknown';
  let applied = false;
  let context: PtcDeviceCohortInput | undefined;
  let persist: (() => void) | undefined;

  const markApplied = (input: PtcDeviceCohortInput): boolean => {
    try {
      input.store.markApplied();
      applied = true;
      return true;
    } catch (error) {
      log(input.logger, 'warn', { reason: String(error) }, 'ptc remote applied mark failed');
      return false;
    }
  };

  return {
    cohort: () => cohort,
    applied: () => applied,
    decideCohort: (input) => {
      context = input;
      try {
        const stored = readStoredRecord(input.store.read());
        if (stored) {
          cohort = stored.cohort;
          applied = stored.applied;
          return;
        }
        const existing = input.store.hasSessions() || input.readExplicitPtc() !== undefined;
        const record: PtcDeviceCohortRecord = {
          cohort: existing ? 'existing' : 'new',
          decidedAt: input.nowMs(),
          appVersion: input.appVersion,
          // An install that already holds Sessions or a saved switch never reads Apollo, so it is
          // decided here and now.
          ...(existing ? { ptcRemoteApplied: true as const } : {}),
        };
        cohort = record.cohort;
        applied = existing;
        persist = () => {
          try {
            input.store.writeIfAbsent(record);
            persist = undefined;
          } catch (error) {
            log(input.logger, 'warn', { reason: String(error) }, 'ptc device cohort write failed');
          }
        };
        persist();
      } catch (error) {
        log(input.logger, 'warn', { reason: String(error) }, 'ptc device cohort read failed');
      }
    },
    retryCohortWrite: () => persist?.(),
    applyRemoteDefault: async (input) => {
      const started = context;
      // No startup decision means no store to read, which is the same "cannot tell" answer.
      if (!started) return 'none';
      // A record that never landed is written first, so the decision below reads the stored one.
      persist?.();
      const stored = readDevice(started);
      if (!stored) return 'none';
      if (stored.applied) {
        applied = true;
        return report(started, input, 'done');
      }

      const decision = decideApply(started, input);
      if (decision.kind === 'none') return 'none';
      if (decision.kind === 'write') {
        try {
          await input.writeBetaPtc(decision.value);
        } catch (error) {
          log(started.logger, 'warn', { reason: String(error) }, 'ptc remote default write failed');
          return report(started, input, 'failed');
        }
      }
      // The mark lands after the switch, so a half-applied device reads the explicit value next
      // time and only completes the mark.
      if (!markApplied(started)) return report(started, input, 'failed');
      return report(started, input, decision.kind === 'write' ? decision.applied : 'skip');
    },
  };
}

/** The stored device record, or undefined when it could not be read or is not there at all. */
function readDevice(
  input: PtcDeviceCohortInput,
): { cohort: PtcDeviceCohortRecord['cohort']; applied: boolean } | undefined {
  let value: unknown;
  try {
    value = input.store.read();
  } catch (error) {
    log(input.logger, 'warn', { reason: String(error) }, 'ptc remote apply read failed');
    return undefined;
  }
  const stored = readStoredRecord(value);
  if (!stored) {
    log(
      input.logger,
      'warn',
      { reason: 'no device record' },
      'ptc remote apply skipped, device undecided',
    );
  }
  return stored;
}

type PtcApplyDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'mark' }
  | { readonly kind: 'write'; readonly value: boolean; readonly applied: 'on' | 'off' };

/**
 * A switch somebody already chose wins, and so does a device Apollo does not reach: both only need
 * the mark, so Apollo never looks at this device again.
 */
function decideApply(started: PtcDeviceCohortInput, input: PtcRemoteApplyInput): PtcApplyDecision {
  let explicit: boolean | undefined;
  try {
    explicit = input.readExplicitPtc();
  } catch (error) {
    log(started.logger, 'warn', { reason: String(error) }, 'ptc remote apply config read failed');
    return { kind: 'none' };
  }
  const writes =
    explicit === undefined &&
    input.configured &&
    input.hit === true &&
    typeof input.value === 'boolean';
  if (!writes) return { kind: 'mark' };
  const value = input.value === true;
  return { kind: 'write', value, applied: value ? 'on' : 'off' };
}

/** One line per answer, so a rollout can be read back from an uploaded log. */
function report(
  input: PtcDeviceCohortInput,
  answer: PtcRemoteApplyInput,
  apply: PtcRemoteApply,
): PtcRemoteApply {
  log(
    input.logger,
    'info',
    { apply, version: answer.version ?? '', value: answer.value ?? null },
    'ptc remote default applied',
  );
  return apply;
}

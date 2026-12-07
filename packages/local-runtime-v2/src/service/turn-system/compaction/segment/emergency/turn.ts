import type {
  PiTurnFailureHookDecision,
  PiTurnFailureHookInput,
} from '@mavis/agent-core/pi-turn-runner';

import type { SegmentTurnSettlement } from '@mavis/harness';
import type {
  HistoryRepair,
  EmergencyClassification,
  EmergencyFailureCategory,
  EmergencyFailureClassifier,
  EmergencyHandlingLevel,
} from '../ports.js';

/** Recovery reasons the emergency rebuild asks agent-core for. */
export const EMERGENCY_RESEND_REASON = 'bunny_resend';
export const EMERGENCY_REBUILD_REASON = 'bunny_emergency_rebuild';

/** How one handling ended (spec 12.1). */
export type EmergencyResult =
  | 'recovered'
  | 'retry_failed'
  | 'rebuild_failed'
  | 'stopped'
  | 'limit_reached'
  | 'fixed_prefix_over_limit';

export type EmergencyAction = 'resend' | 'rebuild' | 'history_repair' | 'config_rewrite';

/**
 * Why a handling ended as `rebuild_failed` (dogfood fixes spec 5.5):
 * - `history_not_aligned`: the stored history no longer matched the request.
 * - `over_soft_line`: the rebuilt request still did not fit the soft line.
 * - `file_write_failed`: content moved out of the request could not be written.
 * - `state_write_failed`: the segment limit and identifier could not be kept.
 * - `build_failed`: building the segment failed otherwise.
 * - `commit_failed`: the built segment never reached the history.
 * - `turn_ended`: the Turn ended before its rebuild was made.
 * - `config_rewrite_failed`, `history_repair_failed`: the repair itself failed.
 */
export type EmergencyFailureReason =
  | 'history_not_aligned'
  | 'over_soft_line'
  | 'file_write_failed'
  | 'state_write_failed'
  | 'build_failed'
  | 'commit_failed'
  | 'turn_ended'
  | 'config_rewrite_failed'
  | 'history_repair_failed';

/** Longest excerpt of a failure's words in the incident note (spec 5.1). */
const EXCERPT_CHARS = 200;

/** One handling, traced once its result is known. */
export interface EmergencyRecord {
  readonly turnId: string;
  readonly action: EmergencyAction;
  readonly category: EmergencyFailureCategory;
  readonly level: EmergencyHandlingLevel;
  readonly errorCode?: number;
  readonly startedAtMs: number;
  readonly replaced: Readonly<Record<string, number>>;
  readonly affinityRotated: boolean;
  readonly backupFile?: string;
  readonly result: EmergencyResult;
  /** Present when the result is `rebuild_failed`. */
  readonly failureReason?: EmergencyFailureReason;
  readonly durationMs: number;
}

/** The rebuild the next request carries out (spec 4). */
export interface PendingEmergencyRebuild {
  readonly classification: EmergencyClassification;
  readonly failedAtMs: number;
  /** The history repair the rebuild follows (spec 6.2), when it does. */
  readonly repair?: HistoryRepair;
}

/** What the controller needs from the Session around it. */
export interface EmergencyTurnPorts {
  readonly sessionId: string;
  readonly turnId: string;
  readonly nowMs: () => number;
  readonly classify: EmergencyFailureClassifier;
  /** The segment an emergency rebuild opened has not had a successful Turn yet (spec 3.5). */
  readonly segmentLimitReached: () => Promise<boolean>;
  /** A Turn of the Session completed, or waits for the user's answer. */
  readonly turnSucceeded: () => Promise<void>;
  readonly report: (record: EmergencyRecord) => void;
}

/** The result of a handling still open when the Turn settles (12.1). */
const SETTLED_RESULTS: Readonly<Record<SegmentTurnSettlement['status'], EmergencyResult>> = {
  completed: 'recovered',
  aborted: 'stopped',
  failed: 'retry_failed',
};

/**
 * `unmade`: the rebuild was not made and its request failed on purpose; that
 * failure gives way to the one the rebuild was asked for. `rebuilt`: the
 * rebuild a failure asked for was made or failed, so the Turn's later
 * failures are its own (3.6).
 */
type Phase = 'idle' | 'resending' | 'rebuilding' | 'unmade' | 'rebuilt';

/** What a trace says the handling was for. */
type HandlingKind = Pick<EmergencyClassification, 'category' | 'errorCode'> & {
  readonly level: EmergencyHandlingLevel;
};

/** A configuration rewrite makes no rebuild (spec 8). */
const CONFIG_REWRITE: HandlingKind = { category: 'builtin_config_corrupted', level: 'none' };

interface OpenRecord {
  readonly action: EmergencyAction;
  readonly classification: HandlingKind;
  readonly startedAtMs: number;
  replaced: Readonly<Record<string, number>>;
  affinityRotated: boolean;
  backupFile?: string;
  /** A rebuild that was committed; one never made takes no Turn result. */
  made?: boolean;
}

/**
 * The emergency rebuild of one Turn (spec 3): at most one resend and one
 * rebuild, a stop always wins, and each handling is traced once with its
 * result, at the latest when the Turn settles.
 */
export class EmergencyTurn {
  private phase: Phase = 'idle';
  private resendUsed = false;
  /** The Turn's one rebuild (3.5) was asked for, refused at the limit, or followed a repair. */
  private rebuildUsed = false;
  private open: OpenRecord[] = [];
  private pending: PendingEmergencyRebuild | undefined;
  private settled = false;

  constructor(private readonly ports: EmergencyTurnPorts) {}

  /** The rebuild the current recovery asks for, when it is one. */
  get pendingRebuild(): PendingEmergencyRebuild | undefined {
    return this.phase === 'rebuilding' ? this.pending : undefined;
  }

  readonly onTurnFailing = async (
    input: PiTurnFailureHookInput,
  ): Promise<PiTurnFailureHookDecision> => {
    if (this.settled || input.signal?.aborted) return { type: 'continue' };
    const afterRebuild = this.afterRebuild();
    if (afterRebuild) return afterRebuild;
    // No request started since the resend: it is the resent request that failed.
    if (this.phase === 'resending') {
      this.close('resend', 'retry_failed');
      this.phase = 'idle';
    }
    // A recovery the runner would refuse is never asked for, so nothing is traced.
    if (!input.recoverable) return { type: 'continue' };
    const classification = this.ports.classify(input.failure);
    if (!classification) return { type: 'continue' };
    if (classification.resendFirst && !this.resendUsed) {
      this.resendUsed = true;
      this.phase = 'resending';
      this.openRecord('resend', classification);
      return { type: 'recover', reason: EMERGENCY_RESEND_REASON, replay: true };
    }
    return this.rebuild(classification, input.signal);
  };

  /**
   * A request of the Turn starts. One that repeats no failed request follows
   * an answered one: when the resend was pending, it recovered (12.1).
   */
  requestStarted(repeatsFailure: boolean): void {
    if (this.phase !== 'resending' || repeatsFailure) return;
    this.close('resend', 'recovered');
    this.phase = 'idle';
  }

  /** A failure once the Turn's rebuild was asked for; undefined before that. */
  private afterRebuild(): PiTurnFailureHookDecision | undefined {
    if (this.phase === 'rebuilding' || this.phase === 'unmade') {
      // The rebuild itself failed: the Turn reports the failure it replaced (2.3, 3.7).
      if (this.phase === 'rebuilding') this.close('rebuild', 'rebuild_failed', 'commit_failed');
      this.phase = 'rebuilt';
      return { type: 'restore' };
    }
    // One rebuild per Turn; its retry failing ends the Turn (3.5, 3.6).
    return this.phase === 'rebuilt' ? { type: 'continue' } : undefined;
  }

  private async rebuild(
    classification: EmergencyClassification,
    signal: AbortSignal | undefined,
  ): Promise<PiTurnFailureHookDecision> {
    if (this.rebuildUsed) return { type: 'continue' };
    if (await this.ports.segmentLimitReached()) {
      this.rebuildUsed = true;
      this.openRecord('rebuild', classification);
      this.close('rebuild', 'limit_reached');
      return { type: 'continue' };
    }
    if (signal?.aborted) return { type: 'continue' };
    this.rebuildUsed = true;
    this.phase = 'rebuilding';
    this.pending = { classification, failedAtMs: this.ports.nowMs() };
    this.openRecord('rebuild', classification);
    return { type: 'recover', reason: EMERGENCY_REBUILD_REASON };
  }

  /**
   * The Turn's preparation repaired its history (spec 6.2). The repair is
   * never limited; the rebuild that follows it is this Turn's one rebuild,
   * made at its first request unless the segment limit holds (3.5). It
   * replaces no failure, so the resend stays the Turn's as in any other.
   */
  async historyRepaired(repair: HistoryRepair): Promise<void> {
    if (this.settled || this.phase !== 'idle') return;
    const classification = historyClassification(repair.reason);
    this.openRecord('history_repair', classification, repair.backupFile);
    this.openRecord('rebuild', classification);
    this.rebuildUsed = true;
    if (await this.ports.segmentLimitReached()) {
      this.close('rebuild', 'limit_reached');
      return;
    }
    this.phase = 'rebuilding';
    this.pending = { classification, failedAtMs: this.ports.nowMs(), repair };
  }

  /**
   * The Turn's preparation rewrote Bunny's corrupt built-in configuration
   * (spec 8); the handling takes the Turn's result when it settles.
   */
  configRewritten(backupFile: string): void {
    if (this.settled) return;
    this.openRecord('config_rewrite', CONFIG_REWRITE, backupFile);
  }

  /** The configuration was corrupt and could not be rewritten: the Turn fails as it does today. */
  configRewriteFailed(): void {
    if (this.settled) return;
    this.openRecord('config_rewrite', CONFIG_REWRITE);
    this.close('config_rewrite', 'rebuild_failed', 'config_rewrite_failed');
  }

  /** The Turn's history was corrupt and could not be repaired: it fails as it does today (3.7). */
  historyRepairFailed(): void {
    if (this.settled) return;
    this.openRecord('history_repair', historyClassification(''));
    this.close('history_repair', 'rebuild_failed', 'history_repair_failed');
  }

  /**
   * The rebuild could not be made. A rebuild asked for by a failure fails its
   * request with this result, and the Turn reports the failure it replaced
   * (2.3, 3.7); one after a history repair leaves the request as it is.
   */
  rebuildNotMade(
    failure:
      | { readonly result: 'rebuild_failed'; readonly reason: EmergencyFailureReason }
      | { readonly result: 'fixed_prefix_over_limit' },
  ) {
    if (this.phase !== 'rebuilding') return;
    this.close('rebuild', failure.result, 'reason' in failure ? failure.reason : undefined);
    this.phase = this.pending?.repair ? 'idle' : 'unmade';
    this.pending = undefined;
  }

  /** The rebuilt segment is durable; the retry follows (3.2). */
  rebuildCommitted(details: {
    readonly replaced: Readonly<Record<string, number>>;
    readonly affinityRotated: boolean;
    readonly backupFile?: string;
  }): void {
    const record = this.open.find((item) => item.action === 'rebuild');
    if (record) {
      record.made = true;
      record.replaced = details.replaced;
      record.affinityRotated = details.affinityRotated;
      if (details.backupFile) record.backupFile = details.backupFile;
    }
    // The first request after a repair retries no failure (3.6 does not apply).
    this.phase = this.pending?.repair ? 'idle' : 'rebuilt';
    this.pending = undefined;
  }

  /** The Turn settled: every open handling takes its result from the outcome (12.1). */
  async finish(settlement: SegmentTurnSettlement): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    const result = SETTLED_RESULTS[settlement.status];
    for (const record of [...this.open]) {
      // A rebuild the Turn never got to make stopped or failed before it existed.
      const made = record.action !== 'rebuild' || record.made === true;
      if (made || result === 'stopped') this.close(record.action, result);
      else this.close(record.action, 'rebuild_failed', 'turn_ended');
    }
    if (settlement.status === 'completed') await this.ports.turnSucceeded();
  }

  private openRecord(action: EmergencyAction, classification: HandlingKind, backupFile?: string) {
    this.open.push({
      action,
      classification,
      startedAtMs: this.ports.nowMs(),
      replaced: {},
      affinityRotated: false,
      ...(backupFile ? { backupFile } : {}),
    });
  }

  private close(
    action: EmergencyAction,
    result: EmergencyResult,
    failureReason?: EmergencyFailureReason,
  ): void {
    const index = this.open.findIndex((item) => item.action === action);
    const [record] = index < 0 ? [] : this.open.splice(index, 1);
    if (!record) return;
    const { classification } = record;
    this.ports.report({
      turnId: this.ports.turnId,
      action,
      category: classification.category,
      level: classification.level,
      ...(classification.errorCode === undefined ? {} : { errorCode: classification.errorCode }),
      startedAtMs: record.startedAtMs,
      replaced: record.replaced,
      affinityRotated: record.affinityRotated,
      ...(record.backupFile ? { backupFile: record.backupFile } : {}),
      result,
      ...(failureReason ? { failureReason } : {}),
      durationMs: Math.max(0, this.ports.nowMs() - record.startedAtMs),
    });
  }
}

/** A corrupt history is rebuilt at the standard level (spec 2.4), its read error as the excerpt. */
function historyClassification(reason: string): EmergencyClassification {
  return {
    category: 'history_corrupted',
    level: 'standard',
    resendFirst: false,
    excerpt: Array.from(reason.trim()).slice(0, EXCERPT_CHARS).join(''),
  };
}

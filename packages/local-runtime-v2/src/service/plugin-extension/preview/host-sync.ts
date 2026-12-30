import {
  isExtensionErrorCode,
  createExtensionDiagnostic,
  type ExtensionDiagnostic,
} from '../sdk/diagnostics.js';

import type { ActivationIdentity } from '../../turn-system/index.js';
import type { ActivationInput, ExtensionHostApi } from '../contracts.js';
import { activationExecutionKey } from './activations.js';
import type { ExtensionActivation } from './contracts.js';
import type { ExtensionActivations } from './activations.js';

/** What the session's other holders do as its activations come and go. */
interface ActivationLifecycle {
  /** A record begins to serve the session; its `session.start` waits for the promise. */
  readonly starting: (sessionId: string, record: ExtensionActivation) => Promise<void>;
  /** Releases timers and subscriptions of a retired activation. */
  readonly dispose: (sessionId: string, identity: ActivationIdentity) => void;
  /**
   * The session has no record of the plugin any more. A record replaced by another revision of
   * it, even one that is not compiled, is not this.
   */
  readonly withdrawn: (sessionId: string, pluginId: string) => void;
}

/**
 * Keeps the ExtensionHost's per-session activations equal to the session's entry records: the
 * installed records every session sees, replaced by that session's preview of the same name.
 * A session is synced when its records are first listed and again whenever they change. Host
 * activations are keyed by the full `ActivationIdentity` and the compiled revision
 * (`activationExecutionKey`): identical content switching between installed and preview retires
 * the old activation, since the tier decides which store and MCP servers its calls reach.
 */
/** A live host activation: its identity, the compiled revision it runs and when it was applied. */
type SyncedActivation = ActivationIdentity & {
  readonly executionKey: string;
  readonly epoch: number;
};

export class HostActivationSync {
  private readonly synced = new Map<string, Map<string, SyncedActivation>>();
  /** Plugins each session had a record of when last applied. */
  private readonly listed = new Map<string, ReadonlySet<string>>();
  private nextEpoch = 0;

  constructor(
    private readonly host: Pick<
      ExtensionHostApi,
      'prepare' | 'activate' | 'deactivate' | 'deleteSession'
    >,
    private readonly activations: ExtensionActivations,
    private readonly lifecycle: ActivationLifecycle,
  ) {}

  /**
   * Loads a record's revision and runs its `register` before the record may replace the live
   * one; returns why it could not, as the diagnostic a failed compile would give.
   */
  async prepare(record: ExtensionActivation): Promise<ExtensionDiagnostic | undefined> {
    if (!record.compiled) return undefined;
    const prepared = await this.host.prepare(toActivationInput(record.sessionId ?? '', record));
    if (prepared.ok) return undefined;
    if (isExtensionErrorCode(prepared.code)) {
      return { ...createExtensionDiagnostic(prepared.code), message: prepared.message };
    }
    // A load that timed out or lost its Worker: still a revision whose `register` did not finish.
    return createExtensionDiagnostic('EXTENSION_REGISTER_FAILED', {
      detail: `${prepared.code}: ${prepared.message}`,
    });
  }

  list(sessionId: string): readonly ExtensionActivation[] {
    const records = this.activations.list(sessionId);
    this.apply(sessionId, records);
    return records;
  }

  epoch(sessionId: string, pluginId: string): number | undefined {
    return this.synced.get(sessionId)?.get(pluginId)?.epoch;
  }

  syncedSessions(): readonly string[] {
    return [...this.synced.keys()];
  }

  /** Re-syncs the sessions the host already serves, or only `sessionId`. */
  refresh(sessionId?: string): void {
    const sessions = sessionId === undefined ? [...this.synced.keys()] : [sessionId];
    for (const id of sessions) this.apply(id, this.activations.list(id));
  }

  deleteSession(sessionId: string): void {
    for (const identity of this.synced.get(sessionId)?.values() ?? []) {
      this.lifecycle.dispose(sessionId, identity);
    }
    this.synced.delete(sessionId);
    this.listed.delete(sessionId);
    this.host.deleteSession(sessionId);
  }

  private apply(sessionId: string, records: readonly ExtensionActivation[]): void {
    const current = this.synced.get(sessionId) ?? new Map<string, SyncedActivation>();
    this.retireChanged(sessionId, current, records);
    for (const record of records) {
      const live = current.get(record.pluginId);
      if ((live && sameActivation(live, record)) || !record.compiled) continue;
      const ready = this.lifecycle.starting(sessionId, record);
      this.host.activate(toActivationInput(sessionId, record), ready);
      current.set(record.pluginId, {
        ...identityOf(record),
        executionKey: activationExecutionKey(record),
        epoch: ++this.nextEpoch,
      });
    }
    this.synced.set(sessionId, current);
    this.noteWithdrawn(sessionId, records);
  }

  private noteWithdrawn(sessionId: string, records: readonly ExtensionActivation[]): void {
    const listed = new Set(records.map((record) => record.pluginId));
    for (const pluginId of this.listed.get(sessionId) ?? []) {
      if (!listed.has(pluginId)) this.lifecycle.withdrawn(sessionId, pluginId);
    }
    this.listed.set(sessionId, listed);
  }

  /** Deactivates the live activations no record matches any more. */
  private retireChanged(
    sessionId: string,
    current: Map<string, SyncedActivation>,
    records: readonly ExtensionActivation[],
  ): void {
    const next = new Map(records.map((record) => [record.pluginId, record]));
    for (const [pluginId, identity] of current) {
      const record = next.get(pluginId);
      if (record && sameActivation(identity, record)) continue;
      if (record?.compiled) this.host.deactivate(sessionId, pluginId, true);
      else this.host.deactivate(sessionId, pluginId);
      this.lifecycle.dispose(sessionId, identity);
      current.delete(pluginId);
    }
  }
}

function identityOf(record: ActivationIdentity): ActivationIdentity {
  const { pluginId, tier, source, artifactDigest } = record;
  return { pluginId, tier, source, artifactDigest };
}

/**
 * The same activation: identity and compiled revision. A record recompiled from the same source
 * (another compiler or surface runtime) is a new activation, so its realm and Islands rotate.
 */
function sameActivation(live: SyncedActivation, record: ExtensionActivation): boolean {
  return (
    live.pluginId === record.pluginId &&
    live.tier === record.tier &&
    live.source === record.source &&
    live.artifactDigest === record.artifactDigest &&
    live.executionKey === activationExecutionKey(record)
  );
}

function toActivationInput(sessionId: string, record: ExtensionActivation): ActivationInput {
  return {
    sessionId,
    pluginId: record.pluginId,
    source: record.source,
    tier: record.tier,
    artifact: {
      digest: record.artifactDigest,
      executionKey: activationExecutionKey(record),
      code: record.compiled?.code ?? '',
      ...(record.surfaceBundle ? { surfaceBundle: record.surfaceBundle } : {}),
      hooks: record.scan.hooks.map((hook) => ({
        slot: hook.slot,
        ...(hook.matcher ? { matcher: hook.matcher } : {}),
      })),
      calls: record.scan.calls.map((call) => ({
        domain: call.domain,
        method: call.method,
        ...(call.server ? { server: call.server } : {}),
      })),
    },
  };
}

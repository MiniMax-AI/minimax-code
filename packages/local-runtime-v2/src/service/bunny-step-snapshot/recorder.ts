/**
 * One step = one Bunny turn. When a Bunny turn starts its state is captured as the step's
 * `start` snapshot (what that turn answered from); when it ends, as its `end` snapshot. The
 * state is read synchronously as the event arrives, so a capture never sees what came after its
 * boundary; only storing it runs on one queue. After each write only the newest `keep` steps
 * are kept. Failures are reported and never reach the turn.
 */
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import type { GlobalEvent } from '@mavis/shared/global-events';

import { type CaptureSource, type FrozenPhase, freezePhase, persistPhase } from './capture.js';
import { STEP_SNAPSHOT_SCHEMA_VERSION, type StepManifest, type StepPhase } from './contracts.js';
import { stepIdOf, type StepSnapshotStore } from './store.js';

type TurnStart = Extract<GlobalEvent, { type: 'session.start' }>['payload'];
type TurnEnd = Extract<
  GlobalEvent,
  { type: 'session.finish' | 'session.error' | 'session.abort' }
>['payload'];

export interface StepSnapshotRecorderOptions {
  readonly store: StepSnapshotStore;
  readonly dataDir: string;
  readonly source: Omit<CaptureSource, 'dataDir'>;
  readonly nowMs: () => number;
  readonly warn: (error: unknown) => void;
}

export class StepSnapshotRecorder {
  private opened: Promise<boolean> | undefined;
  /** The step of the turn running in each session (a session runs one turn at a time). */
  private readonly running = new Map<string, StepManifest>();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: StepSnapshotRecorderOptions) {}

  handle(event: GlobalEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'session.start':
        if (isBunnyAgentName(event.payload.agentName)) this.onStart(event.payload);
        break;
      case 'session.finish':
      case 'session.error':
      case 'session.abort':
        if (isBunnyAgentName(event.payload.agentName)) this.onEnd(event.type, event.payload);
        break;
      default:
        break;
    }
  }

  /** Resolves when every queued capture has been written. */
  async idle(): Promise<void> {
    for (;;) {
      const current = this.queue;
      await current;
      if (current === this.queue) return;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.idle();
  }

  private open(): Promise<boolean> {
    this.opened ??= this.openStore();
    return this.opened;
  }

  private async openStore(): Promise<boolean> {
    try {
      await this.options.store.open(this.options.dataDir);
      return true;
    } catch (error) {
      this.options.warn(error);
      return false;
    }
  }

  private onStart(payload: TurnStart): void {
    const frozen = this.freeze('start', 'session.start', payload.sessionId);
    if (!frozen) return;
    this.enqueue(async () => {
      const manifest: StepManifest = {
        schemaVersion: STEP_SNAPSHOT_SCHEMA_VERSION,
        ...this.identity(payload),
      };
      this.running.set(payload.sessionId, manifest);
      await this.write(manifest, 'start', frozen);
    });
  }

  private onEnd(trigger: string, payload: TurnEnd): void {
    const frozen = this.freeze('end', trigger, payload.sessionId);
    if (!frozen) return;
    this.enqueue(async () => {
      const open = this.running.get(payload.sessionId);
      this.running.delete(payload.sessionId);
      // A turn whose start this process did not see (or another turn's) gets a step of its own.
      const manifest =
        open && (!open.turnId || open.turnId === payload.turnId)
          ? open
          : { schemaVersion: STEP_SNAPSHOT_SCHEMA_VERSION, ...this.identity(payload) };
      await this.write(manifest, 'end', frozen);
    });
  }

  private identity(payload: TurnStart | TurnEnd) {
    const seq = this.options.store.allocateSeq();
    return {
      stepId: stepIdOf(seq),
      seq,
      sessionId: payload.sessionId,
      agentName: payload.agentName,
      ...(payload.turnId ? { turnId: payload.turnId } : {}),
      ...(payload.turnSequence !== undefined ? { turnSequence: payload.turnSequence } : {}),
    };
  }

  /** Reads the state at this boundary now; undefined (reported) when it cannot be read. */
  private freeze(phase: StepPhase, trigger: string, sessionId: string): FrozenPhase | undefined {
    const startedAt = performance.now();
    const atMs = this.options.nowMs();
    try {
      return freezePhase(
        { ...this.options.source, dataDir: this.options.dataDir },
        { atMs, trigger, startedAt, sessionId },
      );
    } catch (error) {
      this.options.warn(error);
      return undefined;
    }
  }

  private async write(
    manifest: StepManifest,
    phase: StepPhase,
    frozen: FrozenPhase,
  ): Promise<void> {
    const snapshot = await persistPhase(frozen, (content) => this.options.store.putBlob(content));
    const next: StepManifest = { ...manifest, [phase]: snapshot };
    if (this.running.get(manifest.sessionId) === manifest)
      this.running.set(manifest.sessionId, next);
    await this.options.store.writeManifest(next);
    await this.options.store.prune();
  }

  private enqueue(task: () => Promise<void>): void {
    const previous = this.queue;
    this.queue = (async () => {
      await previous;
      if (!(await this.open())) return;
      try {
        await task();
      } catch (error) {
        this.options.warn(error);
      }
    })();
  }
}

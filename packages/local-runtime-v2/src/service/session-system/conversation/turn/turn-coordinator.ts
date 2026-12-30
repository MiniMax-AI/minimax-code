import {
  SessionTurnStream,
  type ActiveResumeAnchor,
  type SessionTurnStreamFrame,
  type SessionTurnStreamFrameInput,
} from './turn-stream.js';

type ReleaseSessionLock = () => Promise<void>;

interface SessionTurnCoordinatorOptions {
  readonly acquireLock: (sessionId: string) => Promise<ReleaseSessionLock | undefined>;
  readonly loadPersistedAfter: (
    sessionId: string,
    afterMessageId: string,
  ) => Promise<{
    readonly anchorFound: boolean;
    readonly frames: readonly SessionTurnStreamFrameInput[];
  }>;
  readonly resumeWaitMs?: number;
  readonly resumePollMs?: number;
}

export interface SessionTurnHandle {
  readonly sessionId: string;
  readonly turnId: string;
  readonly signal: AbortSignal;
  readonly write: (frame: SessionTurnStreamFrameInput) => void;
  readonly writeJson: (value: unknown) => void;
  readonly checkpoint: () => { rollback(): void };
  forceCleared: boolean;
}

interface ActiveTurnRecord extends SessionTurnHandle {
  readonly controller: AbortController;
  readonly stream: SessionTurnStream;
  readonly release: ReleaseSessionLock;
}

interface SessionTurnResumeInput {
  readonly sessionId: string;
  readonly afterCursor?: string;
  readonly afterMessageId?: string;
  readonly subscriberKey?: string;
  readonly waitForActiveTurn?: boolean;
}

type SessionTurnAdmission =
  | { readonly ok: true; readonly turn: SessionTurnHandle }
  | {
      readonly ok: false;
      readonly reason: 'local-busy' | 'owned-by-other-process';
    };

type SessionTurnResumeResult =
  | { readonly ok: true; readonly frames: AsyncIterable<SessionTurnStreamFrame> }
  | { readonly ok: false; readonly reason: 'owned-by-other-process' };

type SessionTurnAbortResult =
  | { readonly ok: true; readonly turn?: SessionTurnHandle }
  | {
      readonly ok: false;
      readonly reason: 'turn-mismatch' | 'owned-by-other-process';
    };

export class SessionTurnCoordinator {
  private readonly activeTurns = new Map<string, ActiveTurnRecord>();
  private readonly startingSessions = new Set<string>();
  private readonly admissionOperationTails = new Map<string, Promise<void>>();
  private readonly resumeWaitMs: number;
  private readonly resumePollMs: number;

  constructor(private readonly options: SessionTurnCoordinatorOptions) {
    this.resumeWaitMs = options.resumeWaitMs ?? 250;
    this.resumePollMs = options.resumePollMs ?? 10;
  }

  isBusy(sessionId: string): boolean {
    return this.activeTurns.has(sessionId) || this.startingSessions.has(sessionId);
  }

  has(sessionId: string): boolean {
    return this.isBusy(sessionId);
  }

  get(sessionId: string): SessionTurnHandle | undefined {
    return this.activeTurns.get(sessionId);
  }

  isCurrent(turn: SessionTurnHandle): boolean {
    return this.activeTurns.get(turn.sessionId) === turn;
  }

  async submit(input: {
    readonly sessionId: string;
    readonly turnId: string;
  }): Promise<SessionTurnAdmission> {
    if (this.isBusy(input.sessionId)) return { ok: false, reason: 'local-busy' };
    this.startingSessions.add(input.sessionId);
    try {
      return await this.withAdmissionOperation(input.sessionId, async () => {
        const releaseLock = await this.options.acquireLock(input.sessionId);
        if (!releaseLock) return { ok: false, reason: 'owned-by-other-process' };

        const stream = new SessionTurnStream(input.turnId);
        const controller = new AbortController();
        let releasePromise: Promise<void> | undefined;
        const turn: ActiveTurnRecord = {
          sessionId: input.sessionId,
          turnId: input.turnId,
          controller,
          signal: controller.signal,
          stream,
          write: (frame) => stream.write(frame),
          writeJson: (value) => stream.write({ data: JSON.stringify(value) }),
          checkpoint: () => stream.checkpoint(),
          forceCleared: false,
          release: () => {
            releasePromise ??= releaseLock();
            return releasePromise;
          },
        };
        this.activeTurns.set(input.sessionId, turn);
        return { ok: true, turn };
      });
    } finally {
      this.startingSessions.delete(input.sessionId);
    }
  }

  async finish(turn: SessionTurnHandle): Promise<void> {
    const record = turn as ActiveTurnRecord;
    record.stream.complete();
    try {
      await record.release();
    } finally {
      if (this.activeTurns.get(record.sessionId) === record) {
        this.activeTurns.delete(record.sessionId);
      }
    }
  }

  async forceFinish(turn: SessionTurnHandle): Promise<void> {
    turn.forceCleared = true;
    await this.finish(turn);
  }

  abortActive(sessionId: string, reason?: unknown): SessionTurnHandle | undefined {
    const turn = this.activeTurns.get(sessionId);
    turn?.controller.abort(reason);
    return turn;
  }

  async abort(
    sessionId: string,
    expectedTurnId?: string,
    reason?: unknown,
    onAccepted?: (turn: SessionTurnHandle | undefined) => Promise<void>,
  ): Promise<SessionTurnAbortResult> {
    return this.withAdmissionOperation(sessionId, async () => {
      const activeTurn = this.activeTurns.get(sessionId);
      if (activeTurn) {
        if (expectedTurnId && expectedTurnId !== activeTurn.turnId) {
          return { ok: false, reason: 'turn-mismatch' };
        }
        activeTurn.controller.abort(reason);
        await onAccepted?.(activeTurn);
        return { ok: true, turn: activeTurn };
      }

      const releaseLock = await this.options.acquireLock(sessionId);
      if (!releaseLock) return { ok: false, reason: 'owned-by-other-process' };
      try {
        await onAccepted?.(undefined);
      } finally {
        await releaseLock();
      }
      return { ok: true };
    });
  }

  async resume(input: SessionTurnResumeInput): Promise<SessionTurnResumeResult> {
    let activeTurn: ActiveTurnRecord | undefined;
    const available = await this.withAdmissionOperation(input.sessionId, async () => {
      activeTurn = this.activeTurns.get(input.sessionId);
      if (activeTurn) return true;
      const releaseLock = await this.options.acquireLock(input.sessionId);
      if (!releaseLock) return false;
      await releaseLock();
      return true;
    });
    if (!available) return { ok: false, reason: 'owned-by-other-process' };
    if (!activeTurn && input.waitForActiveTurn) {
      activeTurn = await this.waitForActiveTurn(input.sessionId);
    }
    if (activeTurn) {
      const anchor = await this.activeAnchor(input);
      return {
        ok: true,
        frames: activeTurn.stream.open(anchor, {
          ...(input.subscriberKey ? { subscriberKey: input.subscriberKey } : {}),
        }),
      };
    }
    return { ok: true, frames: await this.idleFrames(input) };
  }

  private async activeAnchor(
    input: SessionTurnResumeInput,
  ): Promise<ActiveResumeAnchor | undefined> {
    if (input.afterCursor) {
      return { kind: 'cursor', afterCursor: input.afterCursor };
    }
    const afterMessageId = input.afterMessageId;
    if (!afterMessageId) return undefined;
    const replay = await this.options.loadPersistedAfter(input.sessionId, afterMessageId);
    return {
      kind: 'message',
      afterMessageId,
      existsInHistory: replay.anchorFound,
    };
  }

  private async idleFrames(
    input: SessionTurnResumeInput,
  ): Promise<AsyncIterable<SessionTurnStreamFrame>> {
    if (!input.afterMessageId) return completedFrames([]);
    const replay = await this.options.loadPersistedAfter(input.sessionId, input.afterMessageId);
    if (!replay.anchorFound) return completedFrames([{ kind: 'resume-overflow' }]);
    return completedFrames(replay.frames.map((frame) => ({ kind: 'data', data: frame.data })));
  }

  private async waitForActiveTurn(sessionId: string): Promise<ActiveTurnRecord | undefined> {
    const deadline = Date.now() + this.resumeWaitMs;
    while (Date.now() < deadline) {
      const activeTurn = this.activeTurns.get(sessionId);
      if (activeTurn) return activeTurn;
      await new Promise((resolve) => setTimeout(resolve, this.resumePollMs));
    }
    return this.activeTurns.get(sessionId);
  }

  private async withAdmissionOperation<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.admissionOperationTails.get(sessionId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.admissionOperationTails.set(sessionId, current);
    if (previous) await previous;
    try {
      return await operation();
    } finally {
      if (this.admissionOperationTails.get(sessionId) === current) {
        this.admissionOperationTails.delete(sessionId);
      }
      release();
    }
  }
}

async function* completedFrames(
  middle: readonly SessionTurnStreamFrame[],
): AsyncIterable<SessionTurnStreamFrame> {
  yield { kind: 'heartbeat' };
  yield* middle;
  yield { kind: 'done' };
}

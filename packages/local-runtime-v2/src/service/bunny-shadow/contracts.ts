/** Developer Tools 影子 Bunny: see artifacts/bunny-shadow/CONTRACT.md §9. */

export type BunnyShadowErrorStatus = 400 | 404 | 409 | 501;

export class BunnyShadowError extends Error {
  constructor(
    message: string,
    readonly status: BunnyShadowErrorStatus,
  ) {
    super(message);
    this.name = 'BunnyShadowError';
  }
}

export interface ShadowSessionSummary {
  readonly session_id: string;
  readonly title?: string;
  readonly archived: boolean;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface ShadowForkPoint {
  /** Last message of a finished round; the shadow replays everything up to and including it. */
  readonly msgId: string;
  readonly atMs?: number;
  /** The user message that opened this round. */
  readonly userText: string;
  readonly assistantPreview: string;
  /** The user message that followed, the natural next message to send to each version. */
  readonly nextUserText?: string;
  /** Turn of this round (message turnId); matches StepManifest.turnId. */
  readonly turnId?: string;
  /** Turn opened by the next user message, the turn a fork here re-answers. */
  readonly nextTurnId?: string;
  /** The Bunny step snapshot a light fork here takes memory and context from; absent: none kept. */
  readonly snapshot?: ShadowForkSnapshot;
}

/** Which kept Bunny step a fork point maps to (src/service/bunny-step-snapshot). */
export interface ShadowForkSnapshot {
  readonly stepId: string;
  /** `start` of the next turn (exact), else `end` of the fork point's own turn. */
  readonly phase: 'start' | 'end';
  readonly atMs: number;
  readonly turnId?: string;
}

/** One line of the conversation before the fork (experiment.json `beforeFork`). */
export interface ShadowConversationLine {
  readonly msgId: string;
  readonly role: 'user' | 'bunny';
  readonly atMs: number;
  readonly text: string;
}

export interface CreateShadowExperimentRequest {
  /** Shown in the experiment list; the panel falls back to the message. */
  readonly title?: string;
  readonly sessionId: string;
  readonly forkAfterMsgId: string;
  /** A 工单用例 under <shadow root>/cases/: its fork point, data/ and checks are used. */
  readonly caseId?: string;
  readonly versions: readonly Record<string, unknown>[];
  readonly message?: string;
  readonly repeats?: number;
  readonly concurrency?: number;
  readonly responder?: string;
  readonly wallClockMs?: number;
  /** How long the run waits for the user after Bunny goes quiet; the service defaults to 30 min. */
  readonly awaitUserMs?: number;
}

/** Runs shadow.mjs. Absent when the script cannot be found. */
export interface ShadowCli {
  /** Runs a command to its end and returns its last stdout JSON line; rejects with its stderr. */
  runJson(args: readonly string[], env?: Readonly<Record<string, string>>): Promise<unknown>;
  /** Starts a long command that outlives the request; output goes to logFile. */
  spawnDetached(
    args: readonly string[],
    logFile: string,
    options?: { readonly env?: Readonly<Record<string, string>>; readonly onExit?: () => void },
  ): void;
}

/** The members of the session repository read here. */
export interface ShadowSessionReader {
  list(options: {
    readonly agentName: string;
    readonly sessionType: 'root';
    readonly includeHidden: boolean;
  }): Promise<
    readonly {
      readonly sessionId: string;
      readonly title?: string | null;
      readonly archived: boolean;
      readonly createdAtMs: number;
      readonly updatedAtMs: number;
      readonly sessionKind?: string;
    }[]
  >;
}

/** Display messages, chronological per page; `before` pages towards older messages. */
export interface ShadowMessageReader {
  list(
    sessionId: string,
    options: { readonly limit: number; readonly before?: string },
  ): Promise<{
    readonly messages: readonly Record<string, unknown>[];
    readonly hasMore?: boolean;
    readonly nextCursor?: string;
  }>;
}

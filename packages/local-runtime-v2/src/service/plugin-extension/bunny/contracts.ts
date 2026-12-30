import type {
  BunnyIslandSiteProps,
  BunnyMatterDetailSiteProps,
  BunnyNavigateTarget,
} from '@mavis/shared/plugin-extension';

export type {
  BunnyIslandSiteProps,
  BunnyMatterDetailSiteProps,
  BunnyNavigateTarget,
} from '@mavis/shared/plugin-extension';

/**
 * Bunny role of the session an Invocation runs in; absent for ordinary non-Bunny conversations.
 * `coordinator` is Bunny's active root conversation; `assignment` is a delegated task conversation
 * Bunny dispatched (even though its ordinary `parentSessionId` is `null`).
 */
export type ExtensionBunnySessionScope =
  | { readonly role: 'coordinator' }
  | {
      readonly role: 'assignment';
      readonly coordinatorSessionId: string;
      readonly spaceId?: string;
    };

export type BunnyArtifactRole = 'deliverable' | 'evidence' | 'context';
export type BunnyLedgerKind = 'correction' | 'constraint' | 'open_question' | 'context_gap';
export type BunnyLedgerStatus = 'active' | 'superseded' | 'done';
export type BunnyAssignmentState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'waiting_approval'
  | 'waiting_answer'
  | 'review_failed';
export type BunnyAssignmentCompletionState = 'completed' | 'cancelled' | 'taken_over';
export interface BunnyAssignmentCompletion {
  readonly state: BunnyAssignmentCompletionState;
  readonly summary?: string;
  readonly successorSessionId?: string;
}

export interface BunnyAssignmentSummary {
  readonly taskSessionId: string;
  readonly title: string;
  readonly agentName: string;
  readonly state: BunnyAssignmentState;
  readonly spaceId?: string;
  readonly goal?: string;
  readonly doneWhen?: string;
  readonly reviewing?: boolean;
  readonly reviewSummary?: string;
  readonly pendingPermissionCount: number;
  readonly pendingQuestionCount: number;
  readonly interrupted: boolean;
  readonly todos?: readonly { readonly content: string; readonly status: string }[];
  readonly completion?: BunnyAssignmentCompletion;
}

export interface BunnyMatterSummary {
  readonly spaceId: string;
  readonly name: string;
  readonly goal?: string;
  readonly progress?: string;
  readonly directory: string;
  readonly projects?: readonly string[];
  readonly updatedAt: number;
}

export interface BunnyLedgerEntry {
  readonly entryId: string;
  readonly kind: BunnyLedgerKind;
  readonly scope: string;
  readonly status: BunnyLedgerStatus;
  readonly text: string;
  readonly closeReason?: string;
  readonly closeNote?: string;
  readonly updatedAt: number;
}

export interface BunnyArtifactSummary {
  readonly spaceId?: string;
  readonly artifactId: string;
  readonly name: string;
  readonly path: string;
  readonly kind: string;
  readonly role: BunnyArtifactRole;
  readonly updatedAt: number;
}

export interface BunnyScheduleSummary {
  readonly cronId: string;
  readonly kind: 'routine' | 'reminder';
  readonly title: string;
  readonly spaceId?: string;
}

export interface BunnySearchHit {
  readonly messageId: string;
  readonly snippet: string;
  readonly spaceId?: string;
}

export interface ExtensionBunny {
  matters(): Promise<readonly BunnyMatterSummary[]>;
  assignments(filter?: {
    readonly spaceId?: string;
    readonly state?: BunnyAssignmentState;
  }): Promise<readonly BunnyAssignmentSummary[]>;
  ledger(filter?: {
    readonly kind?: BunnyLedgerKind;
    readonly status?: BunnyLedgerStatus;
  }): Promise<readonly BunnyLedgerEntry[]>;
  schedules(): Promise<readonly BunnyScheduleSummary[]>;
  artifacts(args: {
    readonly spaceId: string;
    readonly role?: BunnyArtifactRole;
  }): Promise<readonly BunnyArtifactSummary[]>;
  search(args: {
    readonly query: string;
    readonly spaceId?: string;
    readonly since?: string;
    readonly until?: string;
    readonly limit?: number;
  }): Promise<readonly BunnySearchHit[]>;
  navigate(target: BunnyNavigateTarget): Promise<{ readonly navigated: boolean }>;
}

export interface BunnyTurnStartEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly wakeReasons: readonly string[];
  readonly triggers: readonly string[];
  readonly startedAt: number;
}

export interface BunnyTurnCompleteEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly wakeReasons: readonly string[];
  readonly triggers: readonly string[];
  readonly silent: boolean;
  readonly consumedUserInput: boolean;
  readonly firstVisibleTextMs?: number;
  readonly model?: string;
}

export interface BunnyReplyEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly toolCallId: string;
  readonly messages: readonly string[];
  readonly origin: 'desktop' | 'im';
}

export interface BunnyAssignmentMatcher {
  readonly state?: BunnyAssignmentState;
}

export interface BunnyAssignmentUpdatedEvent extends BunnyAssignmentSummary {
  readonly sessionId: string;
}

export interface BunnyAssignmentVerdictEvent {
  readonly sessionId: string;
  readonly taskSessionId: string;
  readonly spaceId?: string;
  readonly outcome: 'approved' | 'rework';
  readonly reviewSummary: string;
  readonly reportKey: string;
  readonly recordedAt: number;
}

export interface BunnyLedgerUpdatedEvent extends BunnyLedgerEntry {
  readonly sessionId: string;
  readonly action: string;
}

export interface BunnyArtifactUpdatedEvent extends BunnyArtifactSummary {
  readonly sessionId: string;
}

export interface BunnyScheduleFiredEvent extends BunnyScheduleSummary {
  readonly sessionId: string;
  readonly firedAt: number;
}

export interface BunnyReactionUpdatedEvent {
  readonly sessionId: string;
  readonly messageId: string;
  readonly partId: string;
  readonly emoji: string | null;
  readonly updatedAt: number;
}

export interface BunnyMatterMatcher {
  readonly spaceId?: string;
}

export interface BunnyMatterUpdatedEvent extends BunnyMatterSummary {
  readonly sessionId: string;
  /** Present and `true` when the matter was soft-deleted (including retired merge or split sources). */
  readonly deleted?: boolean;
}

export interface BunnyExtensionSites {
  'bunny-matter-detail': {
    props: BunnyMatterDetailSiteProps;
    result: 'host';
    readonly matcher?: BunnyMatterMatcher;
    readonly islands: true;
  };
  'bunny-island': {
    props: BunnyIslandSiteProps;
    result: 'host';
  };
}

export interface BunnyObserveEvents {
  'bunny.turn.start': { event: BunnyTurnStartEvent; matcher: never };
  'bunny.turn.complete': { event: BunnyTurnCompleteEvent; matcher: never };
  'bunny.reply': { event: BunnyReplyEvent; matcher: never };
  'bunny.assignment.updated': {
    event: BunnyAssignmentUpdatedEvent;
    matcher: BunnyAssignmentMatcher;
  };
  'bunny.matter.updated': { event: BunnyMatterUpdatedEvent; matcher: BunnyMatterMatcher };
  'bunny.assignment.verdict': { event: BunnyAssignmentVerdictEvent; matcher: never };
  'bunny.ledger.updated': {
    event: BunnyLedgerUpdatedEvent;
    matcher: Partial<Pick<BunnyLedgerEntry, 'kind'>>;
  };
  'bunny.artifact.updated': {
    event: BunnyArtifactUpdatedEvent;
    matcher: Partial<Pick<BunnyArtifactSummary, 'spaceId' | 'role'>>;
  };
  'bunny.schedule.fired': {
    event: BunnyScheduleFiredEvent;
    matcher: Partial<Pick<BunnyScheduleSummary, 'kind'>>;
  };
  'bunny.reaction.updated': { event: BunnyReactionUpdatedEvent; matcher: never };
}

export type BunnyObserveEventName = keyof BunnyObserveEvents;

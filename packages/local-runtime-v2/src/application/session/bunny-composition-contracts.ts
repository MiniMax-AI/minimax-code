/**
 * What Bunny's owner composition takes: the runtime's options and the owners composed before it,
 * and the assignment tools it binds for Bunny's mavis commands.
 */
import type { PeerRuntimeHost } from '../../service/peer-runtime/index.js';
import type { LocalMavisSessionAdapter } from '@mavis/agent-tools/desktop';
import type { RuntimeConversation } from '@mavis/conversation-contract';
import type { GlobalEvent } from '@mavis/shared/global-events';
import type { LocalAgentService } from '../../service/agent/index.js';
import type {
  AssignmentDispatchTrigger,
  MessageSourceRecord,
  QueuedPeerDelivery,
  UserInputInbox,
} from '../../service/session-system/index.js';
import type { TurnSystemOwner } from '../../service/turn-system/index.js';
import type {
  CronDeliveryHandoff,
  CronService,
  SelfReminderFailureEvent,
} from '../../service/cron/index.js';
import type {
  BunnyOptions,
  BunnyTelemetry,
  BunnyTraceStore,
  SpaceBriefRefresherModel,
  createBunnyResetData,
  initializeBunny,
} from '../../service/bunny/index.js';
import type {
  AssignmentOptions,
  AssignmentStatusOptions,
  initializeAssignments,
} from '../../service/assignment/index.js';
import type { ChannelFinalReplies } from '../../service/channel-system/index.js';
import type { WorkingStateService } from '../../service/working-state/index.js';
import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import type { RuntimeApplications } from '../initialize.js';
import type { LocalRuntimeApplication } from './process-local-application-contract.js';
import type { ClosedTaskBackgroundRoute } from './background-task-delivery.js';
import type { createBunnyBackgroundReplyChannel } from './bunny-background-reply-channel.js';
import type { BunnyPluginExtensionOwner } from './plugin-extension-bunny.js';
import type { createBunnyTaskAskChannel } from './bunny-task-ask-channel.js';
import type { createBunnyPermissionAskOrigin } from './bunny-permission-ask-origin.js';
import type { CoordinatorSessionJudge } from './coordinator-turn-scope.js';
import type { composeBunnyStateDelivery, LateBunnyState } from './assignment-snapshot-product.js';
import type { BunnyRemoteModelDefaults } from './bunny-model-defaults.js';
import type { BunnyTaskModelOwners } from './bunny-task-model-selection.js';
import type { TaskModelCatalogEntry } from './bunny-task-model-tools.js';

export type AssignmentTools = Pick<
  LocalMavisSessionAdapter,
  | 'createAssignment'
  | 'prepareAssignment'
  | 'resolveAssignmentProject'
  | 'createWorkline'
  | 'updateWorkline'
  | 'deleteWorkline'
  | 'mergeWorklines'
  | 'splitWorkline'
  | 'moveWorklineTasks'
  | 'linkWorklineSession'
  | 'unlinkWorklineSession'
  | 'readWorklineLedger'
  | 'listWorklines'
  | 'getWorkline'
  | 'readSpaceContext'
  | 'writeSpaceContext'
  | 'listTaskModels'
  | 'setTaskModel'
  | 'cancelAssignment'
  | 'claimAssignmentVerdict'
  | 'summarizeAssignments'
  | 'stopAssignment'
  | 'resolveSessionProject'
> & {
  /** Whether a Session is one of Bunny's own task Sessions, from the in-process task index. */
  readonly isBunnyTask: (sessionId: string) => boolean;
  /** {@link isBunnyTask}, confirmed in the store on a miss; the session adapter's Bunny target check. */
  readonly confirmBunnyTask: (sessionId: string) => boolean;
  /** True when `sessionId` is a dispatched task whose owning space was soft-deleted. */
  readonly isDeletedBunnyTask: (sessionId: string) => boolean;
  /**
   * Throws the refusal a follow-up assignment_send to this task meets (queued, cancelled, taken
   * over), without preparing anything: a shadow host checks a send it only records.
   */
  readonly refuseTaskSend: (sessionId: string) => Promise<void>;
  readonly isRemoteTask?: (sessionId: string) => Promise<boolean>;
  readonly sendRemoteAssignment?: (
    req: Parameters<LocalMavisSessionAdapter['sendSession']>[0],
    signal?: AbortSignal,
  ) => ReturnType<LocalMavisSessionAdapter['sendSession']>;
  readonly screenTaskMessages: ReturnType<typeof initializeAssignments>['screenTaskMessages'];
};
export interface BunnyCompositionOptions {
  readonly withMemoryLock: BunnyOptions['withMemoryLock'];
  /** Silent background item-brief refresher model and prompt reader. */
  readonly briefRefresh?: {
    readonly model: SpaceBriefRefresherModel;
    readonly readPrompt: () => Promise<string>;
    readonly debounceMs?: number;
  };
  /** Schedules immediate async background tidying when a space's context.md reaches 24,000 chars. */
  readonly onHighWaterSpaceContext?: (spaceId: string) => void;
  /** Hooks invoked when Bunny initialization clears or restores proactive suggestion and brief state. */
  readonly proactiveResetHooks?: {
    readonly onClear?: () => void;
    readonly onRestore?: () => void;
  };
  /** Bunny's working-state ledger. */
  readonly conversationSearch?: import('../../service/bunny/index.js').BunnyConversationSearch;
  readonly workingState?: WorkingStateService;
  /** Bunny's delta-block delivery (spec 8, 9); absent, Turns get no delta block. */
  readonly bunnyState?: {
    readonly prefixes: LateBunnyState['prefixes'];
    readonly conversationSearch?: Parameters<
      typeof composeBunnyStateDelivery
    >[0]['conversationSearch'];
    /** The remote switches the emergency rebuild runs under (emergency rebuild spec 13). */
    readonly getBunnyContextConfig?: Parameters<
      typeof composeBunnyStateDelivery
    >[0]['getBunnyContextConfig'];
    /** Memory could not be read for the Session's last system prompt (spec 7.1). */
    readonly memoryUnreadable?: (sessionId: string) => boolean;
    /** Where the emergency rebuild's handlings are traced (spec 12.1). */
    readonly emergencyTrace?: Parameters<typeof composeBunnyStateDelivery>[0]['emergencyTrace'];
    /** Resolves `<mcode-state mode="full">` ledger token budget from the main session's model. */
    readonly resolveFullLedgerBudgetTokens?: Parameters<
      typeof composeBunnyStateDelivery
    >[0]['resolveFullLedgerBudgetTokens'];
  };
  /** Bunny's telemetry (decision 5); absent, nothing is traced or reported. */
  readonly telemetry?: BunnyTelemetry;
  /** The per-Turn trace the issue feedback carries (`bunny/trace.json`). */
  readonly trace?: Pick<BunnyTraceStore, 'list'>;
  /**
   * False for a Session that is not a coordinator Agent's own: its rewind has
   * no baseline to clear, and Bunny's memory triggers never hear of it.
   */
  readonly mayCoordinate?: CoordinatorSessionJudge;
  /** The current segment's handoff header for issue feedback (13.9). */
  readonly handoffHeader?: (mainSessionId: string) => Promise<string | undefined>;
  /** Bunny Turns that took the user's own input; space create needs one (R3.5). */
  readonly userInputTurns?: {
    trigger?(turnId: string | undefined): AssignmentDispatchTrigger;
  };
  readonly db: Parameters<typeof createBunnyResetData>[0]['db'];
  /** Bunny's own database: spaces, space links, memory cursors and settings. */
  readonly bunnyStore: Parameters<typeof createBunnyResetData>[0]['bunnyStore'] & {
    readonly unavailable?: string;
    open?: () => void;
    whenOpened?: (listener: () => void) => void;
  };
  readonly runtimeOwnerKind?: string;
  readonly peerRuntimeHost?: PeerRuntimeHost;
  readonly listAvailableSkills?: (projectDir: string) => Promise<readonly string[]>;
  readonly bunnyDb: Parameters<typeof initializeBunny>[0]['bunnyDb'];
  readonly dataDir: string;
  readonly agentService: LocalAgentService;
  readonly eventBus: AssignmentOptions['events'] & { write(event: GlobalEvent): void };
  readonly logger?: PluginServiceLogger;
  /** Whether the signed-in account is on hold (in memory); Bunny then never derives `auto`. */
  readonly accountOnHold?: () => boolean;
  /**
   * The live Apollo `agent_config.bunny` model defaults injected by the owning product. Read only
   * where the user has never chosen a model; absent (TUI, CLI) leaves the built-in defaults in
   * place, exactly as a build without this feature behaves.
   */
  readonly getBunnyModelDefaults?: () => BunnyRemoteModelDefaults | undefined;
  /** False for a quarantined clone; startup orphan sweeps then keep every Bunny row. */
  readonly recoverPersistedState?: boolean;
  /** The main database booted in safe-mode or with quarantined migrations. */
  readonly mainDatabaseSafeMode?: boolean;
  /** Background tasks a Bunny task runs; while one runs, the quiet task is not stalled. */
  readonly backgroundTasks?: AssignmentStatusOptions['backgroundTasks'];
  /** Process-local delivery suppression check shared with the background delivery scheduler. */
  readonly isBackgroundTaskDeliverySuppressed?: AssignmentStatusOptions['isBackgroundTaskDeliverySuppressed'];
  /** Computer Use grants for tasks (see `AssignmentComputerUseGrantPorts`); absent without it. */
  readonly computerUseGrants?: AssignmentOptions['computerUseGrants'];
  /** The ledger's pre-write review, shared by task records and reports; absent, nothing is reviewed. */
  readonly writeReview?: AssignmentOptions['writeReview'];
  /** Optional 5h quota-reset auto-resume coordination for local open Bunny tasks. */
  readonly quotaAutoResume?: AssignmentOptions['quotaAutoResume'];
  /**
   * The channel system's Bunny Bot creator check for an IM grant's address (Feishu / WeChat
   * registration proof). Absent where no channel system runs: IM grants are then refused.
   */
  /** Where main conversations' IM final replies are taken over and sent from the outbox (6.6). */
  readonly finalReplies?: ChannelFinalReplies;
  readonly verifyCoordinatorChannelCreator?: NonNullable<
    AssignmentOptions['computerUseGrants']
  >['verifyChannelSender'];
  /** Routes a closed task's late background results away from a new round in the task (6.1). */
  readonly bindClosedTaskBackgroundRoute?: (
    route: Pick<
      ReturnType<typeof initializeAssignments>['closedTaskBackground'],
      'deliver' | 'ownsUnreportedDelivery' | 'recordedWakePage'
    > & {
      readonly continuedFromTurnId?: (sessionId: string, turnId: string) => string | undefined;
      /** The IM chat a batch of Bunny's own background tasks was started from. */
      readonly replyChannel?: ReturnType<typeof createBunnyBackgroundReplyChannel>;
      /** Runs the main conversation's own batches through its inbox (event-driven 2.1). */
      readonly handDelivery?: ClosedTaskBackgroundRoute['handDelivery'];
      /** The source a Turn was recorded with, so a notice never joins another chat's Turn. */
      readonly turnSource?: (
        sessionId: string,
        turnId: string,
      ) => Promise<MessageSourceRecord | undefined>;
    },
  ) => void;
  readonly compatibility: {
    readonly peripherals: {
      readonly permissions: AssignmentStatusOptions['permissions'];
      readonly questionnaires: Pick<
        NonNullable<LocalRuntimeApplication['questionnaires']>,
        'getPending' | 'listUnanswered' | 'get' | 'getRecord' | 'syncForTurn'
      >;
    };
    /**
     * The Runtime's own working directory. A task Bunny dispatches without naming a
     * project runs there, so a coordinator started in a repository dispatches into that
     * repository; the data directory is excluded, so a host that has no working directory
     * of its own keeps such a task in its space's `artifacts/` directory.
     */
    readonly sessionV2?: { readonly workspace: { defaultDirectory(): string } };
    bindAssignmentTools?(tools: AssignmentTools): void;
    bindBunnySshTools?(ports: {
      readonly taskFileAdapter: import('@mavis/agent-tools/desktop').LocalTaskFileAdapter;
      readonly isSshAssignmentEnabled: (sessionId: string | undefined) => Promise<boolean>;
    }): void;
    /** Where a task's ask_user goes besides the desktop: the chat Bunny dispatched it from. */
    bindQuestionnaireTaskChannel?(resolve: ReturnType<typeof createBunnyTaskAskChannel>): void;
    /** Who takes peer messages queued for Bunny's main conversation: its inbox. */
    bindQueuedPeerDelivery?(delivery: QueuedPeerDelivery): void;
    /** Where the user's own input to the main conversation is handed to the inbox's Worker (5). */
    bindUserInputInbox?(inbox: UserInputInbox): void;
    /**
     * Where a permission ask with no inbound origin may be answered: the chat a task
     * was dispatched from, or the chat a system-woken Bunny Turn answers in.
     */
    bindPermissionAskOrigin?(resolve: ReturnType<typeof createBunnyPermissionAskOrigin>): void;
    bindRequestAttribution?(
      resolve: (
        sessionId: string,
      ) => { readonly taskSessionId?: string; readonly bunnyMainSessionId?: string } | undefined,
    ): void;
  };
}
export interface BunnyCompositionOwners extends BunnyTaskModelOwners {
  readonly externalHarness?: import('../../service/external-harness/index.js').ExternalHarnessService;
  readonly isBunnyEnabled?: () => boolean;
  readonly applications: RuntimeApplications;
  readonly runtimeConversation: RuntimeConversation;
  /** SSH executor tasks can run regardless of this host's Bunny main-conversation setting. */
  readonly rawRuntimeConversation?: RuntimeConversation;
  readonly turnSystem: Pick<TurnSystemOwner, 'inspection' | 'turns'> &
    Partial<Pick<TurnSystemOwner, 'receipts'>>;
  readonly cron?: {
    readonly service: CronService;
    /** Takes the runs into the main conversation into its inbox (event-driven 2.1). */
    bindDeliveryHandoff?(handoff: CronDeliveryHandoff): void;
    /** Registers an observer for failed or expired self_reminder runs. */
    onSelfReminderFailed?(listener: (event: SelfReminderFailureEvent) => void): () => void;
    /** Registers an observer for cancelled or deleted self_reminders. */
    onSelfReminderCancelled?(
      listener: (event: { readonly sessionId: string; readonly reminderIds: readonly string[] }) => void,
    ): () => void;
  };
  /** The models the Bunny settings page offers; Bunny checks a name the user gave against them. */
  readonly listModels?: () => Promise<readonly TaskModelCatalogEntry[]>;
  /** Optional Desktop-only plugin-extension attachment for Bunny queries and observe hooks. */
  readonly pluginExtension?: BunnyPluginExtensionOwner;
}

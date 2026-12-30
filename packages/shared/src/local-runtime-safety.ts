export interface SafetyCheckResult {
  readonly pass: boolean;
  readonly action?: 'allow' | 'reject' | 'replace' | 'guide';
  /** Model-only instruction; never project into user-visible events. */
  readonly guide_prompt?: string;
  /** Keep retries on V2 after a streaming-window V2 transport failure. */
  readonly retryWithV2?: boolean;
  readonly reason?: string;
  readonly suggestion?: string;
  readonly errorKind?: 'rejected' | 'api_error' | 'local_error' | 'auth_error';
}

export const SAFETY_SCENE = {
  MessageOutput: 1,
  StreamChunk: 2,
  ThinkingContent: 3,
  ConfigField: 205,
  // Semantic intents; transport maps these to independent V2 wire codes.
  AgentConfigName: 'agent-config-name',
  AgentConfigAvatar: 'agent-config-avatar',
  CronTitle: 'cron-title',
  ProjectName: 'project-name',
  /**
   * Text Bunny writes into its own durable state. It is reviewed before the write, never after:
   * once stored it is replayed into every later turn's prompt, so a verdict that only arrives at
   * injection time leaves nobody able to rewrite it. Each write source has its own scene, and the
   * transport maps each to a V2 code per field: 223/224 for an item's name and goal, 227 onwards
   * for the rest.
   */
  /** The working-state ledger: Bunny's working_state writes and compactor writes. */
  BunnyLedgerText: 'bunny-ledger-text',
  /** A space's context.md, written by Bunny or by space tidying. */
  BunnySpaceContext: 'bunny-space-context',
  /** An item's name and goal when Bunny creates or edits the item; same codes as the dialog. */
  BunnyItemName: 'bunny-item-name',
  BunnyItemGoal: 'bunny-item-goal',
  /** A dispatched task's title, content, done_when and user_words. */
  BunnyTaskDispatch: 'bunny-task-dispatch',
  /** The closing summary Bunny writes for a task. */
  BunnyTaskSummary: 'bunny-task-summary',
  /** The reason Bunny gives when cancelling a task. */
  BunnyTaskCancelReason: 'bunny-task-cancel-reason',
  /** The report summary stored from a task's report. */
  BunnyTaskReport: 'bunny-task-report',
  /** A review verdict's summary, raw text and evidence. */
  BunnyReviewConclusion: 'bunny-review-conclusion',
  UserInput: 300,
} as const;

export type SafetyScene = (typeof SAFETY_SCENE)[keyof typeof SAFETY_SCENE];

/**
 * `scene` label values of `account_hold_content_review_total`. A closed set: the
 * metric registry enumerates them, so an unlisted value fails to compile.
 */
export const ACCOUNT_HOLD_REVIEW_SCENES = [
  'user_input',
  'config_text',
  'agent_name',
  'agent_avatar',
  'cron_title',
  'project_name',
  'settings_text',
  'image',
  'other',
] as const;

export type AccountHoldReviewScene = (typeof ACCOUNT_HOLD_REVIEW_SCENES)[number];

/** `result` label values of `account_hold_content_review_total`. */
export const ACCOUNT_HOLD_REVIEW_RESULTS = ['pass', 'block', 'unavailable', 'skipped'] as const;

export type AccountHoldReviewResult = (typeof ACCOUNT_HOLD_REVIEW_RESULTS)[number];

/** Whether a caller-supplied value names a scene the metric accepts. */
export function isAccountHoldReviewScene(value: unknown): value is AccountHoldReviewScene {
  return (
    typeof value === 'string' && (ACCOUNT_HOLD_REVIEW_SCENES as readonly string[]).includes(value)
  );
}

/** Review capability shared by v2 business owners. */
export type ContentSafetyReviewPort = (
  content: string,
  scene: SafetyScene,
) => Promise<SafetyCheckResult>;

export function reviewBlocks(result: SafetyCheckResult): boolean {
  return !result.pass && result.errorKind !== 'api_error';
}

/**
 * Dialog review (user input, assistant output, thinking) fails closed: a review that
 * gave no verdict blocks like a rejection, `api_error` included. Other callers keep
 * `reviewBlocks`.
 */
export function dialogReviewBlocks(result: SafetyCheckResult): boolean {
  return !result.pass;
}

/** The review service gave no verdict: transport, auth or gateway failure. */
export function dialogReviewUnavailable(result: SafetyCheckResult): boolean {
  return (
    !result.pass &&
    (result.errorKind === 'local_error' ||
      result.errorKind === 'auth_error' ||
      result.errorKind === 'api_error')
  );
}

export type SafetyAttachment =
  | { objectKey: string; fileUrl?: never; fileName?: string }
  | { fileUrl: string; objectKey?: never; fileName?: string };
export interface SafetyTextRequest {
  content: string;
  scene: SafetyScene;
  attachments?: SafetyAttachment[];
}
export interface SafetyV2Request {
  scene: import('./safety-check-v2.js').SafetyCheckV2Scene;
  content_text?: string;
  sessionId?: string;
  image_url?: string;
  files?: Array<{ file_url: string; file_name?: string }>;
}
export type SafetyV2Result =
  | { action: 'allow' }
  | { action: 'reject' }
  | { action: 'guide'; guidePrompt?: string }
  | { action: 'replace'; replacementText: string };
/** Legacy delivery borrows this capability; only V2 owns HTTP clients. */
export interface RuntimeContentSafetyCapability {
  review: ContentSafetyReviewPort;
  /**
   * `sceneHint` labels the review for `account_hold_content_review_total` where
   * the wire scene cannot: the legacy `/content` route sends every caller as
   * `UserInput`. It never changes what is sent or how a verdict is applied.
   */
  reviewText(
    input: SafetyTextRequest,
    sceneHint?: AccountHoldReviewScene,
  ): Promise<SafetyCheckResult>;
  reviewV2(input: SafetyV2Request): Promise<SafetyV2Result>;
}
export function createDeferredContentSafetyCapability(): {
  capability: RuntimeContentSafetyCapability;
  bind(owner: RuntimeContentSafetyCapability): () => void;
} {
  let current: RuntimeContentSafetyCapability | undefined;
  const requireOwner = () => {
    if (!current) throw new Error('Content safety owner is not initialized');
    return current;
  };
  return {
    capability: {
      review: async (...args) => {
        if (!current) return { pass: false, errorKind: 'local_error' };
        return current.review(...args);
      },
      reviewText: async (input, sceneHint) =>
        current
          ? // Forward the hint only when there is one: a caller that passes none must
            // see the owner's arity unchanged.
            sceneHint === undefined
            ? current.reviewText(input)
            : current.reviewText(input, sceneHint)
          : { pass: false, errorKind: 'local_error' },
      reviewV2: async (input) => requireOwner().reviewV2(input),
    },
    bind: (owner) => {
      if (current) throw new Error('Content safety owner already bound');
      current = owner;
      return () => {
        if (current === owner) current = undefined;
      };
    },
  };
}

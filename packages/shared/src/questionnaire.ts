export interface AttachmentMeta {
  attachmentType?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface LocalAttachmentRef {
  assetId?: string;
  filePath?: string;
  dataUrl?: string;
  desktopPath?: string;
  driveNodeId?: string;
  drivePath?: string;
}

export interface CloudAttachmentRef {
  uploadId?: string;
  driveNodeId?: string;
  url?: string;
  dataUrl?: string;
  objectKey?: string;
}

export interface RemoteAttachmentRef {
  url?: string;
  dataUrl?: string;
}

export interface AttachmentInput {
  meta?: AttachmentMeta;
  local?: LocalAttachmentRef;
  cloud?: CloudAttachmentRef;
}

/**
 * V2 multi-step questionnaire schema.
 *
 * Shared between daemon (runtime normalize/validate/serialize) and UI
 * (composer rendering). The schema is intentionally forward-compatible with
 * a future `PendingDecision.kind = "questionnaire"` substrate — `schemaVersion`
 * is pinned to `2` so consumers can branch cleanly when V3 lands.
 *
 * Reference: docs/tasks/multi-step-ask-answer-implementation-plan.html
 * (decision: composer replacement; one question per step; required by default;
 * Others always present; image optional with safe URL schemes only).
 */

/**
 * Single answer option presented to the user.
 *
 * `id` is stable so reply payloads can reference the same option after
 * navigation. `description` is optional extra hint text rendered next to the
 * option label (e.g. "the safer choice"). `image` is optional preview art
 * rendered above the label (e.g. screenshots of design candidates). All
 * string fields are sanitized — the UI MUST render them as plain text,
 * never as HTML.
 */
export interface AskQuestionOption {
  id: string;
  label: string;
  description?: string;
  image?: AskQuestionImage;
  /**
   * Canonical marker. Legacy Goal questionnaires always carry one (runtime
   * fills the first option when the model omitted it); v2 questionnaires
   * (`responseMode` set) keep only what the model marked. The runtime answers
   * on the user's behalf only for Goal + `skip`, where the waiting ask_user
   * call takes the recommended options at its deadline; that tool result is
   * marked as automatically selected and never reads as the user's approval.
   */
  recommended?: true;
}

/**
 * Image attached to a question step.
 *
 * `src` must be either an `https://` URL or an app-served attachment URL
 * (paths starting with `/mavis/api/`). Raw `file://` paths are rejected by
 * the daemon normalizer to avoid local-fs exposure through the UI.
 */
export interface AskQuestionImage {
  src: string;
  alt?: string;
  caption?: string;
  width?: number;
  height?: number;
}

/**
 * One step in the multi-step questionnaire. Each step holds exactly one
 * question with its own selection mode and options.
 *
 * Runtime invariants (enforced by the daemon normalizer):
 *   - `allowOther` is always `true`
 *   - `otherPlaceholder` is always the literal string `'Others...'`
 *   - `required` defaults to `true`
 *   - `selectionMode` defaults to `'single'`
 */
export interface AskQuestionStep {
  id: string;
  header?: string;
  question: string;
  description?: string;
  image?: AskQuestionImage;
  selectionMode: 'single' | 'multiple';
  options: AskQuestionOption[];
  allowOther: true;
  otherPlaceholder: 'Others...';
  required: true;
}

/** Browser handoff confirms one released page with a single done-or-cancel choice. */
export function hasBrowserHandoffConfirmation(steps: readonly AskQuestionStep[] = []): boolean {
  const [step] = steps;
  return (
    steps.length === 1 &&
    step?.selectionMode === 'single' &&
    step.options.length === 2 &&
    step.options.some(({ id }) => id === 'done') &&
    step.options.some(({ id }) => id === 'cancel')
  );
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * Lifecycle status of a questionnaire request. Lives on the request payload
 * so UI consumers can render expired / superseded panels without an extra
 * round-trip.
 */
export type AskQuestionnaireStatus =
  | 'pending'
  | 'answered'
  | 'expired'
  | 'superseded'
  | 'dismissed';

/**
 * How the runtime handled the ask_user call that created a v2 questionnaire.
 * `sync` waited inside the tool call; `async` returned immediately. Fixed at
 * creation. Absent means a legacy questionnaire (created before AskUser v2, by
 * an IM/CLI/TUI Turn, a Plan card or a feature-enable card) that keeps the
 * original turn-ending lifecycle.
 */
export type AskQuestionnaireResponseMode = 'sync' | 'async';

/**
 * State snapshot for v2 questionnaires, carried by reply responses and the
 * `questionnaire.state` event. Every field only moves forward (status leaves
 * `pending` once, `injectedAt` is set once), so consumers merge snapshots by
 * keeping the later state; no revision number is needed.
 */
export interface AskQuestionnaireState {
  /** Transient sync tool wait state; pending database rows may no longer wait. */
  syncWaiting?: boolean;
  requestId: string;
  status: AskQuestionnaireStatus;
  responseMode?: AskQuestionnaireResponseMode;
  /** Unix ms when the user answered. */
  answeredAt?: number;
  /** Unix ms when the answer reached the model; absent until then. */
  injectedAt?: number;
  /**
   * Unix ms when the user skipped or closed it (v2). The status stays
   * `pending`: the question can still be answered, but it no longer waits
   * for the user.
   */
  dismissedAt?: number;
}

/**
 * Tool-call metadata linking the questionnaire back to the LLM message and
 * tool call that produced it. Optional because some entrypoints (manual
 * injection, channel-bridge) may not have a tool call.
 */
export interface AskQuestionnaireToolCall {
  message_id: string;
  call_id: string;
}

/**
 * Requester metadata used by the UI to scope the composer to the active
 * session and by the daemon to authorize reply submissions.
 */
export interface AskQuestionnaireRequester {
  sessionId: string;
  runId?: string;
  toolCallId?: string;
  agentName?: string;
  taskSessionId?: string;
  bunnyMainSessionId?: string;
}

/**
 * Presentation hints — locked at V2. Kept on the request payload so future
 * versions can opt-out per-flow without breaking older renderers.
 */
export interface AskQuestionnairePresentation {
  replaceComposer: boolean;
  showProgress: boolean;
  allowBackNavigation: boolean;
}

/** 外部审批复用问卷展示。对方只接收原选项编号或取消，不能接收自定义回答。 */
export const EXTERNAL_PERMISSION_PREFIX = 'external-permission:';

/** Shared expiry window for pending Questionnaire requests and Plan lifecycle fences. */
export const QUESTIONNAIRE_TTL_MS = 24 * 60 * 60 * 1000;

/** Machine-owned context identifying a questionnaire created while a Goal is active. */
export type AskQuestionnairePurpose = 'goal';

export interface QuestionnairePlanReview {
  markdown: string;
  path: string;
}

export type AskQuestionnairePlanReview = QuestionnairePlanReview;

export type AskQuestionnaireMode =
  | 'questionnaire'
  | 'feature-enable'
  | 'plan'
  | 'plugin-preparation';

/**
 * Inline plugin recommendation card created by the Runtime `request_plugin`
 * tool. Plugin identity and app dependencies are host-validated.
 */
export interface PluginPreparationRequest {
  /** Canonical official marketplace plugin name. */
  pluginName: string;
  reason: string;
  /** App providers the task needs; omitted means every app of the plugin. */
  requiredApps?: string[];
  /** Optional target SSH runtime ID (ssh-project:<uuid>) when preparing a plugin for a remote dev machine from Bunny's main chat. */
  targetRuntimeId?: string;
  /** Human-readable SSH host label shown on the card when targetRuntimeId is set. */
  targetHostLabel?: string;
  /** Server-projected from the row status; never model-authored or stored. */
  outcome?: 'ready' | 'declined';
}

/** Card reply contract: one answer `{ stepId: STEP_ID, selectedOptionIds: [READY_OPTION_ID] }`. */
export const PLUGIN_PREPARATION_STEP_ID = 'plugin-preparation';
export const PLUGIN_PREPARATION_READY_OPTION_ID = 'ready';

export type PluginPreparationReadiness =
  | 'needs-install'
  | 'needs-enable'
  | 'needs-app-connection'
  | 'ready';

/**
 * Official plugin readiness shared by Runtime discovery/verification and the
 * preparation UI. An app needs connection unless its status is `connected`;
 * without `requiredApps`, apps missing from the detail also need connection.
 */
export function getPluginPreparationReadiness(
  detail: {
    summary: { installExists: boolean; enabled: boolean; capabilities: { appCount: number } };
    apps: readonly { provider: string; status?: string }[];
  },
  requiredApps?: readonly string[],
): PluginPreparationReadiness {
  if (!detail.summary.installExists) return 'needs-install';
  if (!detail.summary.enabled) return 'needs-enable';
  if (!requiredApps && detail.apps.length < detail.summary.capabilities.appCount) {
    return 'needs-app-connection';
  }
  const apps = requiredApps
    ? requiredApps.map((provider) => detail.apps.find((app) => app.provider === provider))
    : detail.apps;
  return apps.some((app) => app?.status !== 'connected') ? 'needs-app-connection' : 'ready';
}

export interface AskQuestionnaireModePayload {
  featureKey?: string;
  planReview?: QuestionnairePlanReview;
  pluginPreparation?: PluginPreparationRequest;
}

/** runtime 根据一份已回答的问卷重新创建待回答问卷的原因。 */
export type AskQuestionnaireReopenReason = 'content_recall';

export interface OrdinaryQuestionnaireResponseOrigin {
  readonly kind: 'questionnaire-response';
  readonly requestId: string;
  readonly mode: 'questionnaire';
  readonly purpose: 'ordinary';
  readonly continuedFromTurnId?: string;
}

/**
 * Steering producer id for an AskUser v2 answer steered into a running Turn.
 * It is machine delivery (never counts as new user input), but the answer is
 * an already-persisted user decision, so Turn teardown must keep it instead of
 * dropping it like other machine steering.
 */
export const QUESTIONNAIRE_ANSWER_STEERING_PRODUCER = 'questionnaire-reply' as const;
/** 任何问卷回答的 origin，不管问卷是做什么用的。 */
export function isQuestionnaireResponseOrigin(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (value as Readonly<Record<string, unknown>>).kind === 'questionnaire-response';
}

/** 消息正文是问卷回答，而不是用户打的字。 */
export function isQuestionnaireResponseText(content: string): boolean {
  return /<questionnaire-response\b/u.test(content);
}

export function isOrdinaryQuestionnaireResponseOrigin(
  value: unknown,
): value is OrdinaryQuestionnaireResponseOrigin {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const origin = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(origin);
  const validKeyCount =
    keys.length === 4 ||
    (keys.length === 5 &&
      typeof origin.continuedFromTurnId === 'string' &&
      origin.continuedFromTurnId.length > 0);
  return (
    origin.kind === 'questionnaire-response' &&
    typeof origin.requestId === 'string' &&
    origin.requestId.length > 0 &&
    origin.mode === 'questionnaire' &&
    origin.purpose === 'ordinary' &&
    validKeyCount
  );
}

/**
 * Full questionnaire request emitted by the daemon and consumed by the UI.
 * `schemaVersion` MUST be `2` for this shape; it is reserved so future V3
 * payloads can be distinguished at parse time.
 */
export interface AskQuestionnaireRequest {
  schemaVersion: 2;
  id: string;
  /** Machine-owned flow classification; tool input cannot set this field. */
  purpose?: AskQuestionnairePurpose;
  /** Runtime-owned identity used to prevent an old questionnaire from driving a replacement Goal. */
  goalId?: string;
  title?: string;
  tool?: AskQuestionnaireToolCall;
  requester?: AskQuestionnaireRequester;
  presentation: AskQuestionnairePresentation;
  steps: AskQuestionStep[];
  /**
   * Unix ms: the runtime answers with the recommended options at this time.
   * Legacy Goal questionnaires auto-adopt them. A v2 questionnaire sets it only
   * for Goal + `skip`, as the deadline of its waiting ask_user call; every
   * other v2 questionnaire has no backend deadline (`countdownSeconds` is the
   * client's panel timer, not a deadline).
   */
  expiresAt?: number;
  status?: AskQuestionnaireStatus;
  /** Unix ms; set by the daemon when the request is created. */
  createdAt?: number;
  /** Set only for v2 questionnaires; see {@link AskQuestionnaireResponseMode}. */
  responseMode?: AskQuestionnaireResponseMode;
  /**
   * Total seconds for the initial async panel. The client derives an absolute
   * deadline from `createdAt` and keeps it running across visibility, focus,
   * session-switch, and input changes; the runtime does not schedule a timer.
   * Manual/history opens never start another countdown.
   */
  countdownSeconds?: number;
  /** Read-only live projection. Missing means unknown, not false. */
  syncWaiting?: boolean;
  /** Read-only origin Runtime turn liveness, used by cold recovery. */
  originTurnRunning?: boolean;
  /**
   * Unix ms when the user answered. Never stored in the request payload and
   * absent from `questionnaire.ask`; only DesktopService views
   * (QuestionnaireRequestView) fill it from the row. Use
   * `questionnaire.state` / the views for this value.
   */
  answeredAt?: number;
  /**
   * Unix ms when the answer reached the model. Same as `answeredAt`: only the
   * DesktopService views fill it; `questionnaire.ask` never carries it.
   */
  injectedAt?: number;
  /** Missing on historical rows and therefore interpreted as `questionnaire`. */
  mode?: AskQuestionnaireMode;
  /** Mode-specific data. Plan review Markdown lives only under this payload. */
  modePayload?: AskQuestionnaireModePayload;
  /** 由 runtime 设置；只出现在回答被撤回后重新创建的问卷上。 */
  reopenReason?: AskQuestionnaireReopenReason;
  /** 被撤回那次回答的答案；客户端用它预填重新创建的问卷。 */
  prefillAnswers?: AskQuestionnaireReplyAnswer[];
}

/**
 * Per-step draft answer held in the composer's local state.
 *
 * `selectedOptionIds` contains the IDs of all selected normal options (at
 * most one when the step is single-choice). `selectedOther` indicates the
 * `Others...` chip is active; `otherText` carries the free-form entry.
 * `skipped` is set when the user clicked the Skip button — it overrides
 * `step.required` at validation time and renders as `No answer` in the
 * chat summary.
 *
 * Single-choice + Others: the UI clears `selectedOptionIds` when Others is
 * picked, and clears `selectedOther` when a normal option is picked.
 * Multi-choice: Others can be combined with normal options freely.
 * Selecting any option or typing Others auto-clears `skipped`.
 */
export interface AskQuestionnaireDraftAnswer {
  stepId: string;
  selectedOptionIds: string[];
  selectedOther: boolean;
  otherText?: string;
  skipped?: boolean;
  /** Session-owned screenshots restored with a recalled answer, removable before resubmission. */
  contextImages?: AskQuestionnaireContextImage[];
}

/** Match the chat attachment budget; bound decoded pixels before image preprocessing. */
export const QUESTIONNAIRE_CONTEXT_IMAGE_LIMITS = {
  count: 10,
  bytes: 100 * 1024 * 1024,
  pixels: 40_000_000,
} as const;

export interface AskQuestionnaireContextImage {
  contextId: string;
  annotationId: string;
  attachment: AttachmentInput;
  /** Runtime-computed identity; never trust a caller-supplied hash. */
  sha256?: string;
}

/** Final per-step answer; context images are collected from the submitted selection snapshot. */
export interface AskQuestionnaireReplyAnswer {
  stepId: string;
  selectedOptionIds: string[];
  selectedOther: boolean;
  otherText?: string;
  skipped?: boolean;
  contextImages?: AskQuestionnaireContextImage[];
}

/**
 * Structured reply payload posted by the UI to
 * `POST /mavis/api/agent/:agentId/questionnaire/:requestId/reply`.
 *
 * `submittedAt` is a Unix ms timestamp captured at the moment the user
 * clicked Submit. Storage is ms throughout; consumers format locally per
 * AGENTS.md §1.
 */
export interface AskQuestionnaireReplyPayload {
  schemaVersion: 2;
  requestId: string;
  answers: AskQuestionnaireReplyAnswer[];
  submittedAt: number;
  /**
   * Machine-owned settlement provenance. Runtime ignores any caller value and
   * writes the canonical source before persisting the reply.
   */
  source?: 'user' | 'automatic_timeout';
  /**
   * Machine-owned transport provenance persisted when the reply arrived over
   * Remote Control; ignored from caller payloads.
   */
  remoteControl?: boolean;
  /** Runtime-only proof of a manual reply received over a local desktop/CLI transport. */
  fromLocalDesktop?: true;
}

// ---------------------------------------------------------------------------
// Tool input — what the LLM passes to ask_user
// ---------------------------------------------------------------------------

/**
 * Option as authored by the LLM (id optional — the runtime fills it in).
 * `image` is optional preview art rendered above the label inside the
 * option card; same scheme rules as the step-level image (HTTPS or
 * `/mavis/api/...` paths).
 */
export interface AskUserToolOptionInput {
  id?: string;
  label: string;
  description?: string;
  image?: AskUserToolImageInput;
  /** Optional machine-readable recommendation marker authored by the model. */
  recommended?: boolean;
}

/**
 * Image attachment as authored by the LLM. The runtime validates the src
 * scheme; raw `file://` and other unsafe schemes are rejected.
 */
export interface AskUserToolImageInput {
  src: string;
  alt?: string;
  caption?: string;
}

/**
 * Per-step input as authored by the LLM. `selectionMode` defaults to
 * `'single'` when omitted; `options` defaults to `[]` so a step with only an
 * `Others...` answer path is still valid.
 */
export interface AskUserToolStepInput {
  id?: string;
  header?: string;
  question: string;
  description?: string;
  image?: AskUserToolImageInput;
  options?: AskUserToolOptionInput[];
  selectionMode?: 'single' | 'multiple';
}

/** Model-authored renderer modes carried by the generic ask_user wire contract. */
export type AskUserToolMode = Exclude<AskQuestionnaireMode, 'plan' | 'plugin-preparation'>;

export interface AskUserToolModePayload {
  featureKey?: string;
}

/**
 * Full `ask_user` tool input authored by the LLM. The runtime normalizer
 * produces an {@link AskQuestionnaireRequest} from this shape.
 */
export interface AskUserToolInput {
  /** One-time ID returned by the Desktop Browser after it releases a page. */
  browserHandoffId?: string;
  /** `feature-enable` reuses the existing pause/reply lifecycle. */
  mode?: AskUserToolMode;
  modePayload?: AskUserToolModePayload;
  /**
   * Model asks not to wait for the answer; omitted means wait (sync). Only
   * honored when the effective ask_user policy is AUTO; "block" / "skip"
   * settings override it.
   */
  async?: boolean;
  /**
   * @deprecated Replaced by `async`. The tool layer strips it before
   * validation and the runtime ignores it; kept so historical tool calls and
   * the IDL field keep type-checking.
   */
  requiresExplicitResponse?: boolean;
  title?: string;
  steps?: AskUserToolStepInput[];
}

/** The literal placeholder enforced for every step's Others input. */
export const ASK_OTHER_PLACEHOLDER = 'Others...' as const;

/**
 * Tool name registered for the Mavis-owned `ask_user` flow. The daemon
 * marks this name as an interactive tool so the permission engine returns
 * `behavior: 'ask'`, which the legacy local-runtime plugin translates into a
 * `<questionnaire-ask>` XML instruction for the LLM to emit.
 */
export const ASK_USER_TOOL_NAME = 'ask_user' as const;

/**
 * A recommendation marker a model still hand-writes at the very end of an option
 * label, in half- or full-width brackets: `(Recommended)`, `（推荐）`, `[推荐]`,
 * `【推荐】`. A card that renders its own badge from `recommended` would show the
 * same recommendation twice. Only this exact trailing shape matches, and the
 * brackets must pair, so neither text in the middle of a label nor an ordinary
 * option that merely ends in a bracket is touched.
 */
const RECOMMENDATION_BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['［', '］'],
  ['【', '】'],
];

function findTrailingRecommendationMarkerStart(value: string): number {
  const trimmed = value.trimEnd();
  for (const [open, close] of RECOMMENDATION_BRACKET_PAIRS) {
    if (!trimmed.endsWith(close)) continue;
    const openIdx = trimmed.lastIndexOf(open, trimmed.length - close.length - 1);
    if (openIdx === -1) continue;
    const inner = trimmed.slice(openIdx + open.length, trimmed.length - close.length).trim().toLowerCase();
    if (inner !== 'recommended' && inner !== '推荐') continue;
    let start = openIdx;
    while (start > 0 && /\s/u.test(trimmed[start - 1]!)) start -= 1;
    return start;
  }
  return -1;
}

/**
 * Drop every trailing marker, repeated ones included. A label that is nothing
 * but a marker keeps its text: an empty label would lose the only content the
 * option has.
 *
 * The caller decides which labels may be stripped: only an option that really
 * ends up carrying `recommended` gets a badge, so only that label loses its
 * hand-written marker. An option without the flag keeps the text, which is then
 * the only recommendation cue the user has.
 */
export function stripTrailingRecommendationMarkers(label: string): {
  label: string;
  removed: number;
} {
  let current = label;
  let removed = 0;
  for (;;) {
    const markerStart = findTrailingRecommendationMarkerStart(current);
    if (markerStart === -1) return { label: current, removed };
    const rest = current.slice(0, markerStart);
    if (!rest.trim()) return { label: current, removed };
    current = rest;
    removed += 1;
  }
}

/**
 * The option text a renderer shows, given whether that same row renders the
 * recommendation badge.
 *
 * De-duplication lives at the display boundary and nowhere else: a row that
 * renders a badge drops the hand-written marker at the end of its label (the
 * badge already says it), while a row without a badge keeps its text, which is
 * then the only recommendation cue the user has. The payload itself — the tool
 * input a questionnaire was created from — is never rewritten, so a resumed
 * call sends the very same input the original call did.
 */
export function displayQuestionnaireOptionLabel(label: string, badgeShown: boolean): string {
  return badgeShown ? stripTrailingRecommendationMarkers(label).label : label;
}

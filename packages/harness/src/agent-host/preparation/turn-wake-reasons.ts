import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import { isLocallyOriginatedUserSource } from '@mavis/shared/local-user-input';
import { isOrdinaryQuestionnaireResponseOrigin } from '@mavis/shared/questionnaire';

import { parseBackgroundTaskDeliveryOrigin, parsePeerSessionOrigin } from '../contracts.js';
import { WAKE_LINE_PREFIX } from '../execution/turn-state-layer/state-delta-message.js';
import type {
  AgentHostExecutionRequest,
  AgentHostQueuedUserInput,
  AgentHostTurnProvenance,
  TurnWakeReason,
} from './contracts.js';

export type { TurnWakeReason } from './contracts.js';

/** Rendering order of the `<wake reasons>` list. */
const WAKE_REASON_ORDER: readonly TurnWakeReason[] = [
  'user',
  'user_answer',
  'task_report',
  'attention',
  'brief',
  'cron',
  'self_reminder',
  'background_task',
  'peer',
];

/** System events a Turn may end on without saying anything. */
const SILENCEABLE_WAKE_REASONS: ReadonlySet<TurnWakeReason> = new Set([
  'task_report',
  'attention',
  'brief',
  'cron',
  'self_reminder',
  'background_task',
  'peer',
]);

/** Hidden canonical message that carries a `<wake>` line before steered user input. */
export const WAKE_LINE_CUSTOM_TYPE = 'wake_reasons';

interface WakeInput {
  readonly provenance: Pick<AgentHostTurnProvenance, 'source' | 'sourceContext'>;
  /** Input-level origin, used when the provenance carries none. */
  readonly origin?: unknown;
}

/** The reason one delivered input stands for, or undefined for an unknown producer. */
export function resolveInputWakeReason(input: WakeInput): TurnWakeReason | undefined {
  const { source } = input.provenance;
  const origin = input.provenance.sourceContext?.['origin'] ?? input.origin;
  const fromOrigin = originWakeReason(source, origin);
  if (fromOrigin) return fromOrigin;
  if (isUserSource(source)) return 'user';
  switch (source) {
    case 'questionnaire':
      return 'user_answer';
    case 'cron':
      return isSelfReminderId(readString(input.provenance.sourceContext?.['cronId']))
        ? 'self_reminder'
        : 'cron';
    case 'background-task':
      return 'background_task';
    // Another session's `mavis session send`.
    case 'communication':
      return 'peer';
    default:
      return undefined;
  }
}

/**
 * Wake reasons of a Turn from its starting batch. An immediate-send batch is
 * judged member by member (its own provenance is the merged envelope); merged
 * `queuedMessages` companions count as user input unless their origin says
 * otherwise.
 */
export function resolveTurnWakeReasons(
  request: Pick<AgentHostExecutionRequest, 'provenance' | 'immediateSendBatch' | 'input'>,
): readonly TurnWakeReason[] {
  const members = request.immediateSendBatch?.members ?? [];
  const reasons: (TurnWakeReason | undefined)[] =
    members.length > 0
      ? members.map((member) => resolveInputWakeReason({ provenance: member.provenance }))
      : [
          resolveInputWakeReason({
            // Direct test seams may omit provenance.
            provenance: request.provenance ?? { source: '' },
            origin: request.input?.origin,
          }),
        ];
  for (const companion of request.input?.queuedMessages ?? []) {
    reasons.push(companionWakeReason(companion));
  }
  return orderWakeReasons(reasons);
}

/**
 * Sources a person starts in a client that wake no user reason: an edited and
 * resent message, a Mini App action, `/review`. Only the `wake` metrics
 * label reads them. `USER_TYPED_SOURCES` of Bunny's round status
 * (assignment/orchestration/status.service.ts) lists api,
 * conversation-mutation and miniapp; the label takes api together with IM
 * and questionnaire answers through their wake reasons instead, and adds
 * code_review.
 */
const CLIENT_STARTED_SOURCES: ReadonlySet<string> = new Set([
  'conversation-mutation',
  'miniapp',
  'code_review',
]);

/**
 * The `wake` label of a Turn's first-output metrics: `user` when a person
 * started any input of its starting batch in a client, `system` otherwise.
 * An input counts when its wake reason is user or user_answer (composer, TUI,
 * ACP, IM, questionnaire answers; queued companions by their origin) or its
 * source is one of {@link CLIENT_STARTED_SOURCES}. Bunny's wake line and
 * silence keep reading {@link resolveTurnWakeReasons}.
 */
export function resolveTurnWakeLabel(
  request: Pick<AgentHostExecutionRequest, 'provenance' | 'immediateSendBatch' | 'input'>,
): 'user' | 'system' {
  const starters = startingInputs(request);
  const clientStarted =
    starters.some(
      (input) =>
        isUserSourcedWakeReason(resolveInputWakeReason(input)) ||
        CLIENT_STARTED_SOURCES.has(input.provenance.source),
    ) ||
    (request.input?.queuedMessages ?? []).some((companion) =>
      isUserSourcedWakeReason(companionWakeReason(companion)),
    );
  return clientStarted ? 'user' : 'system';
}

/**
 * 本轮的触发输入是不是全部由用户在本机给出：本机打的字，或者问卷的回答。整轮撤回只放得回这两种
 * （打的字回输入框，问卷重开），网关模式下输出被打回、撤完什么都不剩时据此决定能不能整轮撤回。
 * 立即发送批次逐个成员、合并的 queued 同伴逐条判断，有一条不是就不算：认不出来源的输入（如目标的
 * 第一轮和续跑）、IM、定时任务、后台任务、会话间消息都不算。
 */
export function isUserTypedTurn(
  request: Pick<AgentHostExecutionRequest, 'provenance' | 'immediateSendBatch' | 'input'>,
): boolean {
  if (request.input?.channelContext) return false;
  return (
    startingInputs(request).every((input) =>
      isTypedHere(resolveInputWakeReason(input), input.provenance.source),
    ) &&
    (request.input?.queuedMessages ?? []).every(
      (companion) =>
        !companion.channelContext && isUserSourcedWakeReason(companionWakeReason(companion)),
    )
  );
}

/** 问卷回答随问卷重开；打的字只有来源是本机输入时才放得回输入框（和撤回放回原话用同一条规则）。 */
function isTypedHere(reason: TurnWakeReason | undefined, source: string): boolean {
  return reason === 'user_answer' || (reason === 'user' && isLocallyOriginatedUserSource(source));
}

/** 本轮起始批次里的输入：立即发送批次按成员，否则就是请求本身。 */
function startingInputs(
  request: Pick<AgentHostExecutionRequest, 'provenance' | 'immediateSendBatch' | 'input'>,
): WakeInput[] {
  const members = request.immediateSendBatch?.members ?? [];
  return members.length > 0
    ? members.map((member) => ({ provenance: member.provenance }))
    : [{ provenance: request.provenance ?? { source: '' }, origin: request.input?.origin }];
}

/** True for input the person gave: a typed or steered message, or a questionnaire answer. */
export function isUserSourcedWakeReason(reason: TurnWakeReason | undefined): boolean {
  return reason === 'user' || reason === 'user_answer';
}

/** Spec 5.1 condition 1 (and 2, since the starting batch feeds the reasons). */
export function wakeReasonsAllowSilence(reasons: readonly TurnWakeReason[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => SILENCEABLE_WAKE_REASONS.has(reason));
}

/**
 * A silent Turn: woken only by system events, never consumed user input,
 * finished normally and showed the user no text. Its finish event carries
 * `silent: true` so clients neither notify nor mark it unread.
 */
export function isSilentTurn(input: {
  readonly wakeReasons: readonly TurnWakeReason[] | undefined;
  readonly consumedUserInput: boolean;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly visibleText: boolean;
}): boolean {
  return (
    input.status === 'completed' &&
    !input.consumedUserInput &&
    !input.visibleText &&
    input.wakeReasons !== undefined &&
    wakeReasonsAllowSilence(input.wakeReasons)
  );
}

export function renderWakeLine(reasons: readonly TurnWakeReason[]): string {
  return `${WAKE_LINE_PREFIX}${orderWakeReasons(reasons).join(' ')}" />`;
}

/** Hidden, history-persisted `<wake>` line written right before a steered user message. */
export function createWakeLineMessage(reasons: readonly TurnWakeReason[], timestamp: number) {
  return {
    role: 'custom' as const,
    customType: WAKE_LINE_CUSTOM_TYPE,
    content: renderWakeLine(reasons),
    display: false as const,
    timestamp,
  };
}

function orderWakeReasons(reasons: readonly (TurnWakeReason | undefined)[]): TurnWakeReason[] {
  const present = new Set(reasons);
  return WAKE_REASON_ORDER.filter((reason) => present.has(reason));
}

/**
 * Origins are written by the runtime's own producers; each is trusted only
 * with the source that producer uses, so a forged origin on another source
 * cannot turn a user message into a silent system wake.
 */
function originWakeReason(source: string, origin: unknown): TurnWakeReason | undefined {
  if (!isRecord(origin)) return undefined;
  return ORIGIN_WAKE_RULES.find((rule) => rule.sources.has(source) && rule.matches(origin))?.reason;
}

const ORIGIN_WAKE_RULES: readonly {
  readonly reason: TurnWakeReason;
  readonly sources: ReadonlySet<string>;
  readonly matches: (origin: Readonly<Record<string, unknown>>) => boolean;
}[] = [
  {
    reason: 'task_report',
    sources: new Set(['communication']),
    matches: (origin) => 'assignmentReport' in origin,
  },
  {
    reason: 'attention',
    sources: new Set(['communication']),
    matches: (origin) => 'assignmentAttention' in origin,
  },
  {
    reason: 'brief',
    sources: new Set(['communication']),
    matches: (origin) => 'proactiveBrief' in origin,
  },
  {
    reason: 'peer',
    sources: new Set(['communication']),
    matches: (origin) => parsePeerSessionOrigin(origin) !== undefined,
  },
  // A questionnaire answer requeued after its Turn closed comes back as `api`.
  {
    reason: 'user_answer',
    sources: new Set(['api', 'questionnaire']),
    matches: isOrdinaryQuestionnaireResponseOrigin,
  },
];

function companionWakeReason(companion: AgentHostQueuedUserInput): TurnWakeReason {
  const origin = companion.origin as unknown;
  if (parseBackgroundTaskDeliveryOrigin(origin)) return 'background_task';
  if (parsePeerSessionOrigin(origin)) return 'peer';
  if (isOrdinaryQuestionnaireResponseOrigin(origin)) return 'user_answer';
  return 'user';
}

/** Composer and IM input; code review, Mini App and Goal Turns are their own producers. */
function isUserSource(source: string): boolean {
  return (
    source === 'api' ||
    source === 'user' ||
    source === 'chat' ||
    source === 'channel' ||
    source.startsWith('channel:')
  );
}

/**
 * Whether a Turn provenance was directly initiated by a person or client UI
 * (composer, TUI, ACP, IM, attended questionnaire answer or continuation, Mini
 * App action, `/review`, conversation mutation, or Goal first-turn kickoff),
 * excluding any unattended background wake (`sourceContext.unattended === true`).
 */
export function isClientForegroundProvenance(
  provenance: AgentHostExecutionRequest['provenance'],
): boolean {
  const { source, sourceContext } = provenance;
  if (sourceContext?.['unattended'] === true) return false;
  if (source === 'turn-continuation' || source === 'questionnaire') return true;
  if (isUserSource(source) || CLIENT_STARTED_SOURCES.has(source)) return true;
  if (source === 'thread-goal') {
    const origin = sourceContext?.['origin'];
    return isRecord(origin) && origin['type'] === 'thread-goal-kickoff';
  }
  return false;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

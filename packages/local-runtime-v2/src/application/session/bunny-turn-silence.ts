import type { RespData } from '@mavis/agent-core/protocol/agent-message';
import type { RuntimeEvent } from '@mavis/agent-core/protocol';
import { BUNNY_AGENT_NAME } from '@mavis/shared/agent-avatar';
import { ASK_USER_TOOL_NAME } from '@mavis/shared/questionnaire';

import {
  hasVisibleAssistantText,
  isSilentTurn,
  isUserSourcedWakeReason,
  resolveInputWakeReason,
  wakeReasonsAllowSilence,
  type AgentEventBestEffortObserver,
  type AgentEventContext,
  type AgentHostSteeringMessage,
} from '../../service/turn-system/index.js';
import type { TurnTerminal, TurnTerminalExtension } from './turn-lifecycle-event-observer.js';

export interface BunnyTurnEndFacts {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly silent: boolean;
  /** The starting batch carried user input, or the Turn took in user input later. */
  readonly consumedUserInput: boolean;
  readonly wakeReasons: readonly string[];
  /**
   * From the Turn's first event to the arrival of its first visible text: a
   * streamed text delta or a delivered `send_to_user` projection. Absent when
   * the Turn showed no text.
   */
  readonly firstVisibleTextMs?: number;
  /** The model the Turn ran on, by its model ID; absent when the Turn never resolved one. */
  readonly model?: string;
}

export interface BunnyTurnSilenceOptions {
  /**
   * Called once per ended Bunny Turn with its silence facts (spec 5.1), for the
   * Turn's trace (spec 17.1). Failures are ignored.
   */
  readonly turnEnded?: (facts: BunnyTurnEndFacts) => void;
  /** Called synchronously when a running Bunny Turn consumes a user-sourced steered message. */
  readonly userSteeringConsumed?: (turn: {
    readonly sessionId: string;
    readonly turnId: string;
  }) => void;
  /** Clock for the Bunny Turn's first-visible-text latency; defaults to `Date.now`. */
  readonly nowMs?: () => number;
  /**
   * Checks whether the coordinator still has open dispatched tasks. When a visible `task_report`
   * wake Turn completes with no remaining open tasks, it emits `bunnyNotification`.
   */
  readonly hasOpenTasksForCoordinator?: (
    sessionId: string,
    turnId?: string,
  ) => Promise<boolean> | boolean;
}

/** Per-Turn facts the silent decision needs beyond the event context. */
interface TurnSilenceFacts {
  /** Set by the first event of a Bunny Turn that may be silent; untracked Turns are never silent. */
  tracked: boolean;
  consumedUserInput: boolean;
  visibleText: boolean;
  notificationMessageId?: string;
  importantUpdate?: boolean;
  taskReportWake?: boolean;
  /** Bunny Turns only: when the Turn's first event and first visible text arrived. */
  startedAtMs?: number;
  firstVisibleTextAtMs?: number;
}

/** Turns whose terminal never arrived are dropped oldest first past this many. */
const MAX_TRACKED_SILENCE_FACTS = 512;

/**
 * Bunny's silent Turns (spec 5.1): a Bunny Turn woken by system events alone
 * that consumed no user input and showed no text finishes silent, which its
 * `session.finish` carries. It observes the Turn's events next to the shared
 * lifecycle observer and adds `silent` to the terminal event through that
 * observer's terminal extension.
 */
export class BunnyTurnSilenceObserver
  implements AgentEventBestEffortObserver, TurnTerminalExtension
{
  private readonly silenceFacts = new Map<string, TurnSilenceFacts>();

  constructor(private readonly options: BunnyTurnSilenceOptions = {}) {}

  /**
   * Steering consumption callback: a Turn that took in user input (a steered
   * message, a questionnaire answer, an IM follow-up) is never silent. Peer,
   * cron and background-task steering are system input.
   */
  recordConsumedSteering(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly message: AgentHostSteeringMessage;
  }): void {
    const reason = resolveInputWakeReason({
      provenance: input.message.provenance,
      origin: input.message.message.origin,
    });
    if (isUserSourcedWakeReason(reason)) {
      this.silenceFactsFor(input).consumedUserInput = true;
      this.options.userSteeringConsumed?.({ sessionId: input.sessionId, turnId: input.turnId });
    }
    if (isImportantUpdate(reason)) this.silenceFactsFor(input).importantUpdate = true;
    if (reason === 'task_report') this.silenceFactsFor(input).taskReportWake = true;
  }

  /**
   * A user's answer to `ask_user` that came back as the tool result (the
   * in-Turn wait) never passes the steering callback; the committed result
   * marks the Turn as having consumed user input. A deadline answer is the
   * runtime's, not the user's.
   */
  observeHistoryCommitted(input: {
    readonly context: AgentEventContext;
    readonly change: { readonly messages: readonly unknown[] };
  }): void {
    if (input.change.messages.some(isUserAnsweredAskUserResult)) {
      this.silenceFactsFor(input.context).consumedUserInput = true;
    }
  }

  /**
   * Only a system-woken Bunny Turn can be silent (`tracked`); every Bunny Turn
   * records when its first visible text arrived (spec 17.1). Recorded
   * synchronously: events arrive in order, so the terminal decision always
   * sees every earlier text event.
   */
  observeRuntimeEvent(input: {
    readonly context: AgentEventContext;
    readonly event: RuntimeEvent;
  }): void {
    const { context, event } = input;
    if (context.resourceAgentName !== BUNNY_AGENT_NAME) return;
    const facts = this.silenceFactsFor(context);
    const now = this.options.nowMs ?? Date.now;
    facts.startedAtMs ??= now();
    if (tracksSilence(context)) facts.tracked = true;
    if (context.wakeReasons?.some(isImportantUpdate)) facts.importantUpdate = true;
    if (context.wakeReasons?.includes('task_report')) facts.taskReportWake = true;
    if (!hasVisibleAssistantText(event)) return;
    // The visible-text predicate has already validated this projected message.
    const response = JSON.parse(event.payload.stream_resp as string) as RespData;
    facts.notificationMessageId = response.agent_message?.msg_id;
    facts.visibleText = true;
    facts.firstVisibleTextAtMs ??= now();
  }

  async payload(
    turn: TurnTerminal,
  ): Promise<Awaited<ReturnType<TurnTerminalExtension['payload']>>> {
    if (turn.status !== 'completed' || turn.agentName !== BUNNY_AGENT_NAME) return undefined;
    if (this.isSilent(turn)) return { silent: true };
    const facts = this.silenceFacts.get(turnKey(turn.context));
    if (!facts?.notificationMessageId) return undefined;
    if (facts.importantUpdate) {
      return { bunnyNotification: { messageId: facts.notificationMessageId } };
    }
    if (facts.taskReportWake && this.options.hasOpenTasksForCoordinator) {
      const hasOpen = await this.options.hasOpenTasksForCoordinator(
        turn.context.sessionId,
        turn.context.turnId,
      );
      if (!hasOpen) return { bunnyNotification: { messageId: facts.notificationMessageId } };
    }
    return undefined;
  }

  published(turn: TurnTerminal): void {
    const { context, status } = turn;
    const key = turnKey(context);
    try {
      const report = this.options.turnEnded;
      if (!report || turn.agentName !== BUNNY_AGENT_NAME) return;
      const facts = this.silenceFacts.get(key);
      report({
        sessionId: context.sessionId,
        turnId: context.turnId,
        status,
        silent: status === 'completed' && this.isSilent(turn),
        consumedUserInput: consumedUserInput(context, facts),
        wakeReasons: context.wakeReasons ?? [],
        ...firstVisibleText(facts),
        ...turnModel(context),
      });
    } catch {
      // The trace never changes how the Turn ends.
    } finally {
      this.silenceFacts.delete(key);
    }
  }

  /** Spec 5.1: only a Bunny Turn can be silent, and only on a normal finish. */
  private isSilent(turn: TurnTerminal): boolean {
    if (turn.agentName !== BUNNY_AGENT_NAME) return false;
    const facts = this.silenceFacts.get(turnKey(turn.context));
    if (!facts?.tracked) return false;
    return isSilentTurn({
      wakeReasons: turn.context.wakeReasons,
      consumedUserInput: facts.consumedUserInput,
      visibleText: facts.visibleText,
      status: turn.status,
    });
  }

  private silenceFactsFor(turn: { readonly sessionId: string; readonly turnId: string }) {
    const key = turnKey(turn);
    let facts = this.silenceFacts.get(key);
    if (!facts) {
      facts = { tracked: false, consumedUserInput: false, visibleText: false };
      this.silenceFacts.set(key, facts);
      if (this.silenceFacts.size > MAX_TRACKED_SILENCE_FACTS) {
        this.silenceFacts.delete(this.silenceFacts.keys().next().value!);
      }
    }
    return facts;
  }
}

function tracksSilence(context: AgentEventContext): boolean {
  return (
    context.resourceAgentName === BUNNY_AGENT_NAME &&
    context.wakeReasons !== undefined &&
    wakeReasonsAllowSilence(context.wakeReasons)
  );
}

/**
 * Spec 17.1 "是否消费过用户来源的输入": the starting batch carried user input,
 * or the Turn took in a steered message or an answer from the user.
 */
function consumedUserInput(
  context: AgentEventContext,
  facts: TurnSilenceFacts | undefined,
): boolean {
  return (
    facts?.consumedUserInput === true ||
    (context.wakeReasons ?? []).some((reason) => isUserSourcedWakeReason(reason))
  );
}

function firstVisibleText(facts: TurnSilenceFacts | undefined): {
  readonly firstVisibleTextMs?: number;
} {
  if (facts?.startedAtMs === undefined || facts.firstVisibleTextAtMs === undefined) return {};
  return { firstVisibleTextMs: Math.max(0, facts.firstVisibleTextAtMs - facts.startedAtMs) };
}

/** The ID of the model the Turn ran on, as its execution context resolved it. */
function turnModel(context: AgentEventContext): { readonly model?: string } {
  const id: unknown = context.executionModel
    ? Reflect.get(context.executionModel, 'id')
    : undefined;
  return typeof id === 'string' && id.trim() ? { model: id.trim() } : {};
}

/** A committed `ask_user` result the user answered; a deadline's automatic pick is not one. */
export function isUserAnsweredAskUserResult(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  if (Reflect.get(message, 'role') !== 'toolResult') return false;
  if (Reflect.get(message, 'toolName') !== ASK_USER_TOOL_NAME) return false;
  const details: unknown = Reflect.get(message, 'details');
  return (
    !!details &&
    typeof details === 'object' &&
    Reflect.get(details, 'answered') === true &&
    Reflect.get(details, 'auto_selected') !== true
  );
}

function turnKey(context: Pick<AgentEventContext, 'sessionId' | 'turnId'>): string {
  return `${context.sessionId}\0${context.turnId}`;
}

function isImportantUpdate(reason: string | undefined): boolean {
  // 任务回报可以产生正文和未读，只有定时提醒和待处理事项需要主动通知。
  return reason === 'cron' || reason === 'self_reminder' || reason === 'attention';
}

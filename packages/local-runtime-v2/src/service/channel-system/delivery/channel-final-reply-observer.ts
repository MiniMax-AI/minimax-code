import { stat } from 'node:fs/promises';

import {
  RuntimeEventStatus,
  RuntimeEventType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { RespDataType } from '@mavis/agent-core/protocol/agent-message';
import type {
  ConversationChannelContext,
  ConversationCommittedMessage,
} from '@mavis/conversation-contract';
import { sameArtifactPath } from '@mavis/shared/asset-markup';
import { isSelfReminderId } from '@mavis/shared/cron-purpose';
import { ACCOUNT_ON_HOLD_ERROR_CODE } from '@mavis/shared/platform-error-codes';
import { imLogger } from '@mavis/shared/local-runtime-logging/im-logger';
import { isTurnLifecycleMessageKind } from '@mavis/shared/turn-message-kind';

import type { DisplayMessageRecord } from '../../session-system/index.js';
import { toConversationCommittedMessage } from '../../session-system/index.js';
import type { ChannelPlatform } from '../channel-contracts.js';
import type {
  ChannelClosedTaskFile,
  ChannelFinalReplyHandoff,
  ChannelFinalReplyObserverOptions,
  ChannelFinalReplyOutcome,
  ChannelReplyAttachments,
  ChannelReplyEventContext,
  ChannelReplyRoute,
  ChannelTurnEnd,
  ChannelTurnReplyFacts,
  ChannelTurnRowFacts,
} from '../contracts.js';
import { coordinatorHasPlatformCreatorIdentity } from '../ingress/coordinator-inbound.js';
import { rebaseMediaPath } from '../ingress/media/media-path-resolve.js';
import { isChineseLocale, resolveLocalRuntimeLocale } from './receipt-locale.js';
import { collectChannelResponseFromMessages } from './response-collector.js';
import {
  incompleteReplyAddress,
  isBackgroundTaskWake,
  resolveAssignmentReplyRoute,
  resolveChannelRoute,
  resolveWakeReplyRoute,
} from './routing.js';

type TerminalStatus = 'completed' | 'failed' | 'aborted';

/**
 * A Bunny Turn woken by a task report or a verdict answers the task's chat only
 * when it concluded something for the user: it recorded a conclusion, asked the
 * user, or told the user where the task stands (see {@link toldUserTaskOutcome}).
 * A Turn that only sent rework, or read a failed review, stays on the desktop.
 */
const ASSIGNMENT_REPLY_TOOLS: ReadonlySet<string> = new Set(['assignment_summary', 'ask_user']);
/**
 * Hands a reported task its work back: that task's next report answers the chat instead. A
 * send to any other task, such as a fix task this Turn created, is not one.
 */
const SEND_BACK_TOOL = 'assignment_send';
/**
 * A conservative bound on the files one reply carries, below the chats' own limits (Feishu
 * takes files up to 30 MB). Closed-task files over it are not sent; the reply says so instead.
 */
const MAX_REPLY_FILES = 9;
const MAX_REPLY_FILE_MB = 20;
/** Bunny's way of saying the Turn has nothing for the user. */
const NOTHING_TO_SAY = new Set(['无', '无。']);

/**
 * Where an IM-originated Bunny Turn without a channel message replies, and when.
 *
 * A task report, a verdict, a self-reminder check and a background-task delivery
 * are Bunny's own process: they reach the chat only when the Turn concluded
 * something for the user (`assignment_summary` or `ask_user`) or delivered
 * files to them; a task report or verdict also when Bunny told the user where the
 * task stands. A run of a schedule the user asked for is a delivery in itself,
 * so words for the user are enough. A failure goes out only when nothing will
 * retry the Turn.
 */
interface OutboundReply {
  readonly route: ConversationChannelContext;
  readonly requiresConclusion: boolean;
  /** A task report or verdict: what Bunny told the user about the task is its outcome. */
  readonly reportsTask: boolean;
  /** The runtime runs this Turn's work again if it fails, so its failure is not final. */
  readonly retriedOnFailure: boolean;
  /**
   * The tasks a report Turn reports on, from `assignmentReport.items`. Undefined for a verdict
   * wake, whose origin names no task: any send back there keeps the Turn on the desktop.
   */
  readonly reportedTaskIds?: ReadonlySet<string>;
  /**
   * `background` for a background-task wake: its reply quotes the message that
   * started the work but must not consume that message's placeholder card or
   * settle its ack reaction, because it is not that message's final reply.
   */
  readonly replyScope: 'turn' | 'background';
}

type SourceRecord = Parameters<typeof resolveAssignmentReplyRoute>[0];

function outboundReply(source: SourceRecord): OutboundReply | undefined {
  const assignment = resolveAssignmentReplyRoute(source);
  if (assignment)
    return {
      route: assignment,
      requiresConclusion: true,
      reportsTask: true,
      retriedOnFailure: reportRetriedOnFailure(source),
      ...reportedTasks(source),
      replyScope: 'turn',
    };
  const wake = resolveWakeReplyRoute(source);
  if (!wake) return undefined;
  // Neither a schedule run nor a background-task delivery is run again after its Turn
  // fails (both retry only the hand-off before the Turn starts), so their failure is final.
  return {
    route: wake,
    requiresConclusion: !isUserSchedule(source),
    reportsTask: false,
    retriedOnFailure: false,
    // Same predicate that decided whether this reply quotes its originating
    // message, so the quote and the scope can never disagree.
    replyScope: isBackgroundTaskWake(source) ? 'background' : 'turn',
  };
}

/** A schedule the user asked for, as opposed to Bunny's self-reminder or a background task. */
function isUserSchedule(source: SourceRecord): boolean {
  if (source?.source !== 'cron') return false;
  const cronId = source.sourceContext?.cronId;
  return typeof cronId === 'string' && !isSelfReminderId(cronId);
}

/** The report service marks a report Turn whose failed review it will deliver again. */
function reportRetriedOnFailure(source: SourceRecord): boolean {
  const origin = source?.sourceContext?.origin;
  if (!origin || typeof origin !== 'object') return false;
  const report: unknown = Reflect.get(origin, 'assignmentReport');
  return (
    typeof report === 'object' &&
    report !== null &&
    Reflect.get(report, 'retriedOnFailure') === true
  );
}

/** The sessions of the tasks a report Turn reports on; absent when its origin lists none. */
function reportedTasks(source: SourceRecord): { reportedTaskIds?: ReadonlySet<string> } {
  const items = readField(readField(source?.sourceContext?.origin, 'assignmentReport'), 'items');
  if (!Array.isArray(items)) return {};
  const ids = items
    .map((item) => readField(item, 'sessionId'))
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '');
  return ids.length ? { reportedTaskIds: new Set(ids) } : {};
}

function readField(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

/**
 * Best-effort terminal observer for Channel-sourced Turns.
 *
 * The Agent event pipeline only selects a durable terminal boundary. Actual
 * Channel routing and transport delivery stay behind an injected product
 * capability.
 */
export class ChannelFinalReplyObserver {
  private handoff: ChannelFinalReplyHandoff | undefined;
  private readonly streamBuffers = new Map<string, string>();

  constructor(private readonly options: ChannelFinalReplyObserverOptions) {}

  /**
   * A capability owner that takes some Turns' final replies over: it sends them later through
   * {@link deliverTurnEnd}. Every other Turn is sent here, as it ends.
   */
  bindHandoff(handoff: ChannelFinalReplyHandoff): void {
    this.handoff = handoff;
  }

  async observeRuntimeEvent(input: {
    readonly context: ChannelReplyEventContext;
    readonly event: RuntimeEvent;
  }): Promise<void> {
    if (input.event.type === RuntimeEventType.STREAM_RESP) {
      if (await this.handleStreamRespEvent(input.context, input.event)) {
        return;
      }
    }
    const end = channelTurnEnd(input.event);
    if (!end) return;
    if (this.handedOff(input.context)) {
      this.streamBuffers.delete(`${input.context.sessionId}:${input.context.turnId}`);
      return this.handOver(input.context, end);
    }
    await this.deliverTurnEnd(input.context, end);
  }

  private async handleStreamRespEvent(
    context: ChannelReplyEventContext,
    event: RuntimeEvent,
  ): Promise<boolean> {
    if (this.options.streamUpdate) {
      await this.handleStreamChunk(context, event);
    }
    await this.notifyDeliveryStreamEvent(context, event);
    await this.notifyLiveStream(context, event);
    return Boolean(
      this.options.streamUpdate || this.options.delivery.onStreamEvent || this.options.stream,
    );
  }

  private async notifyDeliveryStreamEvent(
    context: ChannelReplyEventContext,
    event: RuntimeEvent,
  ): Promise<void> {
    const onStreamEvent = this.options.delivery.onStreamEvent;
    if (!onStreamEvent) return;
    const channelContext = resolveChannelRoute(context.provenance);
    if (!channelContext) return;
    try {
      await onStreamEvent({ channelContext, event, sessionId: context.sessionId });
    } catch {
      // Best-effort streaming progress must never fail the turn.
    }
  }

  private async notifyLiveStream(
    context: ChannelReplyEventContext,
    event: RuntimeEvent,
  ): Promise<void> {
    const stream = this.options.stream;
    if (!stream) return;
    const channelContext = resolveChannelRoute(context.provenance);
    if (!channelContext) return;
    try {
      await stream.observe({
        channelContext,
        sessionId: context.sessionId,
        event,
      });
    } catch {
      // Best-effort live streaming must never disrupt Turn execution or terminal delivery.
    }
  }

  private async handleStreamChunk(
    context: ChannelReplyEventContext,
    event: RuntimeEvent,
  ): Promise<void> {
    const raw = readField(event.payload, 'stream_resp');
    if (typeof raw !== 'string') return;
    let delta = '';
    try {
      const parsed = JSON.parse(raw) as {
        type?: number;
        agent_message_chunk?: { msg_content?: unknown };
      };
      if (
        parsed.type === RespDataType.AgentMessageChunk &&
        typeof parsed.agent_message_chunk?.msg_content === 'string'
      ) {
        delta = parsed.agent_message_chunk.msg_content;
      }
    } catch {
      return;
    }
    if (!delta) return;
    const channelContext =
      resolveChannelRoute(context.provenance) ??
      (await this.resolvePersistedTurnChannel(context.sessionId, context.turnId));
    if (!channelContext) return;
    const key = `${context.sessionId}:${context.turnId}`;
    const nextText = (this.streamBuffers.get(key) ?? '') + delta;
    this.streamBuffers.set(key, nextText);
    try {
      await this.options.streamUpdate?.({
        channelContext,
        sessionId: context.sessionId,
        text: nextText,
      });
    } catch {
      // Streaming updates are best-effort and must never disrupt the Turn.
    }
  }

  /**
   * Sends one ended Turn's final reply by the rules below, then ends its typing: what a Turn
   * that ends here gets, and what a handed-off Turn gets when its owner sends it.
   */
  async deliverTurnEnd(
    context: ChannelReplyEventContext,
    end: ChannelTurnEnd,
  ): Promise<ChannelFinalReplyOutcome> {
    try {
      return await this.send(
        context,
        decideFinalReply(context.sessionId, await this.collect(context, end)),
      );
    } finally {
      this.streamBuffers.delete(`${context.sessionId}:${context.turnId}`);
      await this.options.turnLifecycle.end(context);
    }
  }

  /**
   * Sends a handed-off Turn's final reply from the facts {@link collect} read at its end, by the
   * same rules, without reading the Turn again; then ends its typing.
   */
  async deliverFacts(
    context: ChannelReplyEventContext,
    facts: ChannelTurnReplyFacts,
  ): Promise<ChannelFinalReplyOutcome> {
    try {
      return await this.send(context, decideFinalReply(context.sessionId, facts));
    } finally {
      await this.options.turnLifecycle.end(context);
    }
  }

  /** Where the Turn's final reply goes, as {@link collect} reads it; undefined for no chat. */
  async resolveRoute(context: ChannelReplyEventContext): Promise<ChannelReplyRoute | undefined> {
    const route = await this.resolveReplyChannel(context);
    if (route) return { kind: 'channel', address: route };
    const { outbound } = await this.resolveOutboundReply(context);
    return outbound ? outboundRoute(outbound) : undefined;
  }

  private handedOff(context: ChannelReplyEventContext): boolean {
    try {
      return this.handoff?.takes(context) === true;
    } catch {
      return false;
    }
  }

  /**
   * A handed-off Turn: its facts are read now, when the Turn ended, and given to its owner, which
   * sends them later. Unreadable facts are given as none; the owner then sends by the Turn.
   */
  private async handOver(context: ChannelReplyEventContext, end: ChannelTurnEnd): Promise<void> {
    const handoff = this.handoff;
    if (!handoff?.handOver) return;
    let facts: ChannelTurnReplyFacts | undefined;
    try {
      facts = await this.collect(context, end);
    } catch {
      facts = undefined;
    }
    try {
      handoff.handOver(context, facts);
    } catch {
      // The owner keeps the Turn and sends it by the Turn itself.
    }
  }

  /**
   * What the final reply of a Turn is decided from, read when the Turn ended: where it goes (the
   * Turn's own chat, or the chat a Bunny report, verdict, schedule or background task answers),
   * the Turn's committed rows in order and its workspace. A Turn without an address has none.
   */
  private async collect(
    context: ChannelReplyEventContext,
    end: ChannelTurnEnd,
  ): Promise<ChannelTurnReplyFacts> {
    const route = await this.resolveReplyChannel(context);
    if (route)
      return { end, route: { kind: 'channel', address: route }, ...(await this.read(context)) };
    if (end.status === 'aborted') return { end };
    const { outbound, missing } = await this.resolveOutboundReply(context);
    if (!outbound) return { end, ...(missing ? { missing } : {}) };
    const replyRoute = outboundRoute(outbound);
    // Only a final failure reaches the chat; a retried one would repeat itself there.
    if (end.status === 'failed' && outbound.retriedOnFailure) return { end, route: replyRoute };
    try {
      return { end, route: replyRoute, ...(await this.read(context)) };
    } catch (error) {
      return { end, route: replyRoute, unreadable: errorText(error) };
    }
  }

  /** The Turn's committed rows, when the first of them was written, and its workspace. */
  private async read(
    context: ChannelReplyEventContext,
  ): Promise<Pick<ChannelTurnReplyFacts, 'messages' | 'startedAt' | 'workspaceDir'>> {
    const [messages, session] = await Promise.all([
      this.options.messages.listTurn(context.sessionId, context.turnId),
      this.options.sessions.get(context.sessionId),
    ]);
    const startedAt = turnStartedAt(messages);
    return {
      messages: messages.map(toConversationCommittedMessage),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(session ? { workspaceDir: session.workspaceDir } : {}),
    };
  }

  /**
   * Sends what the rules decided. A Turn's own chat gets its reply or the error; a reply to a
   * chat a Bunny Turn answers is best effort: the desktop shows the Turn either way, so a chat
   * that cannot be reached (no client, no WeChat token, a send error) is logged and nothing else
   * is tried, and the Turn still ends; the caller is told it went `unsent`.
   */
  private async send(
    context: ChannelReplyEventContext,
    decision: FinalReplyDecision,
  ): Promise<ChannelFinalReplyOutcome> {
    if (decision.missing) this.warnIncompleteAddress(context, decision.missing);
    if (decision.unreadable !== undefined) {
      this.warnUnsent(context, decision.platform, decision.unreadable);
      return 'unsent';
    }
    if (!decision.deliver) return 'none';
    if (!decision.bestEffort) {
      try {
        await this.options.delivery.deliver(decision.deliver);
        return 'sent';
      } catch (error) {
        this.warnChannelDeliveryFailed(
          context,
          decision.deliver.channelContext.platform,
          errorText(error),
        );
        throw error;
      }
    }
    try {
      const attachments = decision.closedTasks
        ? await this.closedTaskAttachments(context, decision.deliver, decision.closedTasks)
        : undefined;
      await this.options.delivery.deliver({
        ...decision.deliver,
        ...(attachments ? { attachments } : {}),
      });
      return 'sent';
    } catch (error) {
      this.warnUnsent(context, decision.platform, errorText(error));
      return 'unsent';
    }
  }

  /**
   * The deliverables of the tasks this report Turn closed that its words did not attach
   * already: the desktop shows them under the reply, so the chat receives them too. A task the
   * Turn sent back is not closed; an unreadable send target counts as a send back to all. Over
   * the reply's file bound, none go out and the reply says so.
   */
  private async closedTaskAttachments(
    context: ChannelReplyEventContext,
    reply: DeliverInput,
    closed: ClosedTasks,
  ): Promise<ChannelReplyAttachments | undefined> {
    const qq = reply.channelContext.platform === 'qq';
    if (qq && !this.options.delivery.canAttachQQTaskFiles?.(reply.channelContext)) {
      return undefined;
    }
    const attached = [
      ...new Set(
        (collectChannelResponseFromMessages(reply.messages).media ?? []).map(
          (ref) => rebaseMediaPath(ref, reply.workspaceDir).path,
        ),
      ),
    ];
    // The same file written another way (`file://`, the other slash) is still the same file.
    const taskFiles = await this.closedTaskFiles(context, closed);
    const extraFiles = taskFiles.map(({ path }) => path).filter(
      (path) => !attached.some((ref) => sameArtifactPath(ref, path)),
    );
    const attachments = await replyAttachments(extraFiles, attached.length);
    if (!qq || !taskFiles.length) return attachments;
    // Keep the workspace for explicit tags too: a file the reply already names
    // still needs to be authorized against the task that actually produced it.
    return {
      ...(attachments ?? { files: [] }),
      taskFileWorkspaces: new Map(taskFiles.map(({ path, workspaceDir }) => [path, workspaceDir])),
    };
  }

  private async closedTaskFiles(
    context: ChannelReplyEventContext,
    closed: ClosedTasks,
  ): Promise<readonly ChannelClosedTaskFile[]> {
    const read = this.options.closedTaskFiles;
    if (!read || closed.sentBack === 'all') return [];
    const sentBack = new Set(closed.sentBack);
    const taskIds = [...closed.reportedTaskIds].filter((id) => !sentBack.has(id));
    if (!taskIds.length) return [];
    try {
      const since = closed.since;
      return await read({ taskIds, ...(since !== undefined ? { since } : {}) });
    } catch (error) {
      (this.options.logger ?? imLogger).warn(
        { sessionId: context.sessionId, turnId: context.turnId, error: errorText(error) },
        'Closed task files could not be read; the reply goes without them',
      );
      return [];
    }
  }

  private warnUnsent(
    context: ChannelReplyEventContext,
    platform: string | undefined,
    error: string,
  ) {
    (this.options.logger ?? imLogger).warn(
      { sessionId: context.sessionId, turnId: context.turnId, platform, error },
      'Assignment reply could not reach its chat; it stays on the desktop',
    );
  }

  private warnChannelDeliveryFailed(
    context: ChannelReplyEventContext,
    platform: string | undefined,
    error: string,
  ) {
    (this.options.logger ?? imLogger).warn(
      { sessionId: context.sessionId, turnId: context.turnId, platform, error },
      'Channel terminal reply delivery failed; it stays on the desktop',
    );
  }

  /**
   * The reply of the first source that carries a usable address: the in-process
   * provenance, the Turn's persisted source, then the source a continuation
   * resumed. `missing` names the fields of an address that was found but cannot
   * be sent to, so the caller can say why the reply stayed on the desktop.
   */
  private async resolveOutboundReply(
    context: ChannelReplyEventContext,
  ): Promise<{ readonly outbound?: OutboundReply; readonly missing?: readonly string[] }> {
    let missing: readonly string[] | undefined;
    const pick = (source: SourceRecord) => {
      const outbound = outboundReply(source);
      if (!outbound) missing ??= incompleteReplyAddress(source);
      return outbound;
    };
    const direct = pick(context.provenance);
    if (direct) return { outbound: direct };
    try {
      const persisted = pick(
        await this.options.messages.resolveTurnSource(context.sessionId, context.turnId),
      );
      if (persisted) return { outbound: persisted };
      const continuedFromTurnId = context.provenance?.sourceContext?.continuedFromTurnId;
      if (
        context.provenance?.source === 'turn-continuation' &&
        typeof continuedFromTurnId === 'string'
      ) {
        const continued = pick(
          await this.options.messages.resolveTurnSource(context.sessionId, continuedFromTurnId),
        );
        if (continued) return { outbound: continued };
      }
    } catch {
      // An unreadable source is no address; the Turn stays on the desktop.
    }
    return missing ? { missing } : {};
  }

  private warnIncompleteAddress(context: ChannelReplyEventContext, missing: readonly string[]) {
    (this.options.logger ?? imLogger).warn(
      { sessionId: context.sessionId, turnId: context.turnId, missing: [...missing] },
      'Assignment reply address is incomplete; it stays on the desktop',
    );
  }

  private async resolveReplyChannel(
    context: ChannelReplyEventContext,
  ): Promise<ConversationChannelContext | undefined> {
    let route =
      resolveChannelRoute(context.provenance) ??
      (await this.resolvePersistedTurnChannel(context.sessionId, context.turnId));
    // A retry has a fresh Turn id and no new user message. Resolve only the
    // original input selected by continuation, not an unrelated earlier IM.
    const continuedFromTurnId = context.provenance?.sourceContext?.continuedFromTurnId;
    if (
      !route &&
      context.provenance?.source === 'turn-continuation' &&
      typeof continuedFromTurnId === 'string'
    ) {
      route = await this.resolvePersistedTurnChannel(context.sessionId, continuedFromTurnId);
    }
    return route;
  }

  /**
   * Routing from the Turn's first persisted user message. It stays readable
   * for the whole Turn, so IM ingress uses the same answer to decide whether
   * a follow-up may join the running Turn.
   */
  async resolvePersistedTurnChannel(
    sessionId: string,
    turnId: string,
  ): Promise<ConversationChannelContext | undefined> {
    const persisted = await this.options.messages.resolveTurnSource(sessionId, turnId);
    return resolveChannelRoute(persisted);
  }
}

/**
 * How a terminal runtime event ended a Turn, as the final reply reads it: its status, and for a
 * failure the error the reply carries. Undefined for any other event.
 */
export function channelTurnEnd(event: RuntimeEvent): ChannelTurnEnd | undefined {
  const status = terminalStatus(event);
  if (!status) return undefined;
  return status === 'failed' ? { status, error: terminalError(event) } : { status };
}

function terminalStatus(event: RuntimeEvent): TerminalStatus | undefined {
  if (
    event.type !== RuntimeEventType.SESSION_STATUS &&
    event.type !== RuntimeEventType.TURN_TERMINAL
  ) {
    return undefined;
  }
  if (event.payload.status === RuntimeEventStatus.COMPLETED) return 'completed';
  if (event.payload.status === RuntimeEventStatus.FAILED) return 'failed';
  return event.payload.status === RuntimeEventStatus.ABORTED ? 'aborted' : undefined;
}

function terminalError(event: RuntimeEvent): string {
  // 线上写的是平台业务码，不是 thrift 枚举；按数字比。
  const errorCode: number | undefined = event.payload.error?.code;
  if (errorCode === ACCOUNT_ON_HOLD_ERROR_CODE) {
    // 封控的兜底文案。失败事件的原文是内部英文，IM 里读不懂。
    return isChineseLocale(resolveLocalRuntimeLocale())
      ? '账号当前处于封控期，暂时无法使用该功能。'
      : "Your account is on hold and can't use this feature.";
  }
  const error = event.payload.error?.message?.trim();
  if (error) return error;
  const stopReason = event.payload.stop_reason?.message?.trim();
  return stopReason || 'Turn failed';
}

type DeliverInput = Parameters<ChannelFinalReplyObserverOptions['delivery']['deliver']>[0];

/** The tasks a report Turn reports on, whose files its reply carries if the Turn closed them. */
interface ClosedTasks {
  readonly reportedTaskIds: ReadonlySet<string>;
  /** The tasks the Turn sent work back to: not closed by it, so none of their files go out. */
  readonly sentBack: 'all' | readonly string[];
  /** When the Turn started; a task closed before it is not this Turn's result. */
  readonly since?: number;
}

/** What the rules decided for a Turn: what to send where, or nothing, and what to log. */
interface FinalReplyDecision {
  readonly deliver?: DeliverInput;
  /** A reply to a chat a Bunny Turn answers: a failed send is logged, not raised. */
  readonly bestEffort?: boolean;
  /** The reply also carries the files of the reported tasks this Turn closed. */
  readonly closedTasks?: ClosedTasks;
  readonly platform?: string;
  readonly missing?: readonly string[];
  readonly unreadable?: string;
}

/**
 * The final reply rules over a Turn's facts. A Turn's own chat gets every Turn with an assistant
 * row and every failure. A Bunny report, verdict, schedule or background-task Turn answers its
 * chat only as {@link OutboundReply} says; an aborted one, or a failure that will be retried,
 * never.
 */
function decideFinalReply(sessionId: string, facts: ChannelTurnReplyFacts): FinalReplyDecision {
  const { end, route } = facts;
  if (!route) return facts.missing ? { missing: facts.missing } : {};
  const platform = route.address.platform;
  if (facts.unreadable !== undefined) return { platform, unreadable: facts.unreadable };
  // What the rules read from the rows: kept by the end record, so that a reply decided from it
  // reads no tool call (6.1); a record written without them is read by its rows, as before (6.9).
  const rows = facts.rows ?? turnRowFacts(facts);
  const deliver = deliverInput(sessionId, route.address, facts);
  if (route.kind === 'channel') return answersOwnChat(end, rows) ? { deliver } : {};
  if (!answersBunnyChat(end, route, rows)) return {};
  return {
    deliver: { ...deliver, replyScope: route.replyScope },
    bestEffort: true,
    platform,
    ...closedTasksOf(facts, route, rows),
  };
}

/**
 * What the final reply rules read from a Turn's rows, read once when the Turn ended: an end
 * record keeps these instead of the rows' tool calls, so the outlet decides it from its record.
 */
export function turnRowFacts(facts: ChannelTurnReplyFacts): ChannelTurnRowFacts {
  const messages = facts.messages ?? [];
  return {
    answered: messages.some((message) => message.role === 'assistant'),
    files: deliversFiles(messages),
    words: hasWordsForUser(messages),
    concluded: concludesForUser(messages),
    outcome: toldUserTaskOutcome(messages, reportedTaskIdsOf(facts)),
    sentBack: sentBackList(messages),
  };
}

/** The tasks a report Turn reports on; absent for a channel Turn and a verdict wake. */
function reportedTaskIdsOf(facts: ChannelTurnReplyFacts): ReadonlySet<string> | undefined {
  return facts.route?.kind === 'outbound' ? facts.route.reportedTaskIds : undefined;
}

/**
 * The desktop hangs a closed task's deliverables under the reply that closed it; the chat gets
 * them with the same completed report reply, never as a message of their own. Platforms with
 * native creator identity (Feishu, WeChat, QQ) and claimed multi-IM channels (WeCom, DingTalk,
 * Slack) get files Bunny did not attach itself; a Telegram claim code is not that proof.
 */
function closedTasksOf(
  facts: ChannelTurnReplyFacts,
  route: Extract<ChannelReplyRoute, { kind: 'outbound' }>,
  rows: ChannelTurnRowFacts,
): Pick<FinalReplyDecision, 'closedTasks'> {
  if (facts.end.status !== 'completed' || !route.reportedTaskIds) return {};
  if (!coordinatorHasPlatformCreatorIdentity(route.address.platform as ChannelPlatform)) return {};
  const since = facts.startedAt;
  return {
    closedTasks: {
      reportedTaskIds: route.reportedTaskIds,
      sentBack: rows.sentBack,
      ...(since !== undefined ? { since } : {}),
    },
  };
}

/** A Turn's own chat gets every Turn with an assistant row and every failure. */
function answersOwnChat(end: ChannelTurnEnd, rows: ChannelTurnRowFacts) {
  return end.status === 'failed' || rows.answered;
}

/** A Bunny Turn answers its chat as {@link OutboundReply} says; never aborted or to be retried. */
function answersBunnyChat(
  end: ChannelTurnEnd,
  route: Extract<ChannelReplyRoute, { kind: 'outbound' }>,
  rows: ChannelTurnRowFacts,
): boolean {
  if (end.status === 'aborted') return false;
  if (end.status === 'failed') return !route.retriedOnFailure;
  return repliesToUser(route, rows);
}

function deliverInput(
  sessionId: string,
  channelContext: ConversationChannelContext,
  facts: ChannelTurnReplyFacts,
): DeliverInput {
  const error = facts.end.status === 'failed' ? facts.end.error : undefined;
  return {
    channelContext,
    sessionId,
    messages: facts.messages ?? [],
    ...(facts.workspaceDir !== undefined ? { workspaceDir: facts.workspaceDir } : {}),
    ...(error ? { error } : {}),
  };
}

function outboundRoute(outbound: OutboundReply): ChannelReplyRoute {
  return {
    kind: 'outbound',
    address: outbound.route,
    requiresConclusion: outbound.requiresConclusion,
    reportsTask: outbound.reportsTask,
    retriedOnFailure: outbound.retriedOnFailure,
    ...(outbound.reportedTaskIds ? { reportedTaskIds: outbound.reportedTaskIds } : {}),
    replyScope: outbound.replyScope,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A completed Turn's reply goes out only when it says what its kind of Turn must. */
function repliesToUser(
  outbound: Pick<OutboundReply, 'requiresConclusion' | 'reportsTask' | 'reportedTaskIds'>,
  rows: ChannelTurnRowFacts,
): boolean {
  if (rows.files) return true;
  if (!outbound.requiresConclusion) return rows.words;
  if (rows.concluded) return true;
  return outbound.reportsTask && rows.outcome;
}

/**
 * A task report or verdict Turn that told the user where the task stands without
 * recording a conclusion. Bunny tells the user about a blocked, failed or unverifiable
 * task only through send_to_user (its prompt's <results>), with no assignment_summary
 * and no ask_user; those words are the task's outcome for the chat that asked for it,
 * which otherwise heard nothing until the user wrote there again. A Turn that sent the
 * work back to a reported task stays on the desktop: that task's next report answers the
 * chat. A send to another task does not: a fix task created in this Turn, or one created
 * earlier, never reports on the reported task, which closes when this Turn ends
 *.
 */
function toldUserTaskOutcome(
  messages: readonly ConversationCommittedMessage[],
  reportedTaskIds: ReadonlySet<string> | undefined,
): boolean {
  const sentBack = messages.some((message) =>
    message.toolCalls?.some(
      (call) =>
        call.tool_name === SEND_BACK_TOOL && sendsBackTo(call.tool_call_args, reportedTaskIds),
    ),
  );
  if (sentBack || !messages.some(isSendToUserDelivery)) return false;
  return hasWordsForUser(messages);
}

/**
 * Whether an `assignment_send` went to a reported task. Without the reported tasks (a verdict
 * wake) or a readable target, it counts as a send back, the rule before targets were read.
 */
function sendsBackTo(
  args: string | undefined,
  reportedTaskIds: ReadonlySet<string> | undefined,
): boolean {
  if (!reportedTaskIds) return true;
  const target = sendTarget(args);
  return target === undefined || reportedTaskIds.has(target);
}

/** The same, as an end record keeps it: a list, or `all`. */
function sentBackList(messages: readonly ConversationCommittedMessage[]): 'all' | string[] {
  const tasks = sentBackTasks(messages);
  return tasks === 'all' ? 'all' : [...tasks];
}

/** The tasks this Turn sent work back to; `all` when a send names no readable task. */
function sentBackTasks(messages: readonly ConversationCommittedMessage[]): Set<string> | 'all' {
  const targets = new Set<string>();
  for (const message of messages)
    for (const call of message.toolCalls ?? []) {
      if (call.tool_name !== SEND_BACK_TOOL) continue;
      const target = sendTarget(call.tool_call_args);
      if (target === undefined) return 'all';
      targets.add(target);
    }
  return targets;
}

/** When the Turn's first recorded message was written. */
function turnStartedAt(messages: readonly DisplayMessageRecord[]): number | undefined {
  const times = messages
    .map((message) => message.created_at ?? message.timestamp)
    .filter((time): time is number => typeof time === 'number' && Number.isFinite(time));
  return times.length ? Math.min(...times) : undefined;
}

/**
 * The closed tasks' files the reply carries: the ones that still exist, when they and the
 * files the reply attached itself fit the reply's bound; otherwise none, and a note saying so.
 */
async function replyAttachments(
  files: readonly string[],
  attachedCount: number,
): Promise<ChannelReplyAttachments | undefined> {
  const sizes = await Promise.all(files.map(fileBytes));
  const present = files.filter((_, index) => sizes[index] !== undefined);
  if (!present.length) return undefined;
  const tooLarge = sizes.some((bytes) => (bytes ?? 0) > MAX_REPLY_FILE_MB * 1024 * 1024);
  if (!tooLarge && attachedCount + present.length <= MAX_REPLY_FILES) return { files: present };
  return { files: [], note: withheldFilesNote(present.length) };
}

async function fileBytes(path: string): Promise<number | undefined> {
  try {
    const stats = await stat(path);
    return stats.isFile() ? stats.size : undefined;
  } catch {
    return undefined;
  }
}

function withheldFilesNote(count: number): string {
  return isChineseLocale(resolveLocalRuntimeLocale())
    ? `本次结案的 ${count} 个交付文件超出聊天附件上限（每条最多 ${MAX_REPLY_FILES} 个、单个不超过 ${MAX_REPLY_FILE_MB} MB），没有随消息发送，请在桌面端查看。`
    : `The ${count} deliverable files of the closed tasks exceed the chat attachment limit (at most ${MAX_REPLY_FILES} files, ${MAX_REPLY_FILE_MB} MB each) and were not sent; open them on the desktop.`;
}

function sendTarget(args: string | undefined): string | undefined {
  if (!args) return undefined;
  try {
    const target = readField(JSON.parse(args) as unknown, 'session_id');
    return typeof target === 'string' && target.trim() ? target.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** A display row the send_to_user projection wrote from words Bunny delivered. */
function isSendToUserDelivery(message: ConversationCommittedMessage): boolean {
  return message.raw?.msg_content_source === 'send_to_user' && Boolean(message.text?.trim());
}

/**
 * Files Bunny sent are the user's result, whatever woke the Turn. Bunny calls no
 * conclusion tool for a background notice, such as a video that finished after its
 * task closed, and a review it passes without one closes the task when the Turn ends;
 * without this the files and their words stayed on the desktop. Reads the files the
 * reply would carry, so it agrees with what the chat receives.
 */
function deliversFiles(messages: readonly ConversationCommittedMessage[]): boolean {
  return (collectChannelResponseFromMessages(messages).media?.length ?? 0) > 0;
}

/** The Turn recorded a conclusion or asked the user, and has words for them. */
function concludesForUser(messages: readonly ConversationCommittedMessage[]): boolean {
  const used = messages.some((message) =>
    message.toolCalls?.some((call) => ASSIGNMENT_REPLY_TOOLS.has(call.tool_name)),
  );
  if (!used) return false;
  return hasWordsForUser(messages);
}

/** The final reply has text, and it is not Bunny saying it has nothing to report. */
function hasWordsForUser(messages: readonly ConversationCommittedMessage[]): boolean {
  const reply = finalReplyText(messages);
  return reply !== '' && !NOTHING_TO_SAY.has(reply);
}

/** What the channel collector sends in result mode: the assistant text after the last tool call. */
function finalReplyText(messages: readonly ConversationCommittedMessage[]): string {
  let body = '';
  let afterTool = false;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'system') continue;
    if (isTurnLifecycleMessageKind(message.kind)) continue;
    if (message.raw?.msg_content_source === 'system_error') continue;
    if (message.toolCalls?.length) afterTool = true;
    if (!message.text) continue;
    if (afterTool) {
      body = '';
      afterTool = false;
    }
    body += message.text;
  }
  return body.trim();
}

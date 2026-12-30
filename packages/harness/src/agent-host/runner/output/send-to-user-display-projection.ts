import { toNavigationPlainText } from '@mavis/shared/navigation-text';
import type { AgentHostSteeringMessage, LocalTurnExecutionInput } from '../contracts.js';
import type { AgentHostExecutionRequest } from '../../preparation/contracts.js';
import {
  isUserSourcedWakeReason,
  resolveInputWakeReason,
  resolveTurnWakeReasons,
} from '../../preparation/turn-wake-reasons.js';

import { bunnyReplyCompanionId, type BunnyReplyOrigin } from '@mavis/shared/agent-coordination';
import type { PiAfterLlmCallHook, PiEventWriter } from '@mavis/agent-core/pi-turn-runner';
import { isOutputLimitCutOffResponse } from '../../execution/model-hooks/output-limit-cut-off.js';
import {
  MsgType,
  Role,
  RespDataType,
  ToolCallStatus,
  type AgentMessage,
  type AgentMessageChunk,
  type RespData,
  type ToolCall,
} from '@mavis/agent-core/protocol/agent-message';
import {
  PLAIN_TEXT_ENDING_FOLLOW_UP,
  emptyEndingFollowUp,
  plainTextEndingFollowUpAfterDelivery,
  readSendToUserDelivery,
  SEND_TO_USER_TOOL_NAME,
  TEXT_BEFORE_SEND_TO_USER_RETRY,
  type SendToUserDelivery,
} from '@mavis/agent-tools/send-to-user';
import { RuntimeEventType, type IRuntimeEvent } from '@mavis/protocol';

import { sendToUserCalls, type SendToUserCallFact } from './send-to-user-call-ledger.js';

const DELIVERY_SEPARATOR = '\n\n';
const deliveryBoundaries = new WeakSet<IRuntimeEvent>();

/**
 * A projected chunk that carries delivered send_to_user text. It replaced a tool-call
 * frame, which the output-safety writer treated as a phase boundary, so the writer
 * settles its content window at once instead of holding a short message behind it.
 */
export function isSendToUserDeliveryBoundary(event: IRuntimeEvent): boolean {
  return deliveryBoundaries.has(event);
}

/** Only turns whose top-level tools include send_to_user need the projection. */
export function hasSendToUserTool(
  tools: readonly { readonly def: { readonly name: string } }[] | undefined,
): boolean {
  return tools?.some(({ def }) => def.name === SEND_TO_USER_TOOL_NAME) ?? false;
}

/** The display projection shows a send_to_user call at its start, unless it would not deliver. */
export function showsSendToUserText(toolName: string, args: unknown): boolean {
  if (toolName !== SEND_TO_USER_TOOL_NAME) return false;
  return readSendToUserDelivery(args) !== undefined;
}

/**
 * True when a projected event settles assistant text the user sees in the
 * conversation: ordinary assistant text or delivered send_to_user content. An
 * empty send_to_user that failed carries no text after projection. Runtime
 * warnings and runtime-written error fallbacks are not the assistant's words.
 */
export function hasVisibleAssistantText(event: IRuntimeEvent): boolean {
  if (event.type !== RuntimeEventType.STREAM_RESP) return false;
  const response = parseStreamResp(event);
  if (response?.type !== RespDataType.AgentMessage) return false;
  const message = response.agent_message;
  return (
    message !== undefined &&
    message.role !== Role.User &&
    message.msg_type !== MsgType.SystemEvent &&
    message.msg_content_source !== 'system_error' &&
    message.kind === undefined &&
    (message.msg_content?.trim().length ?? 0) > 0
  );
}

/** How far one projected event has moved the assistant's reply toward the user. */
export type AssistantReplyProgress = 'content' | 'visible_text';

/**
 * Classifies a projected stream event of the assistant's own reply.
 *
 * `content`: the model streamed something (text, thinking, a tool call, or a
 * send_to_user frame the projection emptied). `visible_text`: non-empty
 * assistant text the user sees, streamed or settled, including delivered
 * send_to_user content. User echoes, runtime notices, classified chunks
 * (`kind`) and runtime-written error fallbacks are neither.
 */
export function assistantReplyProgress(event: IRuntimeEvent): AssistantReplyProgress | undefined {
  if (event.type !== RuntimeEventType.STREAM_RESP) return undefined;
  const response = parseStreamResp(event);
  if (response?.type === RespDataType.AgentMessageChunk) {
    return chunkReplyProgress(response.agent_message_chunk);
  }
  if (response?.type !== RespDataType.AgentMessage) return undefined;
  if (!isAssistantReplyMessage(response.agent_message)) return undefined;
  return hasVisibleAssistantText(event) ? 'visible_text' : 'content';
}

function chunkReplyProgress(
  chunk: AgentMessageChunk | undefined,
): AssistantReplyProgress | undefined {
  if (!chunk || chunk.role === Role.User || chunk.kind !== undefined) return undefined;
  return (chunk.msg_content?.trim().length ?? 0) > 0 ? 'visible_text' : 'content';
}

function isAssistantReplyMessage(message: AgentMessage | undefined): boolean {
  return (
    message !== undefined &&
    message.role !== Role.User &&
    message.kind === undefined &&
    message.msg_type !== MsgType.SystemEvent &&
    message.msg_content_source !== 'system_error'
  );
}

/**
 * Display projection for Bunny's send_to_user: every display consumer downstream sees
 * delivered send_to_user content as ordinary assistant text instead of a tool row, and
 * nothing else the model wrote. Text the model wrote without the tool is never shown,
 * wherever it stands in the Turn (ADR bunny-reply-delivery). Canonical Pi history is
 * written elsewhere and keeps the real text, tool call and result. Events are rewritten
 * in place, never dropped, so runtime_seq stays contiguous.
 */
export class SendToUserDisplayProjectionWriter implements PiEventWriter {
  private readonly batchedMessages = new Set<string>();
  private readonly streamedMessageIds = new Set<string>();

  constructor(
    private readonly inner: PiEventWriter,
    private readonly replyOrigin?: () => BunnyReplyOrigin | undefined,
  ) {}

  private readonly replyOrigins = new Map<string, BunnyReplyOrigin | undefined>();

  private replyFields(id: string, quoteQuestion = false) {
    if (!this.replyOrigins.has(id)) {
      const source = this.replyOrigin?.();
      this.replyOrigins.set(id, source && { ...source, quoteQuestion });
    }
    const origin = this.replyOrigins.get(id);
    return origin ? { origin, parent_msg_id: origin.messageId } : {};
  }

  pushRuntime(event: IRuntimeEvent): void | Promise<void> {
    const projected = this.project(event);
    return Array.isArray(projected)
      ? this.inner.appendEvents(projected)
      : this.inner.pushRuntime(projected);
  }

  appendEvents(events: IRuntimeEvent[]): void | Promise<void> {
    return this.inner.appendEvents(events.flatMap((event) => this.project(event)));
  }

  private project(event: IRuntimeEvent): IRuntimeEvent | IRuntimeEvent[] {
    if (event.type !== RuntimeEventType.STREAM_RESP) return event;
    const response = parseStreamResp(event);
    if (response?.type === RespDataType.AgentMessageChunk && response.agent_message_chunk) {
      return this.projectChunk(event, response.agent_message_chunk);
    }
    if (response?.type === RespDataType.AgentMessage && response.agent_message) {
      return this.projectSettled(event, response.agent_message);
    }
    return event;
  }

  private projectSettled(
    event: IRuntimeEvent,
    message: AgentMessage,
  ): IRuntimeEvent | IRuntimeEvent[] {
    if (!isAssistantReplyMessage(message)) return event;
    const shown = deliveredContents(
      message.tool_calls ?? [],
      (call) => call.tool_call_status !== ToolCallStatus.Failed,
    );
    const { primary, rest } = splitDeliveryRows(shown.map(({ delivery }) => delivery));
    noteCalls(event, callFacts(shown, message.msg_id));
    const first = projectMessage(
      event,
      primary.length
        ? { ...message, ...this.replyFields(message.msg_id, primary[0]?.quoteQuestion) }
        : message,
      primary,
    );
    if (!rest.length) return first;
    // Companion display rows share the source turn. Only the original Pi frame owns its
    // runtime_seq. The stable row and event IDs also make a replay idempotent.
    return [
      first,
      ...rest.map((content, i) => {
        const source = { ...event, event_id: bunnyReplyCompanionId(event.event_id, i + 1) };
        delete source.runtime_seq;
        const id = bunnyReplyCompanionId(message.msg_id, i + 1);
        const fields = this.replyFields(message.msg_id);
        return withStreamResp(source, {
          type: RespDataType.AgentMessage,
          agent_message: {
            msg_id: id,
            turn_id: message.turn_id,
            timestamp: message.timestamp,
            role: Role.Assistant,
            msg_type: MsgType.AgentContent,
            msg_content: content,
            msg_content_source: 'send_to_user',
            ...fields,
            ...(fields.origin ? { origin: { ...fields.origin, quoteQuestion: false } } : {}),
          },
        });
      }),
    ];
  }

  private projectChunk(event: IRuntimeEvent, chunk: AgentMessageChunk): IRuntimeEvent {
    if (chunk.role === Role.User || chunk.kind !== undefined) return event;
    const calls = chunk.tool_calls ?? [];
    if (!calls.some(isSendToUserCall)) {
      if (!chunk.msg_content) return event;
      const projected = { ...chunk };
      delete projected.msg_content;
      return withStreamResp(event, {
        type: RespDataType.AgentMessageChunk,
        agent_message_chunk: projected,
      });
    }
    const shown = deliveredContents(
      calls,
      (call) => call.tool_call_status === ToolCallStatus.Start,
    );
    const delivered = shown.map(({ delivery }) => delivery);
    const projected: AgentMessageChunk = { ...chunk };
    const kept = calls.filter((call) => !isSendToUserCall(call));
    if (kept.length > 0) projected.tool_calls = kept;
    else delete projected.tool_calls;
    delete projected.msg_content;
    if (delivered.length) {
      Object.assign(projected, this.replyFields(chunk.msg_id, delivered[0]?.quoteQuestion));
    }
    const text = this.appendDelivered(chunk, delivered);
    if (text) projected.msg_content = text;
    const next = withStreamResp(event, {
      type: RespDataType.AgentMessageChunk,
      agent_message_chunk: projected,
    });
    if (delivered.length > 0) deliveryBoundaries.add(next);
    noteChunkCalls(next, chunk.msg_id, shown, text !== '');
    return next;
  }

  private appendDelivered(chunk: AgentMessageChunk, delivered: readonly Delivery[]): string {
    if (!delivered.length || this.batchedMessages.has(chunk.msg_id)) return '';
    const { primary, rest } = splitDeliveryRows(
      delivered,
      this.streamedMessageIds.has(chunk.msg_id),
    );
    if (rest.length || delivered.some((part) => part.messages))
      this.batchedMessages.add(chunk.msg_id);
    const prefix = this.streamedMessageIds.has(chunk.msg_id) ? DELIVERY_SEPARATOR : '';
    this.streamedMessageIds.add(chunk.msg_id);
    return primary.length
      ? prefix + primary.map((part) => part.content).join(DELIVERY_SEPARATOR)
      : '';
  }
}

function projectMessage(
  event: IRuntimeEvent,
  message: AgentMessage,
  delivered: readonly Delivery[],
): IRuntimeEvent {
  const calls = message.tool_calls ?? [];
  if (!message.msg_content && !calls.some(isSendToUserCall)) return event;
  const projected: AgentMessage = { ...message };
  const kept = calls.filter((call) => !isSendToUserCall(call));
  if (kept.length > 0) {
    projected.tool_calls = kept;
  } else {
    delete projected.tool_calls;
    projected.msg_type = MsgType.AgentContent;
  }
  if (delivered.length) {
    projected.msg_content_source = 'send_to_user';
    projected.msg_content = delivered.map((part) => part.content).join(DELIVERY_SEPARATOR);
  } else delete projected.msg_content;
  return withStreamResp(event, { type: RespDataType.AgentMessage, agent_message: projected });
}

/** Top-level calls only; a run_code child named send_to_user is refused by PTC policy. */
function isSendToUserCall(call: ToolCall): boolean {
  return call.tool_name === SEND_TO_USER_TOOL_NAME && !call.parent_tool_call_id;
}

type Delivery = SendToUserDelivery;

/** A delivering send_to_user call and what it delivers. */
interface ShownCall {
  readonly call: ToolCall;
  readonly delivery: Delivery;
}

/** Notes, under the projected event, the calls whose text it shows (spec 6.1). */
function noteCalls(event: IRuntimeEvent, facts: readonly SendToUserCallFact[]): void {
  if (facts.length && event.session_id)
    sendToUserCalls.note(event.session_id, event.event_id, facts);
}

/** A call is shown by the chunk that carries its text; a batched one by the settled message. */
function noteChunkCalls(
  event: IRuntimeEvent,
  messageId: string,
  shown: readonly ShownCall[],
  showsText: boolean,
): void {
  if (showsText) noteCalls(event, callFacts(shown, messageId));
}

/** The shown calls that carry an ID, each with every message it delivers. */
function callFacts(shown: readonly ShownCall[], messageId: string): SendToUserCallFact[] {
  return shown.flatMap(({ call, delivery }) =>
    call.tool_call_id
      ? [
          {
            toolCallId: call.tool_call_id,
            messageId,
            messages: delivery.messages ?? [delivery.content],
          },
        ]
      : [],
  );
}

function splitDeliveryRows(deliveries: readonly Delivery[], hasPrimary = false) {
  const primary: Delivery[] = [];
  const rest: string[] = [];
  let sawArray = false;
  for (const delivery of deliveries) {
    if (sawArray) {
      rest.push(...(delivery.messages ?? [delivery.content]));
    } else if (delivery.messages && (hasPrimary || primary.length)) {
      rest.push(...delivery.messages);
    } else if (delivery.messages && delivery.messages.length > 1) {
      primary.push({ ...delivery, content: delivery.messages[0]! });
      rest.push(...delivery.messages.slice(1));
    } else {
      primary.push(delivery);
    }
    if (delivery.messages) sawArray = true;
  }
  return { primary, rest };
}

/** The delivering send_to_user calls among `calls` that `include` takes, in order. */
function deliveredContents(
  calls: readonly ToolCall[],
  include: (call: ToolCall) => boolean,
): ShownCall[] {
  return calls.flatMap((call) => {
    if (!isSendToUserCall(call) || !include(call)) return [];
    const delivery = readDelivery(call.tool_call_args);
    return delivery ? [{ call, delivery }] : [];
  });
}

function readDelivery(rawArgs: string | undefined): Delivery | undefined {
  if (!rawArgs) return undefined;
  try {
    return readSendToUserDelivery(JSON.parse(rawArgs));
  } catch {
    return undefined;
  }
}

function parseStreamResp(event: IRuntimeEvent): RespData | undefined {
  const raw = event.payload?.stream_resp;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as RespData;
  } catch {
    return undefined;
  }
}

function withStreamResp(event: IRuntimeEvent, response: RespData): IRuntimeEvent {
  return {
    ...event,
    payload: { ...event.payload, stream_resp: JSON.stringify(response) },
  } as IRuntimeEvent;
}

export type ReadBunnyReplyOrigin = () => BunnyReplyOrigin | undefined;

function bunnyReplyOrigin(
  request: Pick<
    AgentHostExecutionRequest,
    'input' | 'provenance' | 'userMessageId' | 'genuineUserQueryText'
  >,
): BunnyReplyOrigin | undefined {
  if (
    !request.userMessageId ||
    !isUserSourcedWakeReason(
      resolveInputWakeReason({
        provenance: request.provenance,
        origin: request.input.origin,
      }),
    )
  )
    return undefined;
  const text = toNavigationPlainText(request.genuineUserQueryText).slice(0, 240);
  const files = (request.input.attachments ?? []).slice(0, 12).map((file) => {
    const path = file.desktopPath || file.filePath || '';
    return {
      name: file.fileName ?? '',
      mime: file.mimeType || (file.type === 'image' ? 'image/unknown' : ''),
      path: /^(?:blob|data):/i.test(path) ? '' : path,
      ...(file.assetId && { assetId: file.assetId }),
    };
  });
  if (!text && !files.length) return undefined;
  return { kind: 'bunny-reply', messageId: request.userMessageId, text, files };
}

export function createBunnyReplyOriginTracker(
  request: AgentHostExecutionRequest,
  enabled: boolean,
) {
  if (!enabled) return undefined;
  const members = request.immediateSendBatch?.members;
  const initial = members?.[0] ?? request;
  let origin =
    (members?.length ?? 0) < 2 && !request.input?.queuedMessages?.length
      ? bunnyReplyOrigin(initial)
      : undefined;
  return {
    current: () => origin,
    accept(item: AgentHostSteeringMessage | undefined) {
      origin =
        item && !item.delivery?.hideUserMessage
          ? bunnyReplyOrigin({ ...item, input: item.message })
          : undefined;
    },
  };
}

const PLAIN_TEXT_ENDING_FOLLOW_UP_REASON = 'plain_text_ending';
const TEXT_BEFORE_SEND_TO_USER_REASON = 'text_before_send_to_user';
const SILENT_ENDING_RETRY = {
  type: 'retry',
  reason: 'silent_ending_before_reply',
  prompt:
    '<system-reminder>Your latest user input has not received a reply. The attempted ending did not run. Send a visible reply with send_to_user and non-empty content before ending. Finish any pending work after sending the reply.</system-reminder>',
} as const;
const MISSING_USER_REPLY = { type: 'fail', reason: 'Bunny did not send a reply.' } as const;

type ReplyContent = Parameters<PiAfterLlmCallHook>[0]['message']['content'];

export interface SendToUserReplyGuard {
  readonly afterLlmCall: PiAfterLlmCallHook;
  /** A user message or questionnaire answer steered into the Turn counts as user input. */
  recordConsumedSteering(message: AgentHostSteeringMessage): void;
}

/**
 * Bunny's main conversation shows only what `send_to_user` delivered (ADR
 * bunny-reply-delivery). In a Turn that took in user input, the guard catches
 * replies whose text the user never sees:
 *
 * - Text together with other tool calls before the Turn delivered anything: the
 *   response is discarded before its tools run and the model is told to open
 *   with send_to_user, so the user hears from Bunny before the work starts.
 * - A final reply of plain text and no tool call: the reply is kept and the
 *   model is asked once more to deliver what the user needs and to finish what
 *   the Turn left undone. Once the Turn has delivered something, the question
 *   says how many messages the user already saw, so a closing remark on them can
 *   end silently via send_to_user({ end_turn: true }) without content instead of
 *   being sent again.
 *
 * Before the latest user input receives a reply, an explicit silent ending is
 * discarded before its tools run. An ending without a delivery after the
 * reminder is a failure. Purely system-woken Turns can end silently.
 */
export function createSendToUserReplyGuard(
  input: Pick<LocalTurnExecutionInput, 'request'>,
  repliesThroughSendToUser: boolean,
  bunnyMainConversation: boolean,
): SendToUserReplyGuard | undefined {
  if (!repliesThroughSendToUser || !bunnyMainConversation) return undefined;
  let tookUserInput = resolveTurnWakeReasons(input.request).some(isUserSourcedWakeReason);
  let asked = false;
  let retriedTextBeforeSend = false;
  // This Turn's send_to_user calls with content to show. A later hook may still reject
  // the response that carries one, so a call counts only once its tool result is in
  // the transcript.
  const sendCalls = new Map<string, number>();

  function checkToolCalls(content: ReplyContent, delivered: number, sendsReply: boolean) {
    if (delivered === 0 && !sendsReply && requestsSilentEnd(content)) {
      if (asked) return MISSING_USER_REPLY;
      asked = true;
      return SILENT_ENDING_RETRY;
    }
    if (
      retriedTextBeforeSend ||
      delivered > 0 ||
      !joinedText(content) ||
      hasSendToUserCall(content)
    ) {
      return undefined;
    }
    retriedTextBeforeSend = true;
    return {
      type: 'retry',
      reason: TEXT_BEFORE_SEND_TO_USER_REASON,
      prompt: TEXT_BEFORE_SEND_TO_USER_RETRY,
    } as const;
  }

  return {
    afterLlmCall: ({ message, messages }) => {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined;
      const sendsReply = recordSendCalls(sendCalls, message.content);
      // Reasoning the output limit cut off is not an ending: output-limit recovery continues it.
      if (isOutputLimitCutOffResponse(message)) return undefined;
      if (!tookUserInput) return undefined;
      const delivered = countDeliveredSendCalls(messages, sendCalls);
      if (hasToolCallBlock(message.content)) {
        return checkToolCalls(message.content, delivered, sendsReply);
      }
      if (asked) return delivered === 0 ? MISSING_USER_REPLY : undefined;
      asked = true;
      return {
        type: 'followUp',
        reason: PLAIN_TEXT_ENDING_FOLLOW_UP_REASON,
        prompt: endingFollowUpPrompt(joinedText(message.content), delivered),
      };
    },
    recordConsumedSteering: (item) => {
      const reason = resolveInputWakeReason({
        provenance: item.provenance,
        origin: item.message.origin,
      });
      if (!isUserSourcedWakeReason(reason)) return;
      tookUserInput = true;
      asked = false;
      retriedTextBeforeSend = false;
      sendCalls.clear();
    },
  };
}

function requestsSilentEnd(content: ReplyContent): boolean {
  return content.some((block) => {
    if (block.type !== 'toolCall') return false;
    const rawEndTurn = block.arguments?.end_turn;
    const endTurn = typeof rawEndTurn === 'string' ? rawEndTurn.toLowerCase() : rawEndTurn;
    // Pi's TypeBox conversion accepts boolean true, any case of "true", and 1 or "1".
    if (endTurn !== true && endTurn !== 'true' && endTurn !== '1' && endTurn !== 1) return false;
    return (
      block.name === 'bunny_task_space_context_write' ||
      (block.name === SEND_TO_USER_TOOL_NAME && block.arguments.content === undefined)
    );
  });
}

function recordSendCalls(
  sendCalls: Map<string, number>,
  content: readonly { type: string; id?: string; name?: string; arguments?: unknown }[],
): boolean {
  let sendsReply = false;
  for (const block of content) {
    if (block.type !== 'toolCall' || !block.id || block.name !== SEND_TO_USER_TOOL_NAME) continue;
    const delivery = readSendToUserDelivery(block.arguments);
    if (!delivery) continue;
    sendCalls.set(block.id, delivery.messages?.length ?? 1);
    sendsReply = true;
  }
  return sendsReply;
}

function hasToolCallBlock(content: readonly { type: string }[]): boolean {
  return content.some((block) => block.type === 'toolCall');
}

function hasSendToUserCall(content: readonly { type: string; name?: string }[]): boolean {
  return content.some(
    (block) => block.type === 'toolCall' && block.name === SEND_TO_USER_TOOL_NAME,
  );
}

function joinedText(content: readonly { type: string; text?: string }[]): string {
  return content
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('')
    .trim();
}

function countDeliveredSendCalls(
  messages: readonly { role: string; toolCallId?: string; isError?: boolean }[],
  sendCalls: ReadonlyMap<string, number>,
): number {
  return messages.reduce(
    (count, item) =>
      count +
      (item.role === 'toolResult' && item.toolCallId && !item.isError
        ? (sendCalls.get(item.toolCallId) ?? 0)
        : 0),
    0,
  );
}

function endingFollowUpPrompt(text: string, delivered: number): string {
  if (!text) return emptyEndingFollowUp(delivered);
  return delivered ? plainTextEndingFollowUpAfterDelivery(delivered) : PLAIN_TEXT_ENDING_FOLLOW_UP;
}

/** The Turn's after_llm_call hooks, with the reply guard last when the Turn has one. */
export function withSendToUserReplyGuard(
  hooks: readonly PiAfterLlmCallHook[],
  guard: SendToUserReplyGuard | undefined,
): readonly PiAfterLlmCallHook[] {
  return guard ? [...hooks, guard.afterLlmCall] : hooks;
}

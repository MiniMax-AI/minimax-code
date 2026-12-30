import type { PiEventWriter } from '@mavis/agent-core/pi-turn-runner';
import {
  MsgType,
  RespDataType,
  ToolCallStatus,
  type AgentMessage,
  type RespData,
  type ToolCall,
} from '@mavis/agent-core/protocol/agent-message';
import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { RuntimeEventStatus, RuntimeEventType, type IRuntimeEvent } from '@mavis/protocol';

export interface GatewayOutputOptions {
  /** Set only by the host's final authorized PTC catalog. */
  readonly ptcEnabled?: boolean;
  /** Monotonic clock for microtask slice accounting; defaults to `performance.now`. */
  readonly nowMs?: () => number;
  /** Macrotask yield primitive; defaults to `setImmediate`. */
  readonly yieldToLoop?: () => Promise<void>;
}

/**
 * 网关模式下本轮的事件出口：Pi 的帧按产生顺序原样下发（内容审核在模型网关完成，客户端不缓冲送审）。
 * 本地送审模式用的是 `output/output-safety-event-writer.ts`。
 * 它另外记下每条 assistant 消息已经显示出去的文本和消息 id：用户中止时据此落库已显示的部分，
 * 网关打回某条回复时据此判断这条消息有没有显示过、需不需要撤回。
 * `block()` 之后的帧（包括 Pi 的终态帧）全部丢弃，由 runner 按打回结果收尾。
 */
export class GatewayOutputEventWriter implements PiEventWriter {
  blocked = false;

  private readonly deliveryLane = new KeyedOperationLane<'delivery'>();
  private displayedThinking = '';
  private displayedContent = '';
  private displayedMsgId: string | undefined;
  private readonly messageIds = new Set<string>();
  /** 下发过帧、随后又从界面撤掉的消息（被打回或被抢占作废）。 */
  private readonly withdrawnMessageIds = new Set<string>();
  private readonly discardedMessageIds = new Set<string>();
  private deliveryTail: Promise<void> = Promise.resolve();
  private deliveryFailure: { readonly error: unknown } | undefined;
  private readonly ptcParentIds = new Set<string>();
  private ptcChildObserved = false;
  private sliceStartedAtMs: number | undefined;
  private sliceEvents = 0;
  private sliceResetScheduled = false;
  private readonly nowMs: () => number;
  private readonly yieldToLoop: () => Promise<void>;

  constructor(
    private readonly inner: PiEventWriter,
    private readonly options: GatewayOutputOptions = {},
  ) {
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.yieldToLoop = options.yieldToLoop ?? yieldToEventLoop;
  }

  /** 最近一条 assistant 消息已经显示出去的内容（用户中止时落库用）。 */
  getApprovedPartial(): {
    readonly thinking: string;
    readonly content: string;
    readonly msgId: string | undefined;
  } {
    return {
      thinking: this.displayedThinking,
      content: this.displayedContent,
      msgId: this.displayedMsgId,
    };
  }

  /** 本轮已经下发过帧的 assistant 消息 id。 */
  getAttemptMessageIds(): readonly string[] {
    return [...this.messageIds];
  }

  /** 这条消息有没有任何帧下发过；网关在上游返回前就打回时，消息 id 不会出现在任何帧里。 */
  hasMessage(messageId: string): boolean {
    return this.messageIds.has(messageId);
  }

  /**
   * 被打回的消息不再算“已显示的部分”，用户随后中止时不能把它落库；也不再算本轮保留下来的内容。
   * 它的 id 仍留在本轮消息里，整轮撤回时一起撤。
   */
  forgetMessage(messageId: string): void {
    this.withdrawnMessageIds.add(messageId);
    if (this.displayedMsgId !== messageId) return;
    this.displayedMsgId = undefined;
    this.displayedThinking = '';
    this.displayedContent = '';
  }

  /**
   * 被抢占的回复作废：之后再到的这条消息的帧一律丢掉，也不再算已显示的部分。已经下发的帧不在这里撤，
   * 撤回事件由调用方经同一个队列另发。
   */
  discardPendingMessage(messageId: string): void {
    if (!messageId || this.discardedMessageIds.has(messageId)) return;
    this.discardedMessageIds.add(messageId);
    this.forgetMessage(messageId);
  }

  /** 除了这一条，本轮还有没有下发过帧、又没被撤掉的消息（工具调用、之前的回复）。 */
  hasKeptMessageOtherThan(messageId: string): boolean {
    for (const id of this.messageIds) {
      if (id !== messageId && !this.withdrawnMessageIds.has(id)) return true;
    }
    return false;
  }

  hasPtcChildCalls(): boolean {
    return this.ptcChildObserved;
  }

  async pushRuntime(event: IRuntimeEvent): Promise<void> {
    await this.deliveryLane.run('delivery', () => this.deliverRuntime(event));
    await this.drain();
  }

  async appendEvents(events: IRuntimeEvent[]): Promise<void> {
    for (const event of events) {
      await this.pushRuntime(event);
      await this.maybeYieldToEventLoop();
    }
  }

  private async maybeYieldToEventLoop(): Promise<void> {
    const now = this.nowMs();
    if (this.sliceStartedAtMs === undefined) {
      this.sliceStartedAtMs = now;
      this.sliceEvents = 0;
      this.scheduleSliceReset();
    }
    this.sliceEvents += 1;
    // Coalesce microtask bursts within an 8ms slice (capped at 64 events for subscriber
    // ring backpressure) so heavy TUI frames cannot stall message_end on every single delta.
    if (this.sliceEvents >= 64 || now - this.sliceStartedAtMs >= 8) {
      this.sliceStartedAtMs = undefined;
      this.sliceEvents = 0;
      await this.yieldToLoop();
    }
  }

  private scheduleSliceReset(): void {
    if (this.sliceResetScheduled) return;
    this.sliceResetScheduled = true;
    const handle = setImmediate(() => {
      this.sliceResetScheduled = false;
      this.sliceStartedAtMs = undefined;
      this.sliceEvents = 0;
    });
    handle.unref?.();
  }

  async drain(): Promise<void> {
    await this.deliveryTail;
    if (this.deliveryFailure) throw this.deliveryFailure.error;
  }

  block(): void {
    this.blocked = true;
  }

  private async deliverRuntime(event: IRuntimeEvent): Promise<void> {
    const ptc = this.ptcLifecycleChunk(event);
    if (ptc) {
      await this.deliverPtcLifecycle(event, ptc);
      return;
    }
    if (this.blocked || this.isDiscardedMessageEvent(event)) return;
    this.recordDisplayed(event);
    this.scheduleDelivery(() =>
      isTerminalEvent(event) ? this.inner.pushRuntime(event) : this.inner.appendEvents([event]),
    );
  }

  private isDiscardedMessageEvent(event: IRuntimeEvent): boolean {
    if (this.discardedMessageIds.size === 0 || event.type !== RuntimeEventType.STREAM_RESP) {
      return false;
    }
    const messageId = responseMessageId(parseStreamResp(event));
    return messageId !== undefined && this.discardedMessageIds.has(messageId);
  }

  private ptcLifecycleChunk(
    event: IRuntimeEvent,
  ): NonNullable<RespData['agent_message_chunk']> | undefined {
    if (this.options.ptcEnabled !== true || event.type !== RuntimeEventType.STREAM_RESP)
      return undefined;
    const response = parseStreamResp(event);
    const chunk =
      response?.type === RespDataType.AgentMessageChunk ? response.agent_message_chunk : undefined;
    return chunk?.tool_calls?.some(isPtcLifecycleCall) ? chunk : undefined;
  }

  private async deliverPtcLifecycle(
    event: IRuntimeEvent,
    chunk: NonNullable<RespData['agent_message_chunk']>,
  ): Promise<void> {
    const calls = (chunk.tool_calls ?? []).filter(isPtcLifecycleCall);
    if (this.blocked) {
      // 本轮已按打回结果收尾，不能再接纳新的子操作。
      if (calls.some((call) => call.tool_call_status === ToolCallStatus.Start)) {
        throw new Error(
          'PTC start delivery arrived after the turn was stopped; no child operation was admitted.',
        );
      }
      return;
    }
    this.registerPtcCalls(calls);
    if (chunk.msg_id) this.messageIds.add(chunk.msg_id);
    const lifecycleChunk = { ...chunk, tool_calls: calls };
    delete lifecycleChunk.msg_content;
    delete lifecycleChunk.thinking_content;
    await this.queueDelivery(() =>
      this.inner.appendEvents([
        {
          ...event,
          payload: {
            ...event.payload,
            stream_resp: JSON.stringify({
              type: RespDataType.AgentMessageChunk,
              agent_message_chunk: lifecycleChunk,
            }),
          },
        },
      ]),
    );
  }

  private registerPtcCalls(calls: readonly ToolCall[]): void {
    for (const call of calls) {
      if (call.parent_tool_call_id && !this.ptcParentIds.has(call.parent_tool_call_id)) {
        throw new Error('PTC child delivery has no acknowledged parent start.');
      }
      if (
        !call.parent_tool_call_id &&
        call.tool_name === 'run_code' &&
        call.tool_call_status === ToolCallStatus.Start
      ) {
        this.ptcParentIds.add(call.tool_call_id);
      }
      if (call.parent_tool_call_id && call.tool_call_status === ToolCallStatus.Start)
        this.ptcChildObserved = true;
    }
  }

  private recordDisplayed(event: IRuntimeEvent): void {
    if (event.type !== RuntimeEventType.STREAM_RESP) return;
    const response = parseStreamResp(event);
    if (response?.type === RespDataType.AgentMessageChunk && response.agent_message_chunk) {
      this.recordDisplayedText(response.agent_message_chunk, false);
    } else if (
      response?.type === RespDataType.AgentMessage &&
      response.agent_message &&
      response.agent_message.msg_type !== MsgType.SystemEvent
    ) {
      this.recordDisplayedText(response.agent_message, true);
    }
  }

  private recordDisplayedText(
    message: Pick<
      AgentMessage,
      'msg_id' | 'thinking_content' | 'msg_content' | 'msg_content_source'
    >,
    isFinal: boolean,
  ): void {
    if (message.msg_id && message.msg_id !== this.displayedMsgId) {
      this.displayedMsgId = message.msg_id;
      this.displayedThinking = '';
      this.displayedContent = '';
      this.messageIds.add(message.msg_id);
    }
    if (message.thinking_content) {
      this.displayedThinking = isFinal
        ? message.thinking_content
        : this.displayedThinking + message.thinking_content;
    }
    if (message.msg_content && message.msg_content_source !== 'system_error') {
      this.displayedContent = isFinal
        ? message.msg_content
        : this.displayedContent + message.msg_content;
    }
  }

  private queueDelivery(operation: () => void | Promise<void>): Promise<void> {
    const delivery = this.deliverAfter(this.deliveryTail, operation);
    this.deliveryTail = this.captureDeliveryFailure(delivery);
    return delivery;
  }

  private scheduleDelivery(operation: () => void | Promise<void>): void {
    const delivery = this.deliverAfter(this.deliveryTail, operation);
    this.deliveryTail = this.captureDeliveryFailure(delivery);
  }

  private async deliverAfter(
    previous: Promise<void>,
    operation: () => void | Promise<void>,
  ): Promise<void> {
    await previous;
    if (this.deliveryFailure) throw this.deliveryFailure.error;
    await operation();
  }

  private async captureDeliveryFailure(delivery: Promise<void>): Promise<void> {
    try {
      await delivery;
    } catch (error) {
      this.deliveryFailure ??= { error };
    }
  }
}

function isPtcLifecycleCall(call: ToolCall): boolean {
  return (
    (call.tool_name === 'run_code' || Boolean(call.parent_tool_call_id)) &&
    (call.tool_call_status === ToolCallStatus.Start ||
      call.tool_call_status === ToolCallStatus.Finished ||
      call.tool_call_status === ToolCallStatus.Failed)
  );
}

function responseMessageId(response: RespData | undefined): string | undefined {
  if (response?.type === RespDataType.AgentMessageChunk)
    return response.agent_message_chunk?.msg_id;
  if (response?.type === RespDataType.AgentMessage) return response.agent_message?.msg_id;
  return undefined;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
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

function isTerminalEvent(event: IRuntimeEvent): boolean {
  if (event.type !== RuntimeEventType.SESSION_STATUS) return false;
  return [
    RuntimeEventStatus.COMPLETED,
    RuntimeEventStatus.FAILED,
    RuntimeEventStatus.ABORTED,
  ].includes(event.payload?.status as RuntimeEventStatus);
}

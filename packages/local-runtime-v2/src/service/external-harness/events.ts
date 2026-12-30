import { randomUUID } from 'node:crypto';
import {
  RUNTIME_EVENT_SCHEMA,
  RuntimeEventStatus,
  RuntimeEventType,
  RuntimeStopReasonType,
  type RuntimeEvent,
} from '@mavis/agent-core/protocol';
import { RespDataType, Role, ToolCallStatus } from '@mavis/agent-core/protocol/agent-message';
import {
  RequiredAgentEventDelivery,
  type AgentEventContext,
  type HostEventPorts,
} from '@mavis/harness';
import { redactSecretText } from '@mavis/shared/logging/redact-log-secret';
import type { HostInput } from './contracts.js';

/** 外部任务沿用会话的存储、推流和回报处理。只接收答复和步骤标题，不投递推理、参数或工具输出。 */
export class ExternalEvents {
  private readonly context: AgentEventContext;
  private readonly delivery: RequiredAgentEventDelivery;
  private readonly signal: AbortSignal;
  private readonly msgId = randomUUID();
  private readonly steps = new Map<string, { id: string; title: string }>();
  private sequence = 0;
  private answer = '';
  private flushed = false;

  constructor(
    ports: HostEventPorts,
    { lease, request }: HostInput,
    private readonly now: () => number,
  ) {
    this.delivery = new RequiredAgentEventDelivery(ports);
    this.signal = lease.signal;
    this.context = {
      sessionId: lease.sessionId,
      turnId: lease.turnId,
      turnSequence: lease.acceptedSequence,
      provenance: request.provenance,
      clientRequestId: request.clientRequestId,
      queueItemIds: request.queueItemIds,
    };
  }

  private async emit(type: RuntimeEventType, payload: RuntimeEvent['payload']) {
    await this.delivery.handleRuntimeEvent(
      this.context,
      {
        schema: RUNTIME_EVENT_SCHEMA,
        event_id: randomUUID(),
        session_id: this.context.sessionId,
        turn_id: this.context.turnId,
        runtime_seq: ++this.sequence,
        type,
        payload,
      },
      this.signal,
    );
  }

  status(status: RuntimeEventStatus, message?: string) {
    return this.emit(RuntimeEventType.SESSION_STATUS, {
      status,
      ...(message ? { stop_reason: { type: RuntimeStopReasonType.ERROR, message } } : {}),
    });
  }

  private stream(body: Record<string, unknown>, chunk = false) {
    const message = {
      role: Role.Assistant,
      turn_id: this.context.turnId,
      timestamp: this.now(),
      ...body,
    };
    return this.emit(RuntimeEventType.STREAM_RESP, {
      stream_resp: JSON.stringify(
        chunk
          ? { type: RespDataType.AgentMessageChunk, agent_message_chunk: message }
          : { type: RespDataType.AgentMessage, agent_message: message },
      ),
    });
  }

  async text(delta: string) {
    if (!delta) return;
    this.answer += delta;
    await this.stream({ msg_id: this.msgId, msg_content: delta }, true);
  }

  async step(rawId: string, title: string, finished?: boolean | 'aborted') {
    const step = this.steps.get(rawId) ?? {
      id: randomUUID(),
      title: redactSecretText(title).slice(0, 200),
    };
    this.steps.set(rawId, step);
    let status: ToolCallStatus = ToolCallStatus.Start;
    if (finished !== undefined)
      status = finished === true ? ToolCallStatus.Finished : ToolCallStatus.Failed;
    await this.stream({
      msg_id: step.id,
      tool_calls: [
        {
          tool_name: 'external_action',
          tool_call_id: step.id,
          tool_call_status: status,
          tool_call_args: JSON.stringify({ title: step.title }),
          ...(finished === 'aborted'
            ? {
                tool_call_result_data: JSON.stringify({
                  content: [{ type: 'text', text: 'aborted' }],
                }),
              }
            : {}),
        },
      ],
    });
    if (finished !== undefined) this.steps.delete(rawId);
  }

  get resultText() {
    return this.answer;
  }

  async flush(outcome: boolean | 'aborted') {
    if (this.flushed) return this.answer;
    for (const [id, step] of this.steps) await this.step(id, step.title, outcome);
    if (this.answer)
      await this.stream({
        msg_id: this.msgId,
        msg_content: this.answer,
        finish_reason: outcome === true ? 'stop' : 'aborted',
      });
    this.flushed = true;
    return this.answer;
  }
}

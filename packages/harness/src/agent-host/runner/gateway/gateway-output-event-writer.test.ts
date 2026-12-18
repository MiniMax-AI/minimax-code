import {
  MsgType,
  RespDataType,
  ToolCallStatus,
  type AgentMessage,
} from '@mavis/agent-core/protocol/agent-message';
import {
  RUNTIME_EVENT_SCHEMA,
  RuntimeEventStatus,
  RuntimeEventType,
  type IRuntimeEvent,
} from '@mavis/protocol';
import { describe, expect, it, vi } from 'vitest';

import { GatewayOutputEventWriter } from './gateway-output-event-writer.js';
import { SendToUserDisplayProjectionWriter } from '../output/send-to-user-display-projection.js';
import { waitFor } from '../../../../test/helpers/time-budget.js';

describe('GatewayOutputEventWriter system errors', () => {
  it.each([true, false])(
    'skips only explicitly marked system error text (marked=%s)',
    async (marked) => {
      const inner = bufferedWriter();
      const writer = new GatewayOutputEventWriter(inner);
      const text = '[Error] net::ERR_INCOMPLETE_CHUNKED_ENCODING';
      const event = finalMessage({
        msg_id: 'message',
        role: 'assistant',
        msg_content: text,
        finish_reason: 'error',
        ...(marked ? { msg_content_source: 'system_error' as const } : {}),
      });
      await writer.pushRuntime(event);
      expect(inner.events).toEqual([event]);
      expect(writer.getApprovedPartial().content).toBe(marked ? '' : text);
    },
  );
});

describe('GatewayOutputEventWriter immediate output', () => {
  it('tracks immediate output per message without duplicating final text or product metadata', async () => {
    const inner = bufferedWriter();
    const writer = new GatewayOutputEventWriter(inner);
    await writer.appendEvents([
      chunk({ msg_id: 'first', msg_content: 'first' }),
      finalMessage({ msg_id: 'first', msg_content: 'first response' }),
      finalMessage({ msg_id: 'metadata', msg_type: MsgType.SystemEvent, msg_content: '{}' }),
    ]);
    expect(writer.getApprovedPartial()).toEqual({
      msgId: 'first',
      thinking: '',
      content: 'first response',
    });

    await writer.appendEvents([
      chunk({ msg_id: 'second', thinking_content: 'thought' }),
      chunk({ msg_id: 'second', msg_content: 'second' }),
      chunk({ msg_id: 'second', msg_content: ' response' }),
      finalMessage({
        msg_id: 'second',
        msg_content: '[Error] connection closed',
        msg_content_source: 'system_error',
      }),
    ]);
    expect(writer.getApprovedPartial()).toEqual({
      msgId: 'second',
      thinking: 'thought',
      content: 'second response',
    });
    expect(writer.getAttemptMessageIds()).toEqual(['first', 'second']);
    expect(inner.events).toHaveLength(7);
  });
});

describe('GatewayOutputEventWriter', () => {
  it('propagates a real inner PTC start write failure instead of acknowledging it', async () => {
    const inner = bufferedWriter();
    const append = vi.spyOn(inner, 'appendEvents');
    const writer = new GatewayOutputEventWriter(inner, { ptcEnabled: true });
    await writer.pushRuntime(
      chunk({
        msg_id: 'ptc-message',
        tool_calls: [
          {
            tool_name: 'run_code',
            tool_call_id: 'parent-1',
            tool_call_status: ToolCallStatus.Start,
          },
        ],
      }),
    );
    append.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    await expect(
      writer.pushRuntime(
        chunk({
          msg_id: 'ptc-message',
          tool_calls: [
            {
              tool_name: 'write',
              tool_call_id: 'child-1',
              parent_tool_call_id: 'parent-1',
              tool_call_status: ToolCallStatus.Start,
            },
          ],
        }),
      ),
    ).rejects.toThrow('SQLITE_BUSY');
    expect(inner.events).toHaveLength(1);
  });

  it('does not count streamed PTC intent as an admitted child operation', async () => {
    const inner = bufferedWriter();
    const writer = new GatewayOutputEventWriter(inner, { ptcEnabled: true });
    await writer.pushRuntime(
      chunk({
        msg_id: 'ptc-message',
        tool_calls: [
          {
            tool_name: 'run_code',
            tool_call_id: 'parent-1',
            tool_call_status: ToolCallStatus.Preparing,
          },
        ],
      }),
    );
    expect(writer.hasPtcChildCalls()).toBe(false);
    await expect(
      writer.pushRuntime(
        chunk({
          msg_id: 'ptc-message',
          tool_calls: [
            {
              tool_name: 'write',
              tool_call_id: 'child-1',
              parent_tool_call_id: 'parent-1',
              tool_call_status: ToolCallStatus.Start,
            },
          ],
        }),
      ),
    ).rejects.toThrow('no acknowledged parent');
  });
});

describe('GatewayOutputEventWriter after block', () => {
  const parentStart = {
    tool_name: 'run_code',
    tool_call_id: 'parent-1',
    tool_call_status: ToolCallStatus.Start,
  };
  const childCall = {
    tool_name: 'read',
    tool_call_id: 'child-1',
    parent_tool_call_id: 'parent-1',
  };

  it('drops every later frame, including PTC terminals, and admits no new child operation', async () => {
    const inner = bufferedWriter();
    const writer = new GatewayOutputEventWriter(inner, { ptcEnabled: true });
    await writer.appendEvents([
      chunk({ msg_id: 'ptc-message', tool_calls: [parentStart] }),
      chunk({
        msg_id: 'ptc-message',
        tool_calls: [{ ...childCall, tool_call_status: ToolCallStatus.Start }],
      }),
    ]);
    expect(writer.hasPtcChildCalls()).toBe(true);
    expect(inner.events).toHaveLength(2);

    // 网关打回发生在模型调用期间，按调用顺序这时没有在跑的子操作；即使迟到的子操作终态帧
    // 也不再下发，本轮由 runner 按打回结果收尾。
    writer.block();
    await writer.appendEvents([
      chunk({
        msg_id: 'ptc-message',
        tool_calls: [{ ...childCall, tool_call_status: ToolCallStatus.Finished }],
      }),
      chunk({
        msg_id: 'ptc-message',
        tool_calls: [{ ...parentStart, tool_call_status: ToolCallStatus.Failed }],
      }),
      chunk({ msg_id: 'next', msg_content: 'late text' }),
      terminal(RuntimeEventStatus.FAILED),
    ]);
    await expect(
      writer.pushRuntime(
        chunk({
          msg_id: 'ptc-message',
          tool_calls: [
            { ...childCall, tool_call_id: 'child-2', tool_call_status: ToolCallStatus.Start },
          ],
        }),
      ),
    ).rejects.toThrow('no child operation was admitted');

    expect(inner.events).toHaveLength(2);
    expect(writer.hasMessage('next')).toBe(false);
  });

  it('tracks shown messages and forgets only the rejected one', async () => {
    const inner = bufferedWriter();
    const writer = new GatewayOutputEventWriter(inner);
    await writer.appendEvents([
      finalMessage({ msg_id: 'first', msg_content: 'first response' }),
      chunk({ msg_id: 'second', msg_content: 'rejected' }),
    ]);
    expect(writer.hasMessage('first')).toBe(true);
    expect(writer.hasMessage('second')).toBe(true);
    expect(writer.hasMessage('never-shown')).toBe(false);

    // 忘掉别的消息不影响最近一条已显示的部分。
    writer.forgetMessage('first');
    expect(writer.getApprovedPartial()).toEqual({
      msgId: 'second',
      thinking: '',
      content: 'rejected',
    });

    writer.forgetMessage('second');
    expect(writer.getApprovedPartial()).toEqual({
      msgId: undefined,
      thinking: '',
      content: '',
    });
    // 已下发过的 id 仍记在本轮消息里，整轮撤回时一起撤。
    expect(writer.getAttemptMessageIds()).toEqual(['first', 'second']);
  });
});

describe('GatewayOutputEventWriter discarded message', () => {
  // 用户插话抢占了模型调用：被作废的那条回复之后再到的帧不能下发，也不能当作已显示的部分落库。
  it('drops later frames of a discarded message and keeps every other message', async () => {
    const inner = bufferedWriter();
    const writer = new GatewayOutputEventWriter(inner);
    const shown = chunk({ msg_id: 'voided', msg_content: 'partial' });
    await writer.appendEvents([shown]);
    expect(writer.getApprovedPartial()).toMatchObject({ msgId: 'voided', content: 'partial' });

    writer.discardPendingMessage('voided');
    const next = chunk({ msg_id: 'next', msg_content: 'resent answer' });
    await writer.appendEvents([
      chunk({ msg_id: 'voided', msg_content: ' tail' }),
      finalMessage({ msg_id: 'voided', msg_content: 'partial tail' }),
      next,
      terminal(RuntimeEventStatus.COMPLETED),
    ]);

    expect(inner.events).toEqual([shown, next, terminal(RuntimeEventStatus.COMPLETED)]);
    expect(writer.getApprovedPartial()).toMatchObject({ msgId: 'next', content: 'resent answer' });
  });

  it('forgets the shown partial of a discarded message', async () => {
    const writer = new GatewayOutputEventWriter(bufferedWriter());
    await writer.appendEvents([chunk({ msg_id: 'voided', msg_content: 'partial' })]);

    writer.discardPendingMessage('voided');

    expect(writer.getApprovedPartial()).toEqual({ msgId: undefined, thinking: '', content: '' });
  });
});

describe('GatewayOutputEventWriter kept messages', () => {
  // 网关打回某条回复后，runner 据此判断撤掉这一条之后本轮还剩不剩别的内容。
  it('keeps nothing when every other shown message was withdrawn', async () => {
    const writer = new GatewayOutputEventWriter(bufferedWriter());
    await writer.appendEvents([chunk({ msg_id: 'regenerated', msg_content: 'draft' })]);
    // 带引导词重新生成时撤掉的那条。
    writer.forgetMessage('regenerated');
    await writer.appendEvents([chunk({ msg_id: 'voided', thinking_content: 'thought' })]);
    // 被插话抢占作废的那条。
    writer.discardPendingMessage('voided');
    await writer.appendEvents([chunk({ msg_id: 'rejected', thinking_content: 'thought' })]);

    expect(writer.hasKeptMessageOtherThan('rejected')).toBe(false);
    // 撤掉的消息仍记在本轮消息里，整轮撤回时一起撤。
    expect(writer.getAttemptMessageIds()).toEqual(['regenerated', 'voided', 'rejected']);
  });

  it('keeps an earlier tool call and an earlier reply', async () => {
    const writer = new GatewayOutputEventWriter(bufferedWriter());
    await writer.appendEvents([
      chunk({
        msg_id: 'tool-step',
        tool_calls: [{ tool_name: 'read', tool_call_id: 'call-1' }],
      }),
      chunk({ msg_id: 'rejected', msg_content: 'flagged' }),
    ]);
    expect(writer.hasKeptMessageOtherThan('rejected')).toBe(true);

    const replied = new GatewayOutputEventWriter(bufferedWriter());
    await replied.appendEvents([
      finalMessage({ msg_id: 'earlier', msg_content: 'earlier reply' }),
      chunk({ msg_id: 'rejected', msg_content: 'flagged' }),
    ]);
    replied.forgetMessage('rejected');
    expect(replied.hasKeptMessageOtherThan('rejected')).toBe(true);
  });

  it('keeps a PTC run_code step', async () => {
    const writer = new GatewayOutputEventWriter(bufferedWriter(), { ptcEnabled: true });
    await writer.appendEvents([
      chunk({
        msg_id: 'ptc-message',
        tool_calls: [
          { tool_name: 'run_code', tool_call_id: 'run-1', tool_call_status: ToolCallStatus.Start },
        ],
      }),
      chunk({ msg_id: 'rejected', msg_content: 'flagged' }),
    ]);
    expect(writer.hasKeptMessageOtherThan('rejected')).toBe(true);
  });
});

describe('GatewayOutputEventWriter delivery', () => {
  it('paces a provider burst for the live subscriber', async () => {
    const events = Array.from({ length: 256 }, (_, index) => ({
      ...stream(`unsupported-${String(index)}`),
      event_id: `event-${String(index)}`,
    }));
    const delivered: IRuntimeEvent[] = [];
    let pendingItems = 0;
    let drainScheduled = false;
    const inner = {
      events: delivered,
      pushRuntime: async (event: IRuntimeEvent) => {
        await inner.appendEvents([event]);
      },
      appendEvents: async (batch: IRuntimeEvent[]) => {
        pendingItems += batch.length;
        if (pendingItems > 128) throw new Error('live subscriber overflowed');
        delivered.push(...batch);
        if (!drainScheduled) {
          drainScheduled = true;
          setImmediate(() => {
            pendingItems = 0;
            drainScheduled = false;
          });
        }
      },
    };
    const writer = new GatewayOutputEventWriter(inner);

    await writer.appendEvents(events);

    expect(delivered).toEqual(events);
  });

  it('coalesces yields within an 8ms / 64-event slice and yields deterministically at each boundary', async () => {
    const inner = bufferedWriter();
    let nowMs = 1_000;
    let yields = 0;
    const writer = new GatewayOutputEventWriter(inner, {
      nowMs: () => nowMs,
      yieldToLoop: async () => {
        yields += 1;
      },
    });

    // 24 consecutive single-delta calls within 7.9ms (< 8ms and < 64 events): zero yields.
    for (let index = 0; index < 24; index += 1) {
      nowMs = 1_000 + index * 0.3;
      await writer.appendEvents([
        chunk({ msg_id: 'm1', role: 'assistant', msg_content: `delta-${String(index)}` }),
      ]);
    }
    expect(yields).toBe(0);

    // Crossing the 8ms slice boundary triggers exactly one yield and opens a fresh slice.
    nowMs = 1_008.5;
    await writer.appendEvents([
      chunk({ msg_id: 'm1', role: 'assistant', msg_content: 'delta-8ms-boundary' }),
    ]);
    expect(yields).toBe(1);

    // Within a single instant (0ms elapsed), events 1..63 do not yield and event 64 yields once.
    for (let index = 1; index <= 63; index += 1) {
      await writer.appendEvents([
        chunk({ msg_id: 'm1', role: 'assistant', msg_content: `burst-${String(index)}` }),
      ]);
    }
    expect(yields).toBe(1);
    await writer.appendEvents([
      chunk({ msg_id: 'm1', role: 'assistant', msg_content: 'burst-64' }),
    ]);
    expect(yields).toBe(2);
    await writer.drain();
    expect(inner.events).toHaveLength(24 + 1 + 64);
  });

  it('forwards non-stream, malformed, and unsupported stream events in order', async () => {
    const inner = bufferedWriter();
    const writer = new GatewayOutputEventWriter(inner);
    const events = [
      terminal(RuntimeEventStatus.IDLE),
      stream(''),
      stream('not-json'),
      stream(JSON.stringify({ type: 'unsupported' })),
    ];

    await writer.appendEvents(events);

    expect(inner.events).toEqual(events);
  });

  it('serializes concurrent producers while an earlier event is still being delivered', async () => {
    const inner = bufferedWriter();
    let releaseDelivery: (() => void) | undefined;
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    // 第一帧一直送不到，直到测试放行。
    const append = vi.spyOn(inner, 'appendEvents').mockImplementationOnce(async (batch) => {
      await deliveryGate;
      inner.events.push(...batch);
    });
    const writer = new GatewayOutputEventWriter(inner);
    const earlier = {
      ...finalMessage({ msg_id: 'todo', role: 'assistant', msg_content: 'todo updated' }),
      runtime_seq: 17,
    };
    const later = {
      ...runtimeEvent(RuntimeEventType.DEBUG_TRACE, { trace: { message: 'tool completed' } }),
      runtime_seq: 21,
    };

    const earlierDelivery = writer.pushRuntime(earlier);
    await waitFor(() => expect(append).toHaveBeenCalledOnce());
    const laterDelivery = writer.pushRuntime(later);

    expect(inner.events).toEqual([]);
    releaseDelivery?.();
    await Promise.all([earlierDelivery, laterDelivery]);

    expect(inner.events).toEqual([earlier, later]);
  });
});

describe('GatewayOutputEventWriter ordered delivery', () => {
  it('reports a SystemEvent delivery failure again when the writer drains', async () => {
    const deliveryFailure = new Error('todo delivery failed');
    const inner = {
      events: [] as IRuntimeEvent[],
      pushRuntime: vi.fn(async () => undefined),
      appendEvents: vi.fn(async () => {
        throw deliveryFailure;
      }),
    };
    const writer = new GatewayOutputEventWriter(inner);

    await expect(writer.pushRuntime(systemEvent())).rejects.toBe(deliveryFailure);

    await expect(writer.drain()).rejects.toBe(deliveryFailure);
  });
});

describe('GatewayOutputEventWriter with send_to_user display', () => {
  it('passes a delivered message straight through the turn event writer', async () => {
    const inner = bufferedWriter();
    // 内容检查在网关，本轮的事件出口不攒字送审，改写后的正文直接下发。
    const turnWriter = new GatewayOutputEventWriter(inner);
    const writer = new SendToUserDisplayProjectionWriter(turnWriter);
    await writer.pushRuntime(
      chunk({
        msg_id: 'm1',
        role: 'assistant',
        tool_calls: [
          {
            tool_name: 'send_to_user',
            tool_call_id: 's1',
            tool_call_status: ToolCallStatus.Start,
            tool_call_args: JSON.stringify({ content: '先看日志。' }),
          },
        ],
      }),
    );
    await turnWriter.drain();
    expect(inner.events).toHaveLength(1);
    const projected = JSON.parse(inner.events[0]!.payload?.stream_resp as string)
      .agent_message_chunk as AgentMessage;
    expect(projected.msg_content).toBe('先看日志。');
  });
});

function bufferedWriter(): {
  readonly events: IRuntimeEvent[];
  pushRuntime(event: IRuntimeEvent): Promise<void>;
  appendEvents(events: IRuntimeEvent[]): Promise<void>;
} {
  const events: IRuntimeEvent[] = [];
  return {
    events,
    pushRuntime: async (event) => {
      events.push(event);
    },
    appendEvents: async (batch) => {
      events.push(...batch);
    },
  };
}

function terminal(status: RuntimeEventStatus): IRuntimeEvent {
  return runtimeEvent(RuntimeEventType.SESSION_STATUS, { status });
}

function chunk(input: Readonly<Record<string, unknown>>): IRuntimeEvent {
  return stream(
    JSON.stringify({
      type: RespDataType.AgentMessageChunk,
      agent_message_chunk: input,
    }),
  );
}

function finalMessage(message: AgentMessage): IRuntimeEvent {
  return stream(
    JSON.stringify({
      type: RespDataType.AgentMessage,
      agent_message: message,
    }),
  );
}

function systemEvent(msgId = 'todo'): IRuntimeEvent {
  return finalMessage({
    msg_id: msgId,
    msg_type: MsgType.SystemEvent,
    msg_content: JSON.stringify({ eventType: 'todo_updated', todos: [] }),
  });
}

function stream(streamResp: string): IRuntimeEvent {
  return runtimeEvent(RuntimeEventType.STREAM_RESP, { stream_resp: streamResp });
}

function runtimeEvent(
  type: RuntimeEventType,
  payload: Readonly<Record<string, unknown>>,
): IRuntimeEvent {
  return {
    schema: RUNTIME_EVENT_SCHEMA,
    event_id: `event-${String(type)}-${JSON.stringify(payload)}`,
    session_id: 'session',
    turn_id: 'turn',
    type,
    payload,
  };
}

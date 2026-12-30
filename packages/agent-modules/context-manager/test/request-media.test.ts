import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

import {
  boundRequestMedia,
  isRequestMediaRejection,
  omittedRequestImageText,
  PROVIDER_IMAGE_MAX_BASE64_BYTES,
  resolveRequestMediaBudget,
  selectRequestImages,
} from '../src/index.js';

function image(bytes = 10) {
  return { type: 'image' as const, data: 'a'.repeat(bytes), mimeType: 'image/png' };
}

function screenshot(id: string, bytes = 10): AgentMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `/shots/${id}.png` } }],
      stopReason: 'toolUse',
    } as unknown as AgentMessage,
    {
      role: 'toolResult',
      toolCallId: id,
      toolName: 'read',
      content: [image(bytes)],
      isError: false,
      timestamp: 0,
    } as unknown as AgentMessage,
  ];
}

function history(count: number, bytes = 10): AgentMessage[] {
  return Array.from({ length: count }, (_, index) => screenshot(`s${index}`, bytes)).flat();
}

function keptPaths(messages: AgentMessage[], budget: { maxImages: number; maxImageBytes: number }) {
  return selectRequestImages(messages, budget).kept.map((entry) => entry.path);
}

function rejection(errorMessage: string): AssistantMessage {
  return { role: 'assistant', stopReason: 'error', errorMessage, content: [] } as unknown as AssistantMessage;
}

describe('resolveRequestMediaBudget', () => {
  it('takes the image count from the model and two thirds of the request body for bytes', () => {
    const budget = resolveRequestMediaBudget({
      model: { maxImagesPerRequest: 8 } as unknown as Model<Api>,
      maxSerializedInputBytes: 3_000,
    });
    expect(budget).toEqual({ maxImages: 8, maxImageBytes: 2_000 });
  });

  it('assumes 64 MiB of request body when the host declares none', () => {
    const budget = resolveRequestMediaBudget({
      model: { maxImagesPerRequest: 8 } as unknown as Model<Api>,
    });
    expect(budget.maxImageBytes).toBe(Math.floor((64 * 1024 * 1024 * 2) / 3));
  });

  it('lifts the pre-transform base64 byte ceiling when the model externalizes media as file refs', () => {
    const budget = resolveRequestMediaBudget({
      model: { maxImagesPerRequest: 100, externalizesRequestMedia: true } as unknown as Model<Api>,
      maxSerializedInputBytes: 64 * 1024 * 1024,
    });
    expect(budget).toEqual({ maxImages: 100, maxImageBytes: Number.POSITIVE_INFINITY });
  });
});

function userImages(names: readonly string[], bytes = 10, batchId?: string): AgentMessage {
  const tags = names
    .map(
      (name, idx) =>
        `<attachment name="${name}" mime="image/png" path="/user/${name}" message_index="${idx + 1}" kind="image" inline="true"></attachment>`,
    )
    .join('\n');
  return {
    role: 'user',
    timestamp: 1,
    content: [{ type: 'text', text: tags }, ...names.map(() => image(bytes))],
    ...(batchId ? { hostMetadata: { immediateSendBatchId: batchId } } : {}),
  } as unknown as AgentMessage;
}

function settledAssistant(text = 'done'): AgentMessage {
  return {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text }],
    timestamp: 2,
  } as unknown as AgentMessage;
}

describe('selectRequestImages', () => {
  it('keeps every image while both limits hold', () => {
    expect(keptPaths(history(4), { maxImages: 4, maxImageBytes: 1_000 })).toHaveLength(4);
  });

  it('drops the oldest down to half the count once the count limit is crossed', () => {
    expect(keptPaths(history(5), { maxImages: 4, maxImageBytes: 1_000 })).toEqual([
      '/shots/s3.png',
      '/shots/s4.png',
    ]);
  });

  it('drops the oldest down to half the bytes once the byte limit is crossed', () => {
    expect(keptPaths(history(4, 100), { maxImages: 20, maxImageBytes: 350 })).toEqual([
      '/shots/s3.png',
    ]);
  });

  it('drops a superset as history grows, so earlier placeholders stay put', () => {
    const budget = { maxImages: 4, maxImageBytes: 1_000 };
    const shorter = selectRequestImages(history(6), budget).dropped.map((entry) => entry.key);
    const longer = selectRequestImages(history(9), budget).dropped.map((entry) => entry.key);
    expect(longer).toEqual(expect.arrayContaining(shorter));
  });

  it('preserves all active-turn user and tool images above half-watermark while they fit the hard budget', () => {
    const messages: AgentMessage[] = [
      userImages(['h1.png', 'h2.png'], 100),
      ...screenshot('h3', 100),
      settledAssistant('Turn 1 complete'),
      userImages(['u1.png', 'u2.png'], 100),
      ...screenshot('t1', 100),
      ...screenshot('t2', 100),
      ...screenshot('t3', 100),
    ];
    // Total = 8 images (800 B > 600 B budget, low = 300 B). Active turn = 5 images (500 B <= 600 B).
    expect(keptPaths(messages, { maxImages: 20, maxImageBytes: 600 })).toEqual([
      '/user/u1.png',
      '/user/u2.png',
      '/shots/t1.png',
      '/shots/t2.png',
      '/shots/t3.png',
    ]);
  });

  it('evicts older active-turn tool images before active-turn user attachments when the active turn alone exceeds budget', () => {
    const messages: AgentMessage[] = [
      settledAssistant('Turn 1 complete'),
      userImages(['u1.png', 'u2.png', 'u3.png'], 10),
      ...screenshot('t1', 10),
      ...screenshot('t2', 10),
      // Mid-turn custom reminder and steered user text must not split the active turn.
      { role: 'custom', customType: 'execution_budget_reminder', content: '5m left', display: false, timestamp: 3 } as unknown as AgentMessage,
      { role: 'user', content: [{ type: 'text', text: 'also check mobile' }], timestamp: 4 } as unknown as AgentMessage,
      ...screenshot('t3', 10),
      ...screenshot('t4', 10),
      ...screenshot('t5', 10),
      ...screenshot('t6', 10),
    ];
    // Active turn has 3 user + 6 tool = 9 images > maxImages 8 (low = 4).
    // Older tool shots t1..t5 are evicted down to low=4, keeping u1..u3 and newest t6!
    expect(keptPaths(messages, { maxImages: 8, maxImageBytes: 10_000 })).toEqual([
      '/user/u1.png',
      '/user/u2.png',
      '/user/u3.png',
      '/shots/t6.png',
    ]);
  });

  it('keeps active-turn user attachments and prefix stability across output-limit cut-off continuation prompts', () => {
    const beforeCutOff: AgentMessage[] = [
      settledAssistant('Turn 1 complete'),
      userImages(['u1.png', 'u2.png', 'u3.png'], 10),
      ...screenshot('t1', 10),
      ...screenshot('t2', 10),
      ...screenshot('t3', 10),
      ...screenshot('t4', 10),
      ...screenshot('t5', 10),
      ...screenshot('t6', 10),
    ];
    const budget = { maxImages: 8, maxImageBytes: 10_000 };
    expect(keptPaths(beforeCutOff, budget)).toEqual([
      '/user/u1.png',
      '/user/u2.png',
      '/user/u3.png',
      '/shots/t6.png',
    ]);

    const afterCutOffContinuation: AgentMessage[] = [
      ...beforeCutOff,
      {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'thinking', thinking: 'truncated reasoning without visible text' }],
        timestamp: 20,
      } as unknown as AgentMessage,
      {
        role: 'user',
        content: [{ type: 'text', text: 'Continue from where you left off.' }],
        timestamp: 21,
      } as unknown as AgentMessage,
    ];
    expect(keptPaths(afterCutOffContinuation, budget)).toEqual([
      '/user/u1.png',
      '/user/u2.png',
      '/user/u3.png',
      '/shots/t6.png',
    ]);
  });

  it('protects opening user attachments when a preemption steer arrives before the first tool call', () => {
    const messages: AgentMessage[] = [
      ...screenshot('hist1', 100),
      ...screenshot('hist2', 100),
      settledAssistant('Turn 1 complete'),
      userImages(['open1.png', 'open2.png', 'open3.png'], 100),
      {
        role: 'user',
        content: [{ type: 'text', text: 'also check mobile viewport' }],
        genuineUserQueryText: 'also check mobile viewport',
        timestamp: 10,
      } as unknown as AgentMessage,
    ];
    // Budget = 350 B (low = 175 B). All 3 opening user attachments (300 B <= 350 B) must remain kept!
    expect(keptPaths(messages, { maxImages: 10, maxImageBytes: 350 })).toEqual([
      '/user/open1.png',
      '/user/open2.png',
      '/user/open3.png',
    ]);
  });

  it('recognizes a prior Turn closed by a terminating tool (wrap_up) as historical Tier 0 media', () => {
    const messages: AgentMessage[] = [
      userImages(['prev1.png', 'prev2.png', 'prev3.png'], 10),
      {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'toolCall', id: 'read-prev', name: 'read', arguments: { path: '/shots/prev-tool.png' } },
          { type: 'toolCall', id: 'wrap-1', name: 'wrap_up', arguments: { recap: 'done' } },
        ],
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: 'read-prev',
        toolName: 'read',
        content: [image(10)],
        isError: false,
        timestamp: 0,
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: 'wrap-1',
        toolName: 'wrap_up',
        content: [{ type: 'text', text: 'wrapped up' }],
        details: { terminates_turn: true, stops_turn: true },
        isError: false,
        timestamp: 1,
      } as unknown as AgentMessage,
      {
        role: 'user',
        content: [{ type: 'text', text: 'start next turn' }],
        genuineUserQueryText: 'start next turn',
        timestamp: 2,
      } as unknown as AgentMessage,
      ...screenshot('cur1', 10),
      ...screenshot('cur2', 10),
      ...screenshot('cur3', 10),
      ...screenshot('cur4', 10),
      ...screenshot('cur5', 10),
    ];
    // Total = 9 images > maxImages 8. Prior wrap_up-closed turn's 4 images are evicted down to low,
    // while ALL 5 active-turn tool images remain intact!
    expect(keptPaths(messages, { maxImages: 8, maxImageBytes: 10_000 })).toEqual([
      '/shots/cur1.png',
      '/shots/cur2.png',
      '/shots/cur3.png',
      '/shots/cur4.png',
      '/shots/cur5.png',
    ]);
  });

  it('keeps all members of an immediate-send user batch inside the active turn', () => {
    const messages: AgentMessage[] = [
      ...screenshot('hist1', 100),
      ...screenshot('hist2', 100),
      settledAssistant(),
      userImages(['batch1.png'], 100, 'batch-1'),
      userImages(['batch2.png', 'batch3.png'], 100, 'batch-1'),
    ];
    expect(keptPaths(messages, { maxImages: 4, maxImageBytes: 350 })).toEqual([
      '/user/batch1.png',
      '/user/batch2.png',
      '/user/batch3.png',
    ]);
  });

  it('keeps the newest image even when it alone crosses the byte limit', () => {
    expect(keptPaths(history(2, 100), { maxImages: 20, maxImageBytes: 50 })).toEqual([
      '/shots/s1.png',
    ]);
  });

  it('drops an image above the per-image provider limit, even the newest', () => {
    const messages = [...history(1), ...screenshot('big', PROVIDER_IMAGE_MAX_BASE64_BYTES + 1)];
    expect(keptPaths(messages, { maxImages: 20, maxImageBytes: 100 * 1024 * 1024 })).toEqual([
      '/shots/s0.png',
    ]);
  });
});

describe('boundRequestMedia', () => {
  it('replaces dropped images with a placeholder naming the original file', () => {
    const result = boundRequestMedia(history(3), { maxImages: 2, maxImageBytes: 1_000 });
    expect(result.omittedCount).toBe(2);
    expect(result.messages[1]).toMatchObject({
      content: [{ type: 'text', text: omittedRequestImageText('/shots/s0.png') }],
    });
    expect(result.messages[5]).toMatchObject({ content: [image()] });
  });
});

describe('isRequestMediaRejection', () => {
  it('matches request size and image limit rejections only on error responses', () => {
    expect(isRequestMediaRejection(rejection('413 request_too_large'))).toBe(true);
    expect(isRequestMediaRejection(rejection('too many images in request: 25 > 20'))).toBe(true);
    expect(isRequestMediaRejection(rejection('413 Request Entity Too Large'))).toBe(true);
    expect(isRequestMediaRejection(rejection('413 payload too large'))).toBe(true);
    for (const text of [
      'Input is too long.',
      '413 <html><body>nginx</body></html>',
      'Request too large for gpt-4o',
      'request body too large',
      'Request exceeds the maximum allowed size',
      'messages.0.content.1.image.source.base64: image exceeds 5 MB maximum',
      'At least one of the image dimensions exceed max allowed size for many-image requests',
      '400 image dimensions exceed max allowed size: 8000 pixels',
      '400 {"error":{"message":"gateway error 413 occurred"}}',
      '400 Failed to buffer the request body: length limit exceeded',
      '400 Request payload size exceeds the limit: 20971520 bytes.',
      // Overflow wording Pi's isContextOverflow does not know.
      '400 <400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 202745]',
      '{"error":{"code":"1261","message":"Prompt exceeds max length"}}',
      'Unable to submit request because the input token count is 32825 but model only supports up to 32768.',
    ]) {
      expect(isRequestMediaRejection(rejection(text)), text).toBe(true);
    }
    expect(isRequestMediaRejection(rejection('rate limit exceeded'))).toBe(false);
    expect(isRequestMediaRejection(rejection('Range of max_tokens should be [1, 8192]'))).toBe(false);
    expect(isRequestMediaRejection(rejection('4130 tokens left'))).toBe(false);
  });

  it('does not treat a missing stop_reason with a count of 413 as a size rejection', () => {
    expect(
      isRequestMediaRejection(
        rejection(
          'Provider stream ended without stop_reason (messageDeltaCount=1; rawEventCount=413; messageEventCount=413; lastEventAtMs=413; eofAtMs=413)',
        ),
      ),
    ).toBe(false);
  });
});

describe('placeholder text', () => {
  it('asks for a new capture when no file is known', () => {
    expect(omittedRequestImageText(undefined)).toContain('Capture it again');
  });
});

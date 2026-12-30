import { RespDataType } from '@mavis/agent-core/protocol/agent-message';

import type { SessionTurnStreamFrame } from './turn-stream.js';
import { SSE_HEADERS, SseWriter } from '../../../../infra/transport/host-http.js';

export function sessionTurnFramesToRawSse(frames: AsyncIterable<SessionTurnStreamFrame>): Response {
  let iterator: AsyncIterator<SessionTurnStreamFrame> | undefined;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      const writer = new SseWriter(controller);
      iterator = frames[Symbol.asyncIterator]();
      return pump(iterator, writer, controller);
    },
    cancel: async () => {
      cancelled = true;
      await iterator?.return?.();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });

  async function pump(
    source: AsyncIterator<SessionTurnStreamFrame>,
    writer: SseWriter,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<void> {
    try {
      while (!cancelled) {
        const next = await source.next();
        if (next.done) break;
        writeFrame(writer, next.value);
      }
    } catch (error) {
      if (!cancelled) controller.error(error);
      return;
    }
    writer.close();
  }
}

function writeFrame(writer: SseWriter, frame: SessionTurnStreamFrame): void {
  if (frame.kind === 'heartbeat') {
    writer.writeJson({ type: RespDataType.Heartbeat });
  } else if (frame.kind === 'data') {
    writer.writeEvent(frame.data, frame.cursor ? { id: frame.cursor } : undefined);
  } else if (frame.kind === 'resume-overflow') {
    writer.writeJson({ type: 'resume_overflow' });
  } else {
    writer.write('[DONE]');
  }
}

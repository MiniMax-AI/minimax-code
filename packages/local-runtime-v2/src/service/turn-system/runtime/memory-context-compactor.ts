import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { AutomaticContextCompactor } from '@mavis/harness/compaction';

import type { MemoryContextCompactorFactory } from '../../memory-system/index.js';

/**
 * 记忆整理 Agent 的上下文压缩：与普通会话共用同一套压缩算法，reminder 是压缩后补回的接续消息。
 * 整理不属于任何 Session，sessionId 只是固定标识。
 */
export const createMemoryContextCompactor: MemoryContextCompactorFactory = (reminder) => {
  const compactor = new AutomaticContextCompactor(undefined, undefined, undefined, {
    checkpointReminder: reminder,
  });
  return async (input) => {
    const result = await compactor.compactBeforeLlm({
      ...input,
      tools: [...input.tools],
      messages: [...input.messages],
      sessionId: 'memory-v2:consolidation',
      phase: 'iteration',
    });
    return result.status === 'unchanged'
      ? undefined
      : (result.replacementMessages as readonly AgentMessage[]);
  };
};

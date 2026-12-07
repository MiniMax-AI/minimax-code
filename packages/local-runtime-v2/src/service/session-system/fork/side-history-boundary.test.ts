import { describe, expect, it, vi } from 'vitest';
import type { CanonicalHistoryEnvelope } from '../sessions/representation/canonical-history-contract.js';
import { canonicalHistoryRecordEntry } from '../messages/history/mutation/canonical-history-scanner.js';
import { resolveSideHistoryBoundary } from './side-history-boundary.js';

const user: CanonicalHistoryEnvelope = {
  message_id: 'msg-user',
  turn_id: 'turn',
  message: { role: 'user', content: 'question', timestamp: 1 },
};
const call: CanonicalHistoryEnvelope = {
  message_id: 'msg-call',
  turn_id: 'turn',
  message: {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'tool', name: 'task_output', arguments: {} }],
    timestamp: 2,
  },
};
const result: CanonicalHistoryEnvelope = {
  message_id: 'msg-result',
  turn_id: 'turn',
  message: {
    role: 'toolResult',
    toolCallId: 'tool',
    toolName: 'task_output',
    content: [{ type: 'text', text: 'done' }],
    isError: false,
    timestamp: 3,
  },
};
function history(active: readonly CanonicalHistoryEnvelope[]) {
  return { active, activeGeneration: 0, snapshots: [], revision: 'r', activeSettled: false };
}
const noSnapshotRead = async (): Promise<never> => {
  throw new Error('no snapshot should be read');
};

describe('side conversation history boundary', () => {
  it('exposes no boundary for an empty source', async () => {
    await expect(
      resolveSideHistoryBoundary(history([]), undefined, noSnapshotRead),
    ).resolves.toBeUndefined();
  });
  it('keeps a pinned prefix when later tool results arrive', async () => {
    await expect(
      resolveSideHistoryBoundary(history([user, call]), undefined, noSnapshotRead),
    ).resolves.toBe(user.message_id);
    await expect(
      resolveSideHistoryBoundary(history([user, call, result]), user.message_id, noSnapshotRead),
    ).resolves.toBe(user.message_id);
    await expect(
      resolveSideHistoryBoundary(history([user, call, result]), undefined, noSnapshotRead),
    ).resolves.toBe(result.message_id);
  });
  it('rejects a pinned incomplete or missing boundary instead of choosing another', async () => {
    await expect(
      resolveSideHistoryBoundary(history([user, call, result]), call.message_id, noSnapshotRead),
    ).resolves.toBeUndefined();
    await expect(
      resolveSideHistoryBoundary(history([user, call, result]), 'missing', noSnapshotRead),
    ).resolves.toBeUndefined();
  });
  it('reads only the archived generation that holds a pinned prefix after compaction', async () => {
    const records = [user, call, result];
    const archived = {
      ...history([]),
      activeGeneration: 2,
      snapshots: [
        {
          generation: 0,
          fileName: 'g000000000000--older.jsonl',
          revision: 'r0',
          entries: [],
        },
        {
          generation: 1,
          fileName: 'g000000000001--before.jsonl',
          revision: 'r1',
          entries: records.map(canonicalHistoryRecordEntry),
        },
      ],
    };
    const read = vi.fn(async () => records);
    await expect(resolveSideHistoryBoundary(archived, result.message_id, read)).resolves.toBe(
      result.message_id,
    );
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(archived.snapshots[1]);
  });
  it('does not hide corrupt history by falling back to an older prefix', async () => {
    await expect(
      resolveSideHistoryBoundary(history([user, result]), undefined, noSnapshotRead),
    ).rejects.toThrow();
  });
});

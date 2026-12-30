import { describe, expect, it, vi } from 'vitest';
import type { TuiBunnyPort } from '../../src/runtime/port.js';
import {
  TuiBunnySpaceFlow,
  formatBunnyAssignmentDigest,
  resolveBunnySpace,
} from '../../src/tui/features/bunny/space.js';

const spaces = [
  { id: 'default', name: '默认事项' },
  { id: 'ws-a', name: 'ws-b' },
  { id: 'ws-b', name: '发布' },
];

function createFlow() {
  const runtime: TuiBunnyPort = {
    getBunnyViewState: vi.fn(async () => ({ panelOpen: false })),
    reportBunnyViewState: vi.fn(async () => undefined),
    listBunnySpaces: vi.fn(async () => spaces),
    listBunnyArtifacts: vi.fn(async () => ({ artifacts: [], hasMore: false, indexing: false, indexErrorCount: 0, spaces: [] })),
    listBunnyOpenAssignments: vi.fn(async () => []),
  };
  const append = vi.fn();
  return { flow: new TuiBunnySpaceFlow({ runtime, append }), runtime, append };
}

describe('Bunny /space', () => {
  it('prefers an exact id over another space with the same name', () => {
    expect(resolveBunnySpace(spaces, 'ws-b')?.id).toBe('ws-b');
    expect(resolveBunnySpace(spaces, '发布')?.id).toBe('ws-b');
    expect(resolveBunnySpace(spaces, '默认事项')?.id).toBe('default');
    expect(resolveBunnySpace(spaces, 'ws')).toBeUndefined();
  });

  it('reports the selected space, clears it, and re-reports it on submit', async () => {
    const { flow, runtime } = createFlow();

    await flow.execute('发布');
    expect(runtime.reportBunnyViewState).toHaveBeenLastCalledWith({
      panelOpen: true,
      spaceId: 'ws-b',
    });
    flow.reportSelectedSpace();
    expect(runtime.reportBunnyViewState).toHaveBeenLastCalledWith({
      panelOpen: true,
      spaceId: 'ws-b',
    });

    await flow.execute('clear');
    expect(runtime.reportBunnyViewState).toHaveBeenLastCalledWith({ panelOpen: false });
    flow.reportSelectedSpace();
    expect(runtime.reportBunnyViewState).toHaveBeenLastCalledWith({ panelOpen: false });
  });

  it('treats default as the id of an ordinary item, not as clear', async () => {
    const { flow, runtime } = createFlow();

    await flow.execute('default');

    expect(runtime.reportBunnyViewState).toHaveBeenLastCalledWith({
      panelOpen: true,
      spaceId: 'default',
    });
  });

  it('excludes soft-deleted spaces filtered out by the runtime space list (R01)', async () => {
    const { flow, runtime, append } = createFlow();
    vi.mocked(runtime.listBunnySpaces).mockResolvedValueOnce([
      { id: 'ws-a', name: 'ws-b' },
      { id: 'ws-b', name: '发布' },
    ]);

    await flow.execute('默认事项');

    expect(runtime.reportBunnyViewState).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalled();
  });
});

describe('Bunny assignment digest', () => {
  it('labels state and space, and caps the list at eight lines', () => {
    const assignments = Array.from({ length: 9 }, (_, index) => ({
      sessionId: `s-${index}`,
      title: `任务${index}`,
      state: index === 1 ? ('waiting_approval' as const) : ('running' as const),
      ...(index === 0 ? { spaceId: 'ws-b' } : index === 1 ? { spaceId: 'default' } : {}),
    }));

    const lines = formatBunnyAssignmentDigest(assignments, spaces);

    expect(lines).toHaveLength(9);
    expect(lines[0]).toBe('[进行中] 任务0 · 发布');
    expect(lines[1]).toBe('[等你批准] 任务1 · 默认事项');
    expect(lines[2]).toBe('[进行中] 任务2');
    expect(lines[8]).toBe('… 还有更多未结束的任务');
  });
});

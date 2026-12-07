import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { formatProductTime } from '@mavis/shared/product-time';

import type {
  TuiBunnyArtifact,
  TuiBunnyArtifactPage,
  TuiBunnyPort,
  TuiBunnySpace,
} from '../../src/runtime/port.js';
import type { TuiSurfaceHost } from '../../src/tui/shell/surface-host.js';
import {
  TuiBunnyLibraryFlow,
  TuiBunnyLibraryPanel,
} from '../../src/tui/features/bunny/library.js';

const NOW_MS = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

const spaces: readonly TuiBunnySpace[] = [
  { id: 'default', name: 'default', system: true },
  { id: 'ws-a', name: '写作', system: false },
];

function artifact(overrides: Partial<TuiBunnyArtifact> = {}): TuiBunnyArtifact {
  return {
    id: 'a1',
    name: 'report.md',
    path: '/work/ws-a/docs/report.md',
    category: 'document',
    sessionId: 'sess-1',
    sessionTitle: '写周报',
    workspaceDir: '/work/ws-a',
    deliveredAtMs: NOW_MS - 2 * HOUR_MS,
    spaceId: 'ws-a',
    ...overrides,
  };
}

function importedArtifact(): TuiBunnyArtifact {
  return artifact({
    id: 'a2',
    name: 'chart.png',
    path: '/work/ws-a/chart.png',
    category: 'image',
    sessionId: '',
    sessionTitle: '',
    deliveredAtMs: NOW_MS - 3 * DAY_MS,
  });
}

function page(overrides: Partial<TuiBunnyArtifactPage> = {}): TuiBunnyArtifactPage {
  return {
    artifacts: [artifact(), importedArtifact()],
    hasMore: false,
    indexing: false,
    indexErrorCount: 0,
    spaces: [
      { id: 'default', name: '默认事项', count: 0 },
      { id: 'ws-a', name: '写作', count: 2 },
    ],
    ...overrides,
  };
}

function createPanel(
  options: Partial<ConstructorParameters<typeof TuiBunnyLibraryPanel>[0]> = {},
): TuiBunnyLibraryPanel {
  return new TuiBunnyLibraryPanel({
    page: page(),
    onCancel: vi.fn(),
    requestRender: vi.fn(),
    nowMs: () => NOW_MS,
    ...options,
  });
}

function render(panel: TuiBunnyLibraryPanel, width = 100): string {
  return stripVTControlCharacters(panel.render(width).join('\n'));
}

function rowWith(text: string, needle: string): string {
  return text.split('\n').find((line) => line.includes(needle)) ?? '';
}

function deliveredTime(deliveredAtMs: number): string {
  return formatProductTime(deliveredAtMs, {
    preset: 'social-compact',
    locale: 'en',
    nowMs: NOW_MS,
  });
}

function createFlow(
  options: {
    readonly openSession?: (sessionId: string) => Promise<void>;
    readonly currentSessionId?: () => string | undefined;
  } = {},
) {
  const runtime: TuiBunnyPort = {
    getBunnyViewState: vi.fn(async () => ({ panelOpen: false })),
    reportBunnyViewState: vi.fn(async () => undefined),
    listBunnySpaces: vi.fn(async () => spaces),
    listBunnyOpenAssignments: vi.fn(async () => []),
    listBunnyArtifacts: vi.fn(async () => page()),
  };
  const append = vi.fn();
  const pushed: TuiBunnyLibraryPanel[] = [];
  const closes: string[] = [];
  const surfaceHost = {
    pushFeature: (input: { screen: TuiBunnyLibraryPanel }) => {
      pushed.push(input.screen);
      let closed = false;
      return {
        id: input.screen.id,
        close: () => {
          if (closed) return false;
          closed = true;
          closes.push(input.screen.id);
          return true;
        },
        isActive: () => !closed,
      };
    },
  } as unknown as TuiSurfaceHost;
  const flow = new TuiBunnyLibraryFlow({
    runtime,
    append,
    surfaceHost,
    onChanged: vi.fn(),
    nowMs: () => NOW_MS,
    ...options,
  });
  return { flow, runtime, append, pushed, closes };
}

describe('TuiBunnyLibraryPanel', () => {
  it('lists every delivered file with its path, time and delivering Session', () => {
    const text = render(createPanel());

    expect(text).toContain('Library');
    expect(text).toContain('2 files · 2 spaces');
    expect(text).toContain('[Doc] report.md');
    expect(text).toContain('docs/report.md');
    expect(text).toContain(deliveredTime(NOW_MS - 2 * HOUR_MS));
    expect(text).toContain('写周报');
    expect(text).toContain('[Image] chart.png');
    expect(text).toContain(deliveredTime(NOW_MS - 3 * DAY_MS));
    // A file the user imported belongs to no Session, so it is labelled instead.
    expect(text).toContain('imported');
  });

  it('shows a delivered link as a link with its full URL', () => {
    const url = 'https://example.feishu.cn/sheets/X';
    const link = artifact({ id: 'l1', name: '定价表', path: url, category: 'link' });
    const text = render(createPanel({ page: page({ artifacts: [link] }) }), 120);

    expect(rowWith(text, '定价表')).toContain('[Link] 定价表');
    expect(rowWith(text, '定价表')).toContain(url);
  });

  it('says so while older messages are still being indexed', () => {
    expect(render(createPanel())).not.toContain('indexing');
    expect(render(createPanel({ page: page({ indexing: true }) }))).toContain('indexing');
  });

  it('reports an empty library and a truncated one', () => {
    const empty = render(
      createPanel({ page: page({ artifacts: [], spaces: [{ id: 'ws-a', name: '写作', count: 0 }] }) }),
    );
    expect(empty).toContain('0 files · 1 space');
    expect(empty).toContain('No delivered files yet');

    // The panel is a single fixed page with no pager, so it says what is missing instead of
    // `more…`, which reads as a scroll affordance that does not exist.
    const truncated = render(createPanel({ page: page({ hasMore: true }) }));
    expect(truncated).toContain('只显示最近 200 个');
    expect(truncated).not.toContain('more');
  });

  it('reports Sessions whose indexing failed, whose files are missing from the page', () => {
    expect(render(createPanel())).not.toContain('索引失败');
    expect(render(createPanel({ page: page({ indexErrorCount: 2 }) }))).toContain(
      '2 个会话索引失败',
    );
  });

  it('moves the selection and hands the delivering Session over on o', () => {
    const onOpenSession = vi.fn();
    const panel = createPanel({ onOpenSession });

    expect(rowWith(render(panel), 'report.md').startsWith('│ ›')).toBe(true);
    expect(render(panel)).toContain('o open session');

    panel.handleInput('\u001B[B');
    expect(rowWith(render(panel), 'chart.png').startsWith('│ ›')).toBe(true);
    panel.handleInput('\u001B[A');
    expect(rowWith(render(panel), 'report.md').startsWith('│ ›')).toBe(true);

    panel.handleInput('o');
    expect(onOpenSession).toHaveBeenCalledWith('sess-1');

    // A host that cannot open Sessions never advertises the key.
    const readOnly = createPanel();
    readOnly.handleInput('o');
    expect(onOpenSession).toHaveBeenCalledOnce();
    expect(render(readOnly)).not.toContain('o open session');
  });

  it('keeps o inert for an imported file that has no Session', () => {
    const onOpenSession = vi.fn();
    const panel = createPanel({ onOpenSession });

    panel.handleInput('\u001B[B');
    panel.handleInput('o');
    panel.handleInput('O');

    expect(onOpenSession).not.toHaveBeenCalled();
    expect(render(panel)).not.toContain('o open session');
  });

  it('closes on Esc, q and Q', () => {
    const onCancel = vi.fn();
    const panel = createPanel({ onCancel });

    panel.handleInput('\u001B');
    expect(onCancel).toHaveBeenCalledOnce();
    panel.handleInput('q');
    expect(onCancel).toHaveBeenCalledTimes(2);
    panel.handleInput('Q');
    expect(onCancel).toHaveBeenCalledTimes(3);
  });
});

describe('Bunny /library', () => {
  it('lists every space without an argument and one space by name or id', async () => {
    const { flow, runtime, pushed } = createFlow();

    await flow.execute('');
    expect(runtime.listBunnyArtifacts).toHaveBeenCalledWith({ limit: 200 });
    await flow.execute('写作');
    expect(runtime.listBunnyArtifacts).toHaveBeenLastCalledWith({ limit: 200, spaceId: 'ws-a' });
    await flow.execute('ws-a');
    expect(runtime.listBunnyArtifacts).toHaveBeenLastCalledWith({ limit: 200, spaceId: 'ws-a' });
    expect(pushed).toHaveLength(3);
  });

  it('reports an unknown space without asking Runtime for files', async () => {
    const { flow, runtime, append, pushed } = createFlow();

    await flow.execute('不存在的事项');

    expect(runtime.listBunnyArtifacts).not.toHaveBeenCalled();
    expect(pushed).toHaveLength(0);
    expect(append).toHaveBeenCalledWith(expect.stringContaining('没有找到事项'), 'warning');
  });

  it('reports a failed listing instead of opening an empty panel', async () => {
    const { flow, runtime, append, pushed } = createFlow();
    vi.mocked(runtime.listBunnyArtifacts).mockRejectedValueOnce(new Error('runtime down'));

    await flow.execute('');

    expect(pushed).toHaveLength(0);
    expect(append).toHaveBeenCalledWith('资料库操作失败：runtime down', 'error');
  });

  it('closes the library once the Session handover really happened', async () => {
    let currentSessionId: string | undefined;
    const openSession = vi.fn(async (sessionId: string) => {
      currentSessionId = sessionId;
    });
    const { flow, pushed, closes } = createFlow({
      openSession,
      currentSessionId: () => currentSessionId,
    });

    await flow.execute('');
    pushed[0]!.handleInput('o');
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(openSession).toHaveBeenCalledWith('sess-1');
  });

  it('keeps the library open when the Session layer refuses to switch', async () => {
    const openSession = vi.fn(async () => undefined);
    const { flow, pushed, closes } = createFlow({
      openSession,
      currentSessionId: () => 'sess-other',
    });

    await flow.execute('');
    pushed[0]!.handleInput('o');
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith('sess-1'));

    expect(closes).toHaveLength(0);
  });
});

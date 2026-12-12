import { describe, expect, it, vi } from 'vitest';
import { createTranscriptCell, type TranscriptCellUpdate } from '../../src/tui/transcript/model.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';
import { TranscriptVisibilityProjection } from '../../src/tui/transcript/presentation/visibility.js';
import { TranscriptView } from '../../src/tui/transcript/view.js';
import { TranscriptReplayCache } from '../../src/tui/transcript/replay-cache.js';
import { StreamingPresentationPacer } from '../../src/tui/transcript/streaming-presentation.js';
import { TranscriptPresentationController } from '../../src/tui/transcript/presentation/state.js';
import { TuiTurnProjection } from '../../src/tui/controller/projection/turn-projection.js';
import { TuiMainScreen } from '../../src/tui/engine/tui-main-screen.js';
import { TuiChatLayout } from '../../src/tui/shell/chat-layout.js';
import { tuiMarkdownTheme } from '../../src/tui/theme/runtime.js';

function createTranscript(count: number, start = 0) {
  return Array.from({ length: count }, (_, offset) => {
    const index = start + offset;
    return createTranscriptCell({
      id: `message-${index}`,
      turnId: `turn-${index}`,
      kind: 'final-summary',
      status: 'succeeded',
      content: `message ${index}`,
      createdAtMs: index,
    });
  });
}

describe('transcript performance boundaries', () => {
  it('does not serialize stable large cell payloads when the active tail changes', () => {
    const store = new TranscriptStore(createTranscript(3));
    const large = 'long tool output '.repeat(10_000);
    store.upsert({ id: 'message-0', detail: large });
    const view = new TranscriptView(store);
    view.render(80);
    store.upsert({ id: 'message-2', content: 'new tail' });
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(view.render(80).join('\n')).toContain('new tail');
      expect(stringify.mock.calls.some(([value]) => Array.isArray(value) && value.includes(large))).toBe(false);
      expect(view.getPerformanceSnapshot().unitCacheHits).toBe(2);
    } finally {
      stringify.mockRestore();
    }
  });

  it('invalidates versioned cells on deltas, replacement and source switches', () => {
    const first = new TranscriptStore(createTranscript(1));
    const second = new TranscriptStore([{ ...createTranscript(1)[0]!, content: 'other source' }]);
    let source = first;
    const view = new TranscriptView(() => source);
    expect(view.render(80).join('\n')).toContain('message 0');
    first.queueTextDelta('message-0', ' delta');
    first.flushTextDeltas(1);
    expect(view.render(80).join('\n')).toContain('message 0 delta');
    source = second;
    expect(view.render(80).join('\n')).toContain('other source');
    second.clear();
    second.upsert({ ...createTranscript(1)[0]!, content: 'replacement' });
    expect(view.render(80).join('\n')).toContain('replacement');
  });

  it('skips projection when the Runtime-backed source revision is unchanged', () => {
    const store = new TranscriptStore(createTranscript(100));
    const cellAt = vi.spyOn(store, 'cellAt');
    const view = new TranscriptView(store);
    view.render(80);
    cellAt.mockClear();

    view.render(80);

    expect(cellAt).not.toHaveBeenCalled();
  });

  it('keeps projection and render caches bounded for a 12k-cell transcript', () => {
    const store = new TranscriptStore(createTranscript(12_000));
    const view = new TranscriptView(store, {
      maxInitialTurns: 30,
      maxProjectedTurns: 60,
    });

    expect(view.render(80).join('\n')).toContain('message 11999');
    expect(view.getPerformanceSnapshot()).toMatchObject({
      sourceUnits: 12_000,
      projectedUnits: 30,
      renderedUnits: 30,
      hiddenTurns: 11_970,
      projectionVisitedCells: 30,
      unitCacheEntries: 30,
      windowRolls: 0,
    });

    for (const cell of createTranscript(80, 12_000)) store.upsert(cell);
    expect(view.render(80).join('\n')).toContain('message 12079');
    expect(store.snapshot()).toHaveLength(12_080);
    expect(view.getPerformanceSnapshot()).toMatchObject({
      sourceUnits: 12_080,
      projectedUnits: 30,
      renderedUnits: 30,
      hiddenTurns: 12_050,
      projectionVisitedCells: 30,
      unitCacheEntries: 30,
      windowRolls: 1,
    });
  });

  it('reuses stable render units when only one transcript cell changes', () => {
    const store = new TranscriptStore(createTranscript(100));
    const view = new TranscriptView(store);
    view.render(80);

    store.upsert({
      id: 'message-99',
      content: 'message 99 updated',
      updatedAtMs: 101,
    });
    view.render(80);

    expect(view.getPerformanceSnapshot()).toMatchObject({
      projectedUnits: 30,
      unitCacheHits: 29,
      unitCacheMisses: 1,
    });
  });

  it('caps a dense multi-turn projection by cells as well as turns', () => {
    const store = new TranscriptStore(
      createTranscript(12_000).map((cell, index) => ({
        ...cell,
        turnId: `turn-${Math.floor(index / 40)}`,
      })),
    );
    const view = new TranscriptView(store);

    view.render(80);

    expect(view.getPerformanceSnapshot()).toMatchObject({
      sourceUnits: 12_000,
      projectedCells: 1_000,
      projectedUnits: 1_000,
      renderedUnits: 1_000,
      projectionVisitedCells: 1_000,
    });
  });
});

describe('assistant Markdown settlement', () => {
  const answer = [
    'Intro paragraph.',
    '',
    '```ts',
    'const first = 1;',
    '```',
    '',
    'Middle paragraph.',
    '',
    '```ts',
    'const second = 2;',
    '```',
    '',
    'Closing paragraph.',
  ].join('\n');

  function assistant(status: 'running' | 'succeeded') {
    return createTranscriptCell({
      id: 'assistant-1',
      turnId: 'turn-1',
      kind: 'assistant',
      status,
      content: answer,
      createdAtMs: 1,
    });
  }

  it('keeps streamed Markdown when the turn settles instead of rendering it again', () => {
    const store = new TranscriptStore([assistant('running')]);
    const view = new TranscriptView(store);
    view.render(80);
    const highlight = vi.spyOn(tuiMarkdownTheme, 'highlightCode');
    try {
      store.upsert({ id: 'assistant-1', status: 'succeeded' });
      const settled = view.render(80);

      expect(highlight).not.toHaveBeenCalled();
      expect(settled).toEqual(new TranscriptView(new TranscriptStore([assistant('succeeded')])).render(80));
    } finally {
      highlight.mockRestore();
    }
  });
});

describe('streaming assistant presentation pacing', () => {
  function fakeClock() {
    let nowMs = 0;
    const timers: { dueMs: number; callback: () => void }[] = [];
    return {
      timers,
      clock: {
        now: () => nowMs,
        setTimeout: (callback: () => void, delayMs: number) => {
          const timer = { dueMs: nowMs + delayMs, callback };
          timers.push(timer);
          return timer;
        },
        clearTimeout: (handle: unknown) => {
          const index = timers.indexOf(handle as (typeof timers)[number]);
          if (index >= 0) timers.splice(index, 1);
        },
      },
      advance(ms: number) {
        nowMs += ms;
        for (const timer of timers.filter((entry) => entry.dueMs <= nowMs)) {
          timers.splice(timers.indexOf(timer), 1);
          timer.callback();
        }
      },
    };
  }

  function streamingTranscript() {
    return new TranscriptStore([
      createTranscriptCell({
        id: 'assistant-1',
        turnId: 'turn-1',
        kind: 'assistant',
        status: 'running',
        content: 'first',
        createdAtMs: 1,
      }),
      createTranscriptCell({
        id: 'status-1',
        turnId: 'turn-1',
        kind: 'final-summary',
        status: 'succeeded',
        content: 'status one',
        createdAtMs: 2,
      }),
    ]);
  }

  it('re-presents streaming text between commits and delivers the newest text in a trailing frame', () => {
    const time = fakeClock();
    const requestRender = vi.fn();
    const store = streamingTranscript();
    const view = new TranscriptView(store, {
      requestRender,
      streamingPresentationClock: time.clock,
    });
    expect(view.render(80).join('\n')).toContain('first');

    store.upsert({ id: 'assistant-1', content: 'first second' });
    store.upsert({ id: 'status-1', content: 'status two' });
    const held = view.render(80).join('\n');
    // Only the streaming unit is paced; the rest of the transcript is current.
    expect(held).not.toContain('second');
    expect(held).toContain('status two');
    store.upsert({ id: 'assistant-1', content: 'first second third' });
    view.render(80);
    expect(time.timers).toHaveLength(1);

    time.advance(16);
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(view.render(80).join('\n')).toContain('first second third');
  });

  it('shows the complete answer as soon as the reply settles', () => {
    const time = fakeClock();
    const requestRender = vi.fn();
    const store = streamingTranscript();
    const view = new TranscriptView(store, {
      requestRender,
      streamingPresentationClock: time.clock,
    });
    view.render(80);
    store.upsert({ id: 'assistant-1', content: 'first second' });
    view.render(80);

    store.upsert({ id: 'assistant-1', status: 'succeeded', content: 'first second final' });
    expect(view.render(80).join('\n')).toContain('first second final');
    expect(time.timers).toHaveLength(0);
  });

  it('renders streaming text immediately after a width change', () => {
    const time = fakeClock();
    const store = streamingTranscript();
    const view = new TranscriptView(store, {
      requestRender: vi.fn(),
      streamingPresentationClock: time.clock,
    });
    view.render(80);
    store.upsert({ id: 'assistant-1', content: 'first second' });
    expect(view.render(60).join('\n')).toContain('first second');
  });

  it('never holds streaming text when the view cannot schedule a trailing frame', () => {
    const store = streamingTranscript();
    const view = new TranscriptView(store);
    view.render(80);
    store.upsert({ id: 'assistant-1', content: 'first second' });
    expect(view.render(80).join('\n')).toContain('first second');
  });

  it('sizes the hold from the render cost within one frame and a quarter second', () => {
    const time = fakeClock();
    const pacer = new StreamingPresentationPacer(vi.fn(), time.clock);
    const due = (costMs: number) => {
      pacer.commit('unit', 80, ['line'], costMs);
      let elapsed = 0;
      while (pacer.held('unit', 80)) {
        time.advance(1);
        elapsed += 1;
      }
      return elapsed;
    };
    expect(due(1)).toBe(16);
    expect(due(40)).toBe(80);
    expect(due(5_000)).toBe(250);
  });
});

// Full replay after append-only trimming used to highlight every discarded code block again.
it('reuses trimmed code rows on history replay while still reflecting edits and width changes', () => {
  const store = new TranscriptStore(Array.from({ length: 12 }, (_, i) => createTranscriptCell({
    id: `replay-${i}`, turnId: `turn-${i}`, kind: 'assistant', status: 'succeeded',
    content: `Block ${i}\n\n\`\`\`ts\nconst value = ${i};\n\`\`\``, createdAtMs: i,
  })));
  const view = new TranscriptView(store, { appendOnly: () => true, retainedRows: { high: 20, low: 10 } });
  view.render(80);
  view.render(80);
  store.upsert({ id: 'replay-11', content: 'Latest block\n\n```ts\nconst tail = 11;\n```' });
  view.render(80); // A later update prunes the prefix now owned by native history.
  const full = new TranscriptView(store, { maxInitialTurns: 100 }).render(80);
  expect(view.isTrimmed()).toBe(true);
  const highlight = vi.spyOn(tuiMarkdownTheme, 'highlightCode');
  try {
    view.resetNativeHistory();
    expect(view.render(80)).toEqual(full);
    expect(highlight).not.toHaveBeenCalled();
    view.render(80);
    view.render(80);
    store.upsert({ id: 'replay-0', content: 'Edited\n\n```ts\nconst changed = 42;\n```' });
    view.resetNativeHistory();
    expect(view.render(80)).toEqual(new TranscriptView(store, { maxInitialTurns: 100 }).render(80));
    highlight.mockClear();
    view.resetNativeHistory();
    const resized = view.render(40);
    expect(highlight).toHaveBeenCalled();
    expect(resized).toEqual(new TranscriptView(store, { maxInitialTurns: 100 }).render(40));
    view.render(40);
    store.upsert({ id: 'replay-11', content: 'Tail update after resize' });
    view.render(40);
    view.invalidate(); // Theme changes invalidate both live and archived rows.
    highlight.mockClear();
    view.resetNativeHistory();
    const invalidated = view.render(40);
    expect(highlight).toHaveBeenCalled();
    expect(invalidated).toEqual(new TranscriptView(store, { maxInitialTurns: 100 }).render(40));
    view.dispose();
    store.clear();
    store.upsert(createTranscriptCell({ id: 'replay-0', kind: 'assistant', status: 'succeeded', content: 'Replacement session', createdAtMs: 99 }));
    expect(view.render(40).join('\n')).toContain('Replacement session');
    expect(view.render(40).join('\n')).not.toContain('const changed');
  } finally { highlight.mockRestore(); view.dispose(); }
});

it('bounds replay retention by payload and entry count and releases consumed rows', () => {
  const unit = { width: 80, signature: 'settled', lines: ['rendered row'] };
  const countBound = new TranscriptReplayCache(100_000, 2);
  countBound.set('old', unit);
  countBound.set('middle', unit);
  countBound.set('new', unit);
  expect(countBound.take('old')).toBeUndefined();
  expect(countBound.take('middle')).toEqual(unit);
  expect(countBound.take('middle')).toBeUndefined();
  countBound.clear();
  expect(countBound.take('new')).toBeUndefined();
  const payloadBound = new TranscriptReplayCache(1000, 100);
  const large = { ...unit, lines: ['x'.repeat(250)] };
  payloadBound.set('old', large);
  payloadBound.set('new', large);
  expect(payloadBound.take('old')).toBeUndefined();
  expect(payloadBound.take('new')).toEqual(large);
  payloadBound.set('too-large', { ...unit, signature: 's'.repeat(1000) });
  expect(payloadBound.take('too-large')).toBeUndefined();
});

it('does not replay archived rows from a different source after native history reset', () => {
  const makeStore = (label: string) => new TranscriptStore(Array.from({ length: 12 }, (_, i) => createTranscriptCell({
    id: `source-${i}`, turnId: `turn-${i}`, kind: 'assistant', status: 'succeeded',
    content: `${label} ${i}\n\nparagraph`, createdAtMs: i,
  })));
  let source = makeStore('OLD');
  const view = new TranscriptView(() => source, { appendOnly: () => true, retainedRows: { high: 20, low: 10 } });
  view.render(80);
  view.render(80);
  source.upsert({ id: 'source-11', content: 'updated tail' });
  view.render(80);
  expect(view.isTrimmed()).toBe(true);
  source = makeStore('NEW');
  view.resetNativeHistory();
  const result = view.render(80);
  expect(result).toEqual(new TranscriptView(source, { maxInitialTurns: 100 }).render(80));
  expect(result.join('\n')).not.toContain('OLD');
});

describe('long-session production pipeline regressions (#685, #686)', () => {
  it('forwards cellRevision through TranscriptVisibilityProjection and skips snapshot() clones on ordinary streaming deltas', () => {
    const store = new TranscriptStore();
    const visibility = new TranscriptVisibilityProjection(store);
    const turnProjection = new TuiTurnProjection({
      transcript: store,
      now: () => 1_000,
      onChange: () => undefined,
    });
    const view = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
    });
    const largeThinking = 'thinking line '.repeat(2_000);
    const largeToolDetail = 'tool output payload '.repeat(3_000);

    turnProjection.beginTurn('turn-1', 1_000);
    turnProjection.applyStreamEvent('turn-1', {
      type: 'message',
      message: {
        id: 'msg-1',
        turnId: 'turn-1',
        role: 'assistant',
        thinking: largeThinking,
        thinkingDurationMs: 1_200,
        toolCalls: [
          {
            id: 'call-1',
            name: 'run_code',
            status: 2,
            input: '{"description":"batch 1"}',
            output: largeToolDetail,
            durationMs: 500,
          },
        ],
        timestamp: 1_010,
      },
    });
    view.render(100);

    const snapshotSpy = vi.spyOn(store, 'snapshot');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      turnProjection.applyStreamEvent('turn-1', {
        type: 'delta',
        turnId: 'turn-1',
        messageId: 'msg-2',
        role: 'assistant',
        started: true,
        thinking: 'next step reasoning',
        timestamp: 1_020,
      });
      turnProjection.applyStreamEvent('turn-1', {
        type: 'delta',
        turnId: 'turn-1',
        messageId: 'msg-2',
        role: 'assistant',
        toolCalls: [{ id: 'call-2', name: 'run_code', status: 1, input: '{"description":"batch' }],
        timestamp: 1_025,
      });
      expect(snapshotSpy).not.toHaveBeenCalled();

      view.render(100);
      const serializedLarge = stringifySpy.mock.calls.some(
        ([value]) =>
          Array.isArray(value) &&
          (value.includes(largeThinking) || value.includes(largeToolDetail)),
      );
      expect(serializedLarge).toBe(false);
    } finally {
      stringifySpy.mockRestore();
      snapshotSpy.mockRestore();
    }
  });

  it('bounds appendOnly single-turn projection, hoists turnCount reads, and evicts offscreen detail/thinking payloads once trimmed', () => {
    const store = new TranscriptStore();
    const visibility = new TranscriptVisibilityProjection(store);
    const turnProjection = new TuiTurnProjection({
      transcript: store,
      now: () => 1_000,
      onChange: () => undefined,
    });
    const view = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
      appendOnly: () => true,
      retainedRows: { high: 20, low: 10 },
    });
    const turnId = 'turn-proactive-advisor';
    turnProjection.projectOptimisticUserMessage('req-1', 'review all 500 files', 999);
    turnProjection.acceptOptimisticUserMessage('req-1', turnId, 1_000);
    turnProjection.beginTurn(turnId, 1_000);
    store.upsert({
      id: 'permission:denied-1',
      turnId,
      kind: 'permission',
      status: 'resolved',
      title: 'Bash',
      content: 'rm -rf dist',
      detail: 'Denied · rm -rf dist',
      createdAtMs: 1_001,
      updatedAtMs: 1_002,
    });
    store.upsert({
      id: 'shell:exit-1',
      turnId,
      kind: 'shell',
      status: 'failed',
      title: 'exit 2',
      content: 'false',
      detail: 'Command exited with code 2',
      createdAtMs: 1_003,
      updatedAtMs: 1_004,
    });

    for (let step = 1; step <= 30; step += 1) {
      const msgId = `msg-${step}`;
      const runId = `run-${step}`;
      turnProjection.applyStreamEvent(turnId, {
        type: 'message',
        message: {
          id: msgId,
          turnId,
          role: 'assistant',
          thinking: `step ${step} reasoning `.repeat(400),
          thinkingDurationMs: 1_500,
          toolCalls: [
            {
              id: runId,
              name: 'run_code',
              status: 2,
              input: JSON.stringify({ description: `Batch ${step}` }),
              output: `batch ${step} tool detail `.repeat(600),
              durationMs: 300,
            },
            {
              id: `child-${step}`,
              parentToolCallId: runId,
              name: 'read',
              status: step === 2 ? 1 : 2,
              input: JSON.stringify({ path: `file-${step}.md` }),
              output: `file ${step} content `.repeat(400),
              durationMs: 25,
            },
          ],
          timestamp: 1_000 + step * 10,
        },
      });
      view.render(100);
    }

    expect(view.isTrimmed()).toBe(true);
    // Settled cells scrolled past trimmedBeforeCellId release their heavy thinking/detail payloads
    // while retaining summary metadata (durationMs, title, user/assistant prose).
    const firstThinking = store
      .snapshot()
      .find((cell) => cell.kind === 'thinking' && cell.sourceMessageId === 'msg-1');
    expect(firstThinking?.durationMs).toBe(1_500);
    expect(firstThinking?.content).toBe('');
    expect(store.get('tool:turn-proactive-advisor:run-1')?.detail).toBe('');
    expect(store.get('tool:turn-proactive-advisor:child-1')?.detail).toBe('');
    // An unsettled PTC child under a settled run_code parent keeps its detail while still running.
    expect(store.get('tool:turn-proactive-advisor:child-2')?.status).toBe('running');
    expect(store.get('tool:turn-proactive-advisor:child-2')?.detail).toContain('file 2 content');
    // Non-tool receipt cells (permission decisions, shell output) must retain their detail
    // across trimming and native-history replay so denied receipts never flip to approved.
    expect(store.get('permission:denied-1')?.detail).toBe('Denied · rm -rf dist');
    expect(store.get('shell:exit-1')?.detail).toBe('Command exited with code 2');
    const replayView = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
      maxInitialTurns: 100,
      maxCellsPerTurn: 200,
    });
    expect(replayView.render(100).join('\n')).toContain('Denied · rm -rf dist');
    // Active tail cells keep their full payloads.
    expect(store.get('tool:turn-proactive-advisor:run-30')?.detail).toContain(
      'batch 30 tool detail',
    );
    // Neither a pending user prompt at index 0 nor an unsettled PTC child tool before
    // trimmedBeforeCellId may pin the eviction cursor and cause subsequent trims to
    // re-scan already-evicted history cells after that unsettled child.
    const mapGetSpy = vi.spyOn(Map.prototype, 'get');
    try {
      for (let step = 31; step <= 38; step += 1) {
        const runId = `run-${step}`;
        turnProjection.applyStreamEvent(turnId, {
          type: 'message',
          message: {
            id: `msg-${step}`,
            turnId,
            role: 'assistant',
            thinking: `step ${step} reasoning `.repeat(200),
            thinkingDurationMs: 500,
            toolCalls: [{ id: runId, name: 'run_code', status: 2, input: '{}', output: 'ok' }],
            timestamp: 1_000 + step * 10,
          },
        });
        view.render(100);
      }
      expect(
        mapGetSpy.mock.calls.some(([key]) => key === 'tool:turn-proactive-advisor:run-1'),
      ).toBe(false);
      expect(
        mapGetSpy.mock.calls.some(([key]) => key === 'tool:turn-proactive-advisor:run-3'),
      ).toBe(false);
    } finally {
      mapGetSpy.mockRestore();
    }
    // Once that earlier running tool settles, even calling eviction with the same anchor boundary
    // evicts its deferred detail without re-scanning unrelated history cells.
    store.upsert({
      id: 'tool:turn-proactive-advisor:child-2',
      status: 'succeeded',
      updatedAtMs: 1_500,
    } satisfies TranscriptCellUpdate);
    expect(store.evictSettledPayloadsBefore('tool:turn-proactive-advisor:run-20')).toBe(1);
    expect(store.get('tool:turn-proactive-advisor:child-2')?.status).toBe('succeeded');
    expect(store.get('tool:turn-proactive-advisor:child-2')?.detail).toBe('');

    let turnCountReads = 0;
    const readTurnCount = Object.getOwnPropertyDescriptor(
      TranscriptVisibilityProjection.prototype,
      'turnCount',
    )?.get;
    if (!readTurnCount) throw new Error('Missing TranscriptVisibilityProjection.turnCount getter');
    const turnCountSpy = vi.spyOn(visibility, 'turnCount', 'get').mockImplementation(() => {
      turnCountReads += 1;
      return readTurnCount.call(visibility);
    });
    try {
      turnProjection.applyStreamEvent(turnId, {
        type: 'delta',
        turnId,
        messageId: 'msg-39',
        role: 'assistant',
        started: true,
        content: 'tail token',
        timestamp: 2_000,
      });
      view.render(100);
      expect(turnCountReads).toBeLessThanOrEqual(2);
      expect(view.getPerformanceSnapshot().projectionVisitedCells).toBeLessThan(store.length / 2);
    } finally {
      turnCountSpy.mockRestore();
    }
  });

  it('keeps live streaming decode window free of UI render backpressure across a 300-step 50KB PTC turn', async () => {
    const nullComponent = { render: () => [] as string[], invalidate: () => undefined };
    const terminal = {
      columns: 210,
      rows: 55,
      start() {},
      stop() {},
      write() {},
      hideCursor() {},
      showCursor() {},
      clearScreen() {},
      setTitle() {},
    };
    const tui = new TuiMainScreen(terminal as never);
    const store = new TranscriptStore();
    const visibility = new TranscriptVisibilityProjection(store);
    const view = new TranscriptView(visibility, {
      displayModes: new TranscriptPresentationController(),
      appendOnly: () => true,
      requestRender: () => tui.requestRender(),
    });
    const layout = new TuiChatLayout(
      terminal as never,
      {
        surface: () => 'conversation',
        welcome: nullComponent,
        transcript: view,
        interaction: nullComponent,
        activity: nullComponent,
        followUp: nullComponent,
        composer: nullComponent,
        status: nullComponent,
      },
      () => 'document',
    );
    tui.addChild(layout);
    (tui as unknown as { started: boolean }).started = true;
    const turnProjection = new TuiTurnProjection({
      transcript: store,
      now: Date.now,
      onChange: () => tui.requestRender(),
    });
    const turnId = 'turn-long-e2e';
    turnProjection.beginTurn(turnId, Date.now());

    const heavyOutput = 'batch verification output '.repeat(200);
    const heavyThinking = 'verifying invariants '.repeat(100);
    for (let step = 1; step <= 300; step += 1) {
      const runId = `run-${step}`;
      const calls = [
        {
          id: runId,
          name: 'run_code',
          status: 2,
          input: JSON.stringify({ description: `Step ${step}` }),
          output: heavyOutput,
          durationMs: 400,
        },
        ...Array.from({ length: 6 }, (_, c) => ({
          id: `child-${step}-${c}`,
          parentToolCallId: runId,
          name: 'read',
          status: 2,
          input: JSON.stringify({ path: `doc-${step}-${c}.md` }),
          output: heavyOutput,
          durationMs: 20,
        })),
      ];
      turnProjection.applyStreamEvent(turnId, {
        type: 'message',
        message: {
          id: `msg-${step}`,
          turnId,
          role: 'assistant',
          thinking: heavyThinking,
          thinkingDurationMs: 1_000,
          toolCalls: calls,
          timestamp: Date.now(),
        },
      });
      if (step === 1) tui.renderNow();
    }
    tui.renderNow();
    tui.renderNow();

    const snapshotSpy = vi.spyOn(store, 'snapshot');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let maxFrameMisses = 0;
    let minFrameHits = Number.POSITIVE_INFINITY;
    const origDoRender = (tui as unknown as { doRender: () => void }).doRender.bind(tui);
    (tui as unknown as { doRender: () => void }).doRender = () => {
      origDoRender();
      const perf = view.getPerformanceSnapshot();
      maxFrameMisses = Math.max(maxFrameMisses, perf.unitCacheMisses);
      minFrameHits = Math.min(minFrameHits, perf.unitCacheHits);
    };

    try {
      for (let index = 1; index <= 40; index += 1) {
        turnProjection.applyStreamEvent(turnId, {
          type: 'delta',
          turnId,
          messageId: 'msg-live',
          role: 'assistant',
          ...(index === 1 ? { started: true } : {}),
          thinking: `live token ${index} `,
          timestamp: 100_000 + index,
        });
        if (index % 8 === 0) tui.renderNow();
      }
      tui.stop({ preserveScreen: true });

      // Load-independent O(1) streaming invariants across a 300-step (~2,100-row) turn:
      // 0 transcript snapshot clones, 0 historical payload JSON serializations, and full
      // unit-cache reuse for all 300 settled steps on every interleaved frame.
      expect(snapshotSpy).not.toHaveBeenCalled();
      const serializedHistoricalPayload = stringifySpy.mock.calls.some(
        ([value]) =>
          Array.isArray(value) && (value.includes(heavyOutput) || value.includes(heavyThinking)),
      );
      expect(serializedHistoricalPayload).toBe(false);
      expect(minFrameHits).toBeGreaterThanOrEqual(300 * 2 - 1);
      expect(maxFrameMisses).toBeLessThanOrEqual(3);
    } finally {
      stringifySpy.mockRestore();
      snapshotSpy.mockRestore();
    }
  }, 30_000);
});

import { describe, expect, it, vi } from 'vitest';
import { TuiCommandFlow } from '../../../../../src/tui/controller/product/command-flow.js';
import {
  bunnyContextResetText,
  createTuiBunnyContextResetCommand,
  resolveTuiBunnyContextResetPort,
} from '../../../../../src/tui/features/bunny/context-reset.js';
import type { TuiSubmissionSeed } from '../../../../../src/tui/features/composer/submission.js';
import { waitFor } from '../../../../helpers/wait-for.js';
import { TuiTurnProjection } from '../../../../../src/tui/controller/projection/turn-projection.js';
import { TranscriptStore } from '../../../../../src/tui/transcript/store.js';
import { TranscriptView } from '../../../../../src/tui/transcript/view.js';
import { normalizeTuiMessage } from '../../../../../src/runtime/stream-events.js';
import { createTuiCommandCatalog } from '../../../../../src/tui/commands/catalog.js';
import {
  createTuiAutocomplete,
  unlistedInputCommandNames,
} from '../../../../../src/tui/controller/run/active-run-flow.js';
import { Editor } from '../../../../../src/tui/widgets/editor/editor.js';

const BUNNY_CONTEXT_RESET_WRITE_FAILED = bunnyContextResetText('writeFailed');
const BUNNY_NEW_COMMAND_HINT = bunnyContextResetText('newHint');
const BUNNY_CONTEXT_RESET_DIVIDER = bunnyContextResetText('divider');

interface HarnessOptions {
  /** Bunny is the default Agent: the app hands the command flow a reset port. */
  readonly bunny: boolean;
  readonly live?: boolean;
  readonly queuedCount?: number;
  readonly requestCompaction?: (...args: unknown[]) => Promise<unknown>;
}

const screenshot = {
  id: 'shot-10',
  fileName: 'shot.png',
  mimeType: 'image/png',
  path: '/tmp/shot.png',
};

function createHarness(options: HarnessOptions) {
  const state = { live: options.live ?? false };
  const requestCompaction = vi.fn(
    options.requestCompaction ??
      (async () => {
        // The runtime stops a running Turn before it answers the reset.
        state.live = false;
        return { success: true };
      }),
  );
  const append = vi.fn();
  const setHint = vi.fn();
  const controllerSubmit = vi.fn(async () => 'succeeded' as const);
  const reconcileOwnerHistory = vi.fn(async () => true);
  const startNew = vi.fn();
  const abortLiveTurn = vi.fn(async () => true);
  const enqueue = vi.fn(async () => 'queue-item-2');
  const restoreSubmittedDraft = vi.fn();
  const restoreSubmission = vi.fn();
  const editor = {
    setText: vi.fn(),
    captureDraft: vi.fn(() => ({
      schemaVersion: 1,
      text: '',
      cursor: 0,
      pastes: [],
      pasteCounter: 0,
    })),
    restoreSubmittedDraft,
  };
  const flow = new TuiCommandFlow({
    workspaceDir: '/workspace',
    ...(options.bunny
      ? {
          bunnyContextReset: resolveTuiBunnyContextResetPort(
            { requestCompaction } as never,
            'bunny',
          ),
        }
      : {}),
    controller: {
      snapshot: vi.fn(() => ({
        status: state.live ? ('running' as const) : ('idle' as const),
        sessions: [],
        session: { sessionId: 'bunny-main' },
      })),
      submit: controllerSubmit,
      refreshSessionMetadata: vi.fn(async () => undefined),
      requireLoginForAgentAction: vi.fn(async () => undefined),
      reconcileOwnerHistory,
      hasInProcessRun: () => false,
    } as never,
    activeRunFlow: {} as never,
    featureFlow: {
      skillCommands: () => [],
      waitForWelcomeModelSelection: vi.fn(async () => undefined),
      applyPendingModelSelection: vi.fn(async () => undefined),
    } as never,
    feedbackFlow: {} as never,
    sessionMutationFlow: {
      startHistory: vi.fn(),
      startFork: vi.fn(),
      startRewind: vi.fn(),
      startEdit: vi.fn(),
      isEditing: () => false,
      submitEdit: async () => undefined,
      settleEditResubmit: vi.fn(),
    },
    updateFlow: {} as never,
    interactionFlow: {
      handleCommand: vi.fn(async () => false),
      hasPending: vi.fn(() => false),
    } as never,
    sessionFlow: { startNew } as never,
    queueFlow: { beginAdmission: vi.fn(), cancelAdmission: vi.fn(), enqueue } as never,
    composerDraft: {
      hasContent: vi.fn(() => false),
      capture: vi.fn(() => ({ attachments: [] })),
      reserveSubmission: vi.fn(),
      restoreSubmission,
      completeSubmission: vi.fn(async () => undefined),
    } as never,
    workspaceRoots: { additionalDirectories: () => [] } as never,
    runProjection: {
      snapshot: () => ({ queuedCount: options.queuedCount ?? 0, queuePaused: false }),
    } as never,
    editor: editor as never,
    surface: {} as never,
    surfaceHost: { setChatFocus: vi.fn() } as never,
    queueEnabled: true,
    liveRunId: () => (state.live ? 'run-live' : undefined),
    runtimeStopping: () => false,
    abortLiveTurn,
    leaveUi: vi.fn(async () => undefined),
    whenReady: vi.fn(async () => undefined),
    append,
    setHint,
    onChanged: vi.fn(),
  });
  /** Enter in the composer: the input flow always submits with the captured draft as the seed. */
  const enter = (text: string, attachments: readonly unknown[] = []) => {
    const seed = {
      sessionId: 'bunny-main',
      editor: { schemaVersion: 1, text, cursor: text.length, pastes: [], pasteCounter: 0 },
      resources: { attachments },
    } as unknown as TuiSubmissionSeed;
    return flow.submit(text, seed);
  };
  const shown = () => [...append.mock.calls, ...setHint.mock.calls].map(([text]) => text);
  return {
    flow,
    state,
    enter,
    shown,
    append,
    requestCompaction,
    controllerSubmit,
    reconcileOwnerHistory,
    startNew,
    abortLiveTurn,
    enqueue,
    restoreSubmittedDraft,
    restoreSubmission,
  };
}

const commandNames = (flow: TuiCommandFlow) => flow.catalog.slashCommands.map(({ name }) => name);

describe('Bunny /new-bunny in the TUI', () => {
  it('is not a command outside Bunny: the input goes out like any other unregistered slash text', async () => {
    const ordinary = createHarness({ bunny: false });
    expect(commandNames(ordinary.flow)).not.toContain('new-bunny');

    await ordinary.enter('/new-bunny x10');
    await ordinary.enter('/abc10 x10');

    expect(ordinary.requestCompaction).not.toHaveBeenCalled();
    expect(ordinary.controllerSubmit.mock.calls.map(([content]) => content)).toEqual([
      '/new-bunny x10',
      '/abc10 x10',
    ]);
  });

  it('is listed in the Bunny command catalog with its description, also while Bunny runs', () => {
    const bunny = createHarness({ bunny: true, live: true });
    expect(bunny.flow.catalog.slashCommands).toContainEqual(
      expect.objectContaining({
        name: 'new-bunny',
        description: bunnyContextResetText('commandDescription'),
      }),
    );
  });

  it('does not offer /new or /clear in the Bunny command catalog, idle or running', () => {
    for (const live of [false, true]) {
      const names = commandNames(createHarness({ bunny: true, live }).flow);
      expect(names).not.toContain('new');
      expect(names).not.toContain('clear');
    }
    expect(commandNames(createHarness({ bunny: false }).flow)).toContain('new');
  });

  it('keeps attachments of a bare /new-bunny in the composer instead of sending them', async () => {
    const bunny = createHarness({ bunny: true });

    await expect(bunny.enter('/new-bunny', [screenshot])).resolves.toBe('consumed');

    expect(bunny.requestCompaction).toHaveBeenCalledOnce();
    expect(bunny.restoreSubmission).toHaveBeenCalledWith({ attachments: [screenshot] });
    expect(bunny.controllerSubmit).not.toHaveBeenCalled();
    expect(bunny.enqueue).not.toHaveBeenCalled();
  });

  it('resets a running Bunny turn, shows the divider from history and then sends the message', async () => {
    const bunny = createHarness({ bunny: true, live: true });

    await expect(bunny.enter('/new-bunny 继续Y10')).resolves.toBe('consumed');

    expect(bunny.requestCompaction).toHaveBeenCalledWith(
      'bunny-main',
      'bunny',
      undefined,
      'bunny_user_reset',
    );
    expect(bunny.abortLiveTurn).not.toHaveBeenCalled();
    expect(bunny.shown().join('\n')).not.toMatch(/Stop the running turn/u);
    // The divider is a durable runtime row: the history is re-read to show it.
    expect(bunny.reconcileOwnerHistory).toHaveBeenCalled();
    await waitFor(() => expect(bunny.controllerSubmit).toHaveBeenCalledOnce());
    expect(bunny.controllerSubmit.mock.calls[0]?.[0]).toBe('继续Y10');
    expect(bunny.requestCompaction.mock.invocationCallOrder[0]).toBeLessThan(
      bunny.controllerSubmit.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('queues the message behind a message that was already waiting', async () => {
    const bunny = createHarness({ bunny: true, queuedCount: 1 });

    await bunny.enter('/new-bunny 继续Y10');

    await waitFor(() => expect(bunny.enqueue).toHaveBeenCalledOnce());
    expect(bunny.enqueue.mock.calls[0]?.[0]).toBe('继续Y10');
    expect(bunny.controllerSubmit).not.toHaveBeenCalled();
  });

  it('reports a file write failure and keeps the command in the composer', async () => {
    const bunny = createHarness({
      bunny: true,
      requestCompaction: async () => {
        throw Object.assign(new Error('write failed'), { key: 'local_bunny_reset_write_failed' });
      },
    });

    await expect(bunny.enter('/new-bunny 继续Y10')).resolves.toBe('retained');

    expect(bunny.append).toHaveBeenCalledWith(BUNNY_CONTEXT_RESET_WRITE_FAILED, 'error');
    expect(bunny.restoreSubmittedDraft).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/new-bunny 继续Y10' }),
    );
    expect(bunny.controllerSubmit).not.toHaveBeenCalled();
    expect(bunny.reconcileOwnerHistory).not.toHaveBeenCalled();
  });

  it('shows the existing action failure when the reset request itself fails', async () => {
    const bunny = createHarness({
      bunny: true,
      requestCompaction: async () => {
        throw new Error('Runtime is unavailable');
      },
    });

    await expect(bunny.enter('/new-bunny 继续Y10')).resolves.toBe('retained');

    expect(bunny.append).toHaveBeenCalledWith(
      "Couldn't complete this action: Runtime is unavailable. Retry.",
      'error',
    );
    expect(bunny.append).not.toHaveBeenCalledWith(BUNNY_CONTEXT_RESET_WRITE_FAILED, 'error');
    expect(bunny.controllerSubmit).not.toHaveBeenCalled();
  });

  it('sends one reset request when the command is entered again while it runs', async () => {
    let finish: (() => void) | undefined;
    const bunny = createHarness({
      bunny: true,
      requestCompaction: () =>
        new Promise((resolve) => {
          finish = () => resolve({ success: true });
        }),
    });

    const first = bunny.enter('/new-bunny');
    const second = bunny.enter('/new-bunny');
    await waitFor(() => expect(finish).toBeDefined());
    finish?.();
    await Promise.all([first, second]);

    expect(bunny.requestCompaction).toHaveBeenCalledOnce();
    expect(bunny.controllerSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ['/new', false],
    ['/clear', false],
    ['/new', true],
    ['/clear', true],
  ])('answers %s (running: %s) with the /new-bunny hint only', async (command, live) => {
    const bunny = createHarness({ bunny: true, live });

    await expect(bunny.enter(command)).resolves.toBe('consumed');

    expect(bunny.append).toHaveBeenCalledWith(BUNNY_NEW_COMMAND_HINT, 'warning');
    expect(bunny.startNew).not.toHaveBeenCalled();
    expect(bunny.abortLiveTurn).not.toHaveBeenCalled();
    expect(bunny.requestCompaction).not.toHaveBeenCalled();
    expect(bunny.controllerSubmit).not.toHaveBeenCalled();
  });

  it('keeps /new as a new session outside Bunny', async () => {
    const ordinary = createHarness({ bunny: false });

    await ordinary.enter('/new');

    expect(ordinary.startNew).toHaveBeenCalledOnce();
    expect(ordinary.append).not.toHaveBeenCalledWith(BUNNY_NEW_COMMAND_HINT, 'warning');
  });
});

describe('Bunny /new in the TUI composer', () => {
  function bunnyComposer() {
    const catalog = createTuiCommandCatalog(
      [createTuiBunnyContextResetCommand(vi.fn())],
      { new: vi.fn() },
      () => ({
        hasSession: true,
        hasParentSession: false,
        managedTokenPresent: true,
        queueEnabled: true,
        hasLiveRun: false,
        queuedCount: 0,
        canRetry: false,
        bunnyContextReset: true,
      }),
    );
    const listed = catalog.searchableCommands;
    const identity = (text: string) => text;
    const editor = new Editor(
      { terminal: { rows: 24 }, requestRender: vi.fn() },
      {
        borderColor: identity,
        selectList: {
          selectedPrefix: identity,
          selectedText: identity,
          description: identity,
          scrollInfo: identity,
          noMatch: identity,
        },
      },
    );
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.setAutocompleteProvider(
      createTuiAutocomplete(listed, [], '/workspace', undefined, undefined, [
        ...unlistedInputCommandNames(catalog, listed),
      ]),
    );
    return { editor, submit };
  }

  it.each(['/new', '/clear'])(
    'submits a typed %s as typed while new-bunny is suggested',
    async (command) => {
      const { editor, submit } = bunnyComposer();
      for (const key of command) editor.handleInput(key);
      if (command === '/new') {
        await vi.waitFor(() => expect(editor.render(90).join('\n')).toContain('new-bunny'));
      }

      editor.handleInput('\r');

      expect(submit).toHaveBeenCalledWith(command, expect.anything());
    },
  );

  it('still completes new-bunny from a longer prefix', async () => {
    const { editor, submit } = bunnyComposer();
    for (const key of '/new-') editor.handleInput(key);
    await vi.waitFor(() => expect(editor.render(90).join('\n')).toContain('new-bunny'));

    editor.handleInput('\r');

    expect(editor.getText().trimEnd() || submit.mock.calls[0]?.[0]).toMatch(/^\/new-bunny/u);
  });
});

describe('Bunny context reset copy in the TUI', () => {
  it('follows the system locale and falls back to English', () => {
    expect(bunnyContextResetText('commandDescription', 'zh-CN')).toBe(
      '开始一段新对话',
    );
    expect(bunnyContextResetText('commandDescription', 'en-US')).toBe(
      'Start a fresh conversation',
    );
    expect(bunnyContextResetText('divider', 'zh-CN')).toBe(
      '新对话',
    );
    expect(bunnyContextResetText('newHint', 'zh-Hans-CN')).toBe(
      '输入 /new-bunny 开始新对话',
    );
    expect(bunnyContextResetText('writeFailed', 'zh-CN')).toBe(
      '无法开始新对话。请检查磁盘空间、文件权限及占用情况。',
    );
    expect(bunnyContextResetText('divider', 'en-US')).toBe(
      'New chat',
    );
    expect(bunnyContextResetText('newHint', 'fr-FR')).toBe(
      'Type /new-bunny to start fresh with Bunny',
    );
    expect(bunnyContextResetText('writeFailed', 'en')).toBe(
      'Could not start fresh. Check your disk space, file permissions and whether a file is in use.',
    );
  });
});

describe('Bunny context reset divider in the TUI transcript', () => {
  it('shows the runtime divider row between the turns before and after the reset', () => {
    const transcript = new TranscriptStore();
    const projection = new TuiTurnProjection({ transcript, now: () => 50, onChange: vi.fn() });
    projection.hydrateHistory(
      [
        { id: 'u1', turnId: 't1', role: 'user', content: 'A10 question', timestamp: 10 },
        { id: 'a1', turnId: 't1', role: 'assistant', content: 'A10 answer', timestamp: 11 },
        {
          id: 'reset-1',
          role: 'system',
          kind: 'context_reset',
          msg_content: BUNNY_CONTEXT_RESET_DIVIDER,
          timestamp: 20,
        },
        { id: 'u2', turnId: 't2', role: 'user', content: '继续Y10', timestamp: 30 },
      ].map((raw) => normalizeTuiMessage(raw)),
    );

    const lines = new TranscriptView(() => transcript.snapshot())
      .render(80)
      .map((line) => line.replace(/\u001B\[[0-9;]*m/gu, ''));
    const at = (text: string) => lines.findIndex((line) => line.includes(text));
    const divider = at(BUNNY_CONTEXT_RESET_DIVIDER);
    expect(divider).toBeGreaterThan(at('A10 answer'));
    expect(at('继续Y10')).toBeGreaterThan(divider);
    expect(lines[divider]).toContain(`─ ${BUNNY_CONTEXT_RESET_DIVIDER} ─`);
    expect(lines.filter((line) => line.includes(BUNNY_CONTEXT_RESET_DIVIDER))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('Context compacted');
  });
});

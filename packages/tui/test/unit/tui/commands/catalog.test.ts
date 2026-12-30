import { describe, expect, it, vi } from 'vitest';
import {
  createTuiCommandCatalog,
  type TuiCommandContribution,
} from '../../../../src/tui/commands/catalog.js';

describe('Minimax Code TUI command catalog', () => {
  const activeContext = {
    hasSession: true,
    hasParentSession: true,
    managedTokenPresent: true,
    queueEnabled: true,
    hasLiveRun: true,
    hasPendingInteraction: false,
    queuedCount: 1,
  };
  const idleContext = { ...activeContext, hasLiveRun: false };

  it('allows /statusline during a turn but never over a pending interaction or in side mode', async () => {
    const statusline = vi.fn();
    let context = { ...activeContext, sideMode: false };
    const catalog = createTuiCommandCatalog([], { statusline }, () => context);
    expect(catalog.resolve('/statusline')?.readiness).toBe('immediate');
    await expect(catalog.dispatch('/statusline')).resolves.toEqual({ status: 'handled' });
    context = { ...context, hasPendingInteraction: true };
    await expect(catalog.dispatch('/statusline')).resolves.toMatchObject({ status: 'unavailable' });
    context = { ...context, hasPendingInteraction: false, sideMode: true };
    await expect(catalog.dispatch('/statusline')).resolves.toMatchObject({ status: 'unavailable' });
    expect(statusline).toHaveBeenCalledOnce();
  });

  it.each(['zh-CN'])(
    'keeps built-in command copy in English under system locale %s',
    async (locale) => {
      const options = new Intl.DateTimeFormat().resolvedOptions();
      const localeSpy = vi
        .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
        .mockReturnValue({ ...options, locale });
      vi.resetModules();
      try {
        // Command sources are initialized when the catalog module loads.
        const { createTuiCommandCatalog: createCatalog } = await import(
          '../../../../src/tui/commands/catalog.js'
        );
        const catalog = createCatalog([], {}, () => idleContext);
        for (const command of catalog.commands) {
          expect(command.description).not.toMatch(/\p{Script=Han}/u);
          expect(command.unavailableReason ?? '').not.toMatch(/\p{Script=Han}/u);
        }
        for (const name of ['history', 'fork', 'rewind', 'edit']) {
          expect(catalog.slashCommands).toContainEqual(
            expect.objectContaining({ name, description: expect.stringMatching(/[A-Za-z]/) }),
          );
        }
      } finally {
        localeSpy.mockRestore();
        vi.resetModules();
      }
    },
    // Resetting modules reloads the full command graph; shared CI workers need extra headroom.
    15_000,
  );

  it('adds extension commands while preserving built-in-first discoverability', () => {
    const catalog = createTuiCommandCatalog(
      [
        {
          id: 'extension/example',
          order: 1000,
          source: {
            name: 'doctor-runtime',
            description: 'Inspect the extension Runtime',
            category: 'Runtime',
          },
        },
      ],
      {},
      () => activeContext,
    );

    expect(catalog.commands.at(-1)?.name).toBe('doctor-runtime');
    expect(catalog.discoverableCommands.at(-1)?.name).toBe('doctor-runtime');
    expect(catalog.slashCommands.at(-1)?.name).toBe('doctor-runtime');
    expect(catalog.commands.find((command) => command.name === 'help')).toBeDefined();
    for (const forbiddenCommand of ['git', 'changes', 'projects']) {
      expect(catalog.commands.map((command) => command.name)).not.toContain(forbiddenCommand);
    }
    expect(catalog.searchableCommands.map((command) => command.name)).toContain('add-dir');
    expect(catalog.discoverableCommands.map((command) => command.name)).toContain('transcript');
    expect(catalog.discoverableCommands.map((command) => command.name)).toContain('tasks');
    expect(catalog.discoverableCommands.map((command) => command.name)).not.toContain('background');
    expect(catalog.discoverableCommands.map((command) => command.name)).toContain('plugins');
    for (const forbiddenCommand of [
      'attach',
      'attachments',
      'detach',
      'dir',
      'directories',
      'detach-dir',
      'paste-image',
      'diff',
      'tool',
      'tools',
    ]) {
      expect(catalog.discoverableCommands.map((command) => command.name)).not.toContain(
        forbiddenCommand,
      );
    }
    for (const forbiddenCommand of [
      'attach',
      'attachments',
      'detach',
      'dir',
      'directories',
      'detach-dir',
      'paste-image',
    ]) {
      expect(catalog.commands.map((command) => command.name)).not.toContain(forbiddenCommand);
    }
    expect(catalog.commands.map((command) => command.name)).toContain('steer');
    expect(catalog.discoverableCommands.map((command) => command.name)).toContain('steer');
    expect(catalog.slashCommands.map((command) => command.name)).toContain('steer');
    expect(catalog.slashCommands).toContainEqual({
      name: 'copy',
      description: 'Copy last response as Markdown',
    });
    expect(catalog.discoverableCommands.map((command) => command.name)).toEqual(
      expect.arrayContaining(['plan', 'permission']),
    );
    expect(catalog.commands.find((command) => command.name === 'plan')?.shortcut).toBe('Shift+Tab');
    expect(catalog.commands.find((command) => command.name === 'permission')?.shortcut).toBe(
      'Alt+M',
    );
    for (const forbiddenCommand of ['ask-send', 'ask-cancel']) {
      expect(catalog.commands.map((command) => command.name)).not.toContain(forbiddenCommand);
    }
    for (const forbiddenCommand of ['send-now', 'retry']) {
      expect(catalog.activeRunCommands.map((command) => command.name)).not.toContain(
        forbiddenCommand,
      );
    }
  });

  it('restricts side mode to the side-mode command surface at both visibility and dispatch', async () => {
    const sideContext = { ...idleContext, sideMode: true, hasParentSession: true };
    const sessionsHandler = vi.fn();
    const statusHandler = vi.fn();
    const catalog = createTuiCommandCatalog(
      [],
      { sessions: sessionsHandler, status: statusHandler },
      () => sideContext,
    );
    const discoverableNames = catalog.discoverableCommands.map((command) => command.name);

    // /side is the primary command and /btw is its alias on the main surface.
    const mainHandler = vi.fn();
    const mainCatalog = createTuiCommandCatalog([], { side: mainHandler }, () => idleContext);
    expect(mainCatalog.discoverableCommands.map((c) => c.name)).toContain('side');
    expect(mainCatalog.discoverableCommands.map((c) => c.name)).not.toContain('btw');
    expect(mainCatalog.commands.find((c) => c.name === 'side')?.aliases).toEqual(['btw']);
    await expect(mainCatalog.dispatch('/side primary question')).resolves.toMatchObject({
      status: 'handled',
    });
    await expect(mainCatalog.dispatch('/btw alias question')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(mainHandler).toHaveBeenCalledTimes(2);

    // /parent stays discoverable as the explicit way back to the main
    // conversation; it mirrors Ctrl+/ rather than closing the pair.
    expect(discoverableNames).toEqual(
      expect.arrayContaining(['status', 'usage', 'transcript', 'copy', 'parent']),
    );
    for (const forbiddenCommand of ['sessions', 'fork', 'rewind', 'quit', 'permission', 'side']) {
      expect(discoverableNames).not.toContain(forbiddenCommand);
    }

    // Hidden must also mean not executable: typing the command directly is
    // refused before any handler runs, and the copy explains the exit path.
    const blocked = await catalog.dispatch('/sessions');
    expect(blocked).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining(
        'unavailable in side conversations. Press Ctrl+C to return to the main session first.',
      ),
    });
    expect(sessionsHandler).not.toHaveBeenCalled();

    const renameBlocked = await catalog.dispatch('/rename');
    expect(renameBlocked).toMatchObject({
      status: 'unavailable',
      reason: 'Side conversations are ephemeral and cannot be renamed.',
    });

    const allowed = await catalog.dispatch('/status');
    expect(allowed).toMatchObject({ status: 'handled' });
    expect(statusHandler).toHaveBeenCalledOnce();
  });

  it('lets a side conversation retry its own failed response', async () => {
    // A failed side response prints "Run /retry", so side mode must honor it
    // instead of telling the user to return to the main session.
    let sideContext = { ...idleContext, sideMode: true, hasParentSession: true, canRetry: true };
    const retryHandler = vi.fn();
    const catalog = createTuiCommandCatalog([], { retry: retryHandler }, () => sideContext);

    expect(catalog.discoverableCommands.map((command) => command.name)).toContain('retry');
    await expect(catalog.dispatch('/retry')).resolves.toMatchObject({ status: 'handled' });
    expect(retryHandler).toHaveBeenCalledOnce();

    sideContext = { ...sideContext, canRetry: false };
    await expect(catalog.dispatch('/retry')).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'There is no failed response to retry in this Session.',
    });
    expect(retryHandler).toHaveBeenCalledOnce();
  });

  it('lets a side conversation run diagnostics and send feedback in place', async () => {
    const sideContext = { ...idleContext, sideMode: true, hasParentSession: true };
    const doctorHandler = vi.fn();
    const feedbackHandler = vi.fn();
    const quitHandler = vi.fn();
    const catalog = createTuiCommandCatalog(
      [],
      { doctor: doctorHandler, feedback: feedbackHandler, quit: quitHandler },
      () => sideContext,
    );

    await expect(catalog.dispatch('/doctor')).resolves.toMatchObject({ status: 'handled' });
    await expect(catalog.dispatch('/feedback side reply failed')).resolves.toMatchObject({
      status: 'handled',
    });
    expect(doctorHandler).toHaveBeenCalledOnce();
    expect(feedbackHandler).toHaveBeenCalledOnce();

    // /quit stays blocked: leaving from the side view would abort only the
    // side Turn and skip side cleanup, unlike quitting from the main view.
    await expect(catalog.dispatch('/quit')).resolves.toMatchObject({ status: 'unavailable' });
    expect(quitHandler).not.toHaveBeenCalled();
  });

  it('shows only commands that are useful in the current context', () => {
    const catalog = createTuiCommandCatalog();
    const commandNames = catalog.commands.map((command) => command.name);
    const discoverableNames = catalog.discoverableCommands.map((command) => command.name);

    expect(discoverableNames).toEqual(
      expect.arrayContaining(['login', 'quit', 'sessions', 'usage']),
    );
    for (const forbiddenCommand of [
      'logout',
      'agents',
      'parent',
      'queue',
      'tasks',
      'transcript',
      'copy',
    ]) {
      expect(discoverableNames).not.toContain(forbiddenCommand);
    }
    expect(commandNames).not.toContain('resume');
    expect(catalog.commands.find((command) => command.name === 'sessions')?.aliases).toContain(
      'resume',
    );
    for (const forbiddenCommand of ['agents', 'team']) {
      expect(commandNames).not.toContain(forbiddenCommand);
    }
    expect(discoverableNames).not.toContain('theme');
    for (const forbiddenCommand of ['rename', 'fork', 'rewind', 'archive']) {
      expect(discoverableNames).not.toContain(forbiddenCommand);
    }
    expect(commandNames).toEqual(expect.arrayContaining(['rename', 'archive']));
    expect(commandNames).toContain('fork');
    expect(commandNames).toContain('rewind');
    expect(commandNames).toContain('history');
  });

  it('declares narrow readiness only for commands that can safely bypass full hydration', () => {
    const catalog = createTuiCommandCatalog();

    expect(catalog.resolve('/help')).toMatchObject({ readiness: 'immediate' });
    expect(catalog.resolve('/status')).toMatchObject({
      readiness: 'controller',
      preparingHint: 'Loading account status…',
    });
    expect(catalog.resolve('/doctor')).toMatchObject({
      readiness: 'immediate',
      preparingHint: 'Loading configuration check…',
    });
    expect(catalog.resolve('/stop')).toMatchObject({ readiness: 'immediate' });
    expect(catalog.resolve('/exit')).toMatchObject({ name: 'quit', readiness: 'immediate' });
    expect(catalog.resolve('/hotkeys')).toMatchObject({
      description: 'View and customize TUI keyboard shortcuts',
      runAvailability: 'idle',
      unavailableReason: 'Stop the active Turn before opening TUI keyboard shortcuts.',
    });
    expect(catalog.resolve('/reload')).toMatchObject({
      runAvailability: 'idle',
      unavailableReason: 'Stop the active Turn before reloading TUI configuration.',
    });
    expect(catalog.resolve('/new')?.readiness).toBeUndefined();
    expect(catalog.resolve('/missing')).toBeUndefined();
  });

  it('discovers /goal before a Session exists and dispatches its objective arguments', async () => {
    const manageGoal = vi.fn(async () => undefined);
    const catalog = createTuiCommandCatalog([], { goal: manageGoal });

    expect(catalog.slashCommands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'goal',
          argumentHint: '<objective | action>',
        }),
      ]),
    );
    await expect(catalog.dispatch('/goal ship the TUI')).resolves.toEqual({ status: 'handled' });
    expect(manageGoal).toHaveBeenCalledWith({
      raw: '/goal ship the TUI',
      name: 'goal',
      args: 'ship the TUI',
    });
  });

  it('requires no-argument commands to end after trailing whitespace', async () => {
    const showContext = vi.fn(async () => undefined);
    const catalog = createTuiCommandCatalog([], { context: showContext }, () => idleContext);

    await expect(catalog.dispatch('/context   ')).resolves.toEqual({ status: 'handled' });
    await expect(catalog.dispatch('/context  这样还是会显示上下文信息')).resolves.toEqual({
      status: 'unrecognized',
    });
    expect(showContext).toHaveBeenCalledTimes(1);
    expect(showContext).toHaveBeenCalledWith({ raw: '/context', name: 'context', args: '' });
  });

  it('exposes only currently actionable handler-backed commands for live Composer classification', () => {
    let hasPendingInteraction = false;
    const catalog = createTuiCommandCatalog(
      [],
      {
        context: vi.fn(),
        stop: vi.fn(),
      },
      () => ({ ...idleContext, hasPendingInteraction }),
    );
    const idleInputCommandNames = catalog.inputCommands.map((command) => command.name);

    expect(idleInputCommandNames).toEqual(expect.arrayContaining(['context', 'stop']));
    expect(idleInputCommandNames).not.toContain('allow');
    expect(idleInputCommandNames).not.toContain('config');

    hasPendingInteraction = true;
    expect(catalog.inputCommands.map((command) => command.name)).toContain('allow');
  });

  it('hides Session mutations while a Turn is live and keeps read-only commands available', () => {
    const catalog = createTuiCommandCatalog([], {}, () => activeContext);
    const visible = catalog.discoverableCommands.map((command) => command.name);
    const searchable = catalog.searchableCommands.map((command) => command.name);

    expect(visible).toEqual(
      expect.arrayContaining(['logout', 'parent', 'history', 'queue', 'transcript', 'copy']),
    );
    for (const forbiddenCommand of [
      'login',
      'new',
      'sessions',
      'fork',
      'rewind',
      'edit',
      'rename',
      'compact',
    ]) {
      expect(visible).not.toContain(forbiddenCommand);
    }
    for (const forbiddenCommand of ['agents', 'team']) {
      expect(visible).not.toContain(forbiddenCommand);
    }
    for (const forbiddenCommand of ['agents', 'team']) {
      expect(searchable).not.toContain(forbiddenCommand);
    }
    expect(searchable).toEqual(expect.arrayContaining(['doctor', 'add-dir']));
    expect(searchable).not.toContain('config');
  });

  it('rejects idle-only commands but lets /parent reach SessionFlow while a Turn is live', async () => {
    const handlers = Object.fromEntries(
      [
        'new',
        'sessions',
        'parent',
        'fork',
        'rewind',
        'edit',
        'rename',
        'compact',
        'hotkeys',
        'reload',
      ].map((name) => [name, vi.fn()]),
    );
    const catalog = createTuiCommandCatalog([], handlers, () => activeContext);

    for (const command of [
      '/new',
      '/clear',
      '/sessions',
      '/resume session-2',
      '/fork',
      '/rewind',
      '/edit',
      '/rename next title',
      '/compact',
      '/hotkeys',
      '/reload',
    ]) {
      await expect(catalog.dispatch(command)).resolves.toMatchObject({
        status: 'unavailable',
        reason: expect.stringContaining('Stop the running turn'),
      });
    }
    for (const [name, handler] of Object.entries(handlers)) {
      if (name !== 'parent') expect(handler).not.toHaveBeenCalled();
    }

    // Catalog must allow /parent to reach SessionFlow during a live Turn.
    // SessionFlow still rejects an ordinary child, but a BTW side Session
    // first stops its own Turn and returns to the background parent.
    await expect(catalog.dispatch('/parent')).resolves.toEqual({ status: 'handled' });
    expect(handlers.parent).toHaveBeenCalledOnce();
  });

  it('exposes rename only when a Session exists and supports the picker form', async () => {
    const rename = vi.fn(async () => undefined);
    const withoutSession = createTuiCommandCatalog([], { rename });
    expect(withoutSession.slashCommands.map((command) => command.name)).not.toContain('rename');
    await expect(withoutSession.dispatch('/rename')).resolves.toEqual({
      status: 'unavailable',
      reason: 'Start or resume a Session before renaming it.',
    });

    const withSession = createTuiCommandCatalog([], { rename }, () => idleContext);
    expect(withSession.slashCommands).toContainEqual({
      name: 'rename',
      description: 'Rename the active session',
      argumentHint: '[title]',
    });
    await expect(withSession.dispatch('/rename')).resolves.toEqual({ status: 'handled' });
    expect(rename).toHaveBeenCalledWith({ raw: '/rename', name: 'rename', args: '' });
  });

  it('rejects extension command names that collide with built-ins or aliases', () => {
    const contribution: TuiCommandContribution = {
      id: 'extension/collision',
      source: {
        name: 'clear',
        description: 'Conflicting command',
        category: 'Application',
      },
    };

    expect(() => createTuiCommandCatalog([contribution])).toThrow(
      'Duplicate command name or alias: clear',
    );
  });

  it('dispatches built-in aliases and extension commands through contribution handlers', async () => {
    const startNew = vi.fn(async () => undefined);
    const openSessions = vi.fn(async () => undefined);
    const inspect = vi.fn(async () => undefined);
    const catalog = createTuiCommandCatalog(
      [
        {
          id: 'extension/inspect',
          source: {
            name: 'inspect-runtime',
            description: 'Inspect Runtime',
            category: 'Runtime',
            argumentHint: '[arguments]',
          },
          execute: inspect,
        },
      ],
      { new: startNew, sessions: openSessions },
    );

    await expect(catalog.dispatch('/clear')).resolves.toEqual({ status: 'handled' });
    await expect(catalog.dispatch('/resume auth')).resolves.toEqual({ status: 'handled' });
    await expect(catalog.dispatch('/inspect-runtime verbose')).resolves.toEqual({
      status: 'handled',
    });
    await expect(catalog.dispatch('/config')).resolves.toEqual({ status: 'unrecognized' });
    await expect(catalog.dispatch('/missing')).resolves.toEqual({ status: 'unrecognized' });
    expect(startNew).toHaveBeenCalledWith({ raw: '/clear', name: 'new', args: '' });
    expect(openSessions).toHaveBeenCalledWith({
      raw: '/resume auth',
      name: 'sessions',
      args: 'auth',
    });
    expect(inspect).toHaveBeenCalledWith({
      raw: '/inspect-runtime verbose',
      name: 'inspect-runtime',
      args: 'verbose',
    });
  });

  it('lists and runs /advisor only while the advisor is available', async () => {
    const advisor = vi.fn(async () => undefined);
    let context = { ...idleContext, advisorAvailable: false };
    const catalog = createTuiCommandCatalog([], { advisor }, () => context);

    expect(catalog.slashCommands.map((command) => command.name)).not.toContain('advisor');
    await expect(catalog.dispatch('/advisor on')).resolves.toEqual({
      status: 'unavailable',
      reason: 'The advisor is turned off (beta.advisor: false in config.yaml).',
    });
    expect(advisor).not.toHaveBeenCalled();

    context = { ...context, advisorAvailable: true };
    expect(catalog.slashCommands.map((command) => command.name)).toContain('advisor');
    await expect(catalog.dispatch('/advisor on')).resolves.toEqual({ status: 'handled' });
  });

  it('keeps contextual commands executable only when their Runtime facts allow it', async () => {
    const openQueue = vi.fn();
    const catalog = createTuiCommandCatalog([], { queue: openQueue });

    await expect(catalog.dispatch('/queue')).resolves.toEqual({
      status: 'unavailable',
      reason: 'No messages are waiting and no response is currently running.',
    });
    expect(openQueue).not.toHaveBeenCalled();
  });
});

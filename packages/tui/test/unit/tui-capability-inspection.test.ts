import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { TuiSkillsManager } from '../../src/tui/features/skill/manager.js';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('MCode capability inspection & Skills manager', () => {
  it('renders Skills as a grouped read-only catalog when mutation callbacks are omitted', () => {
    const onClose = vi.fn();
    const panel = new TuiSkillsManager({
      result: {
        skills: [
          {
            name: 'docs',
            displayName: 'Docs',
            displayDescription:
              'Read project documentation and explain repository conventions, architecture, testing, release workflows, and every additional detail before THIRD-LINE-SENTINEL.',
            sourceKind: 'builtin-agent',
            enabled: true,
          },
          {
            name: 'release-notes',
            description: 'Prepare a release summary',
            sourceKind: 'workspace',
            enabled: false,
          },
        ],
        hasMore: true,
      },
      filter: 'doc',
      onClose,
      requestRender: vi.fn(),
      maxRows: () => 40,
    });

    const rendered = stripVTControlCharacters(panel.render(80).join('\n'));

    expect(rendered).toContain('Skills');
    expect(rendered).toContain('2+ FOUND');
    expect(rendered).toContain('Matching “doc”');
    expect(rendered).toContain('Built-in · 1');
    expect(rendered).toContain('User · 1');
    expect(rendered).toContain('Docs');
    expect(rendered).toContain('● available · builtin-agent');
    expect(rendered).toContain('Read project documentation');
    expect(rendered).toContain('○ disabled · workspace');
    expect(rendered).toContain('read only · Esc close');
    expect(rendered).not.toContain('narrow the list with');

    const compact = stripVTControlCharacters(panel.render(50).join('\n'));
    expect(compact).toContain('…');
    expect(compact).not.toContain('THIRD-LINE-SENTINEL');

    panel.handleInput('\x1b');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('toggles built-in and user Skills with Space/Enter, guards plugin Skills, and reloads with Ctrl+R', async () => {
    const onClose = vi.fn();
    const requestRender = vi.fn();
    const onSetEnabled = vi
      .fn<(skill: { name: string }, enabled: boolean) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const onReload = vi.fn(async () => ({
      skills: [
        {
          name: 'code-review',
          description: 'Review code changes',
          sourceKind: 'builtin-global',
          locationUri: 'files:///builtin/code-review/SKILL.md',
          enabled: false,
        },
        {
          name: 'custom-helper',
          description: 'User helper',
          sourceKind: 'user',
          locationUri: 'files:///user/custom-helper/SKILL.md',
          enabled: true,
        },
        {
          name: 'pdf:read',
          description: 'Plugin skill',
          sourceKind: 'plugin',
          enabled: true,
        },
      ],
      hasMore: false,
    }));

    const panel = new TuiSkillsManager({
      result: {
        skills: [
          {
            name: 'code-review',
            description: 'Review code changes',
            sourceKind: 'builtin-global',
            locationUri: 'files:///builtin/code-review/SKILL.md',
            enabled: true,
          },
          {
            name: 'custom-helper',
            description: 'User helper',
            sourceKind: 'user',
            locationUri: 'files:///user/custom-helper/SKILL.md',
            enabled: false,
          },
          {
            name: 'pdf:read',
            description: 'Plugin skill',
            sourceKind: 'plugin',
            enabled: true,
          },
        ],
        hasMore: false,
      },
      filter: '',
      onSetEnabled,
      onReload,
      onClose,
      requestRender,
      maxRows: () => 40,
    });

    const initialText = stripVTControlCharacters(panel.render(100).join('\n'));
    expect(initialText).toContain('2/3 ENABLED');
    expect(initialText).toContain('Plugin · 1');

    // Disable selected built-in skill (code-review) with Space.
    panel.handleInput(' ');
    await flushMicrotasks();
    expect(onSetEnabled).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        name: 'code-review',
        locationUri: 'files:///builtin/code-review/SKILL.md',
      }),
      false,
    );
    const afterDisable = stripVTControlCharacters(panel.render(100).join('\n'));
    expect(afterDisable).toContain('1/3 ENABLED');
    expect(afterDisable).toContain('○ disabled · builtin-global');
    expect(afterDisable).toContain('code-review: disabled.');

    // Move down to user skill and enable it with Enter.
    panel.handleInput('\x1b[B');
    panel.handleInput('\r');
    await flushMicrotasks();
    expect(onSetEnabled).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        name: 'custom-helper',
        locationUri: 'files:///user/custom-helper/SKILL.md',
      }),
      true,
    );
    const afterEnable = stripVTControlCharacters(panel.render(100).join('\n'));
    expect(afterEnable).toContain('2/3 ENABLED');
    expect(afterEnable).toContain('custom-helper: enabled.');

    // Move down to plugin skill: toggling shows /plugins guidance instead of calling onSetEnabled.
    panel.handleInput('\x1b[B');
    panel.handleInput(' ');
    await flushMicrotasks();
    expect(onSetEnabled).toHaveBeenCalledTimes(2);
    const pluginNotice = stripVTControlCharacters(panel.render(100).join('\n'));
    expect(pluginNotice).toContain('Use /plugins to enable or disable it.');

    // Reload with Ctrl+R and keep selection on the same plugin skill.
    panel.handleInput('\x12');
    await flushMicrotasks();
    expect(onReload).toHaveBeenCalledOnce();
    const afterReload = stripVTControlCharacters(panel.render(100).join('\n'));
    expect(afterReload).toContain('Skills refreshed.');
    expect(afterReload).toContain('› pdf:read');
  });

  it('surfaces toggle errors without dropping the panel', async () => {
    const panel = new TuiSkillsManager({
      result: {
        skills: [
          {
            name: 'code-review',
            description: 'Review code changes',
            sourceKind: 'builtin-global',
            enabled: true,
          },
        ],
      },
      filter: '',
      onSetEnabled: vi.fn(async () => {
        throw new Error('database locked');
      }),
      onClose: vi.fn(),
      requestRender: vi.fn(),
      maxRows: () => 24,
    });

    panel.handleInput(' ');
    await flushMicrotasks();

    const rendered = stripVTControlCharacters(panel.render(90).join('\n'));
    expect(rendered).toContain("Couldn't update code-review: database locked.");
    expect(rendered).toContain('● available · builtin-global');
  });

  it('keeps the selected Skill name and status visible in short viewports', async () => {
    const onSetEnabled = vi.fn(async (_skill: { name: string }, enabled: boolean) => enabled);
    const panel = new TuiSkillsManager({
      result: {
        skills: [
          {
            name: 'code-review',
            description:
              'Comprehensive code review workflow covering architecture, edge cases, tests, and performance details.',
            sourceKind: 'builtin-global',
            enabled: true,
          },
          {
            name: 'init',
            description:
              'Initialize AGENTS.md documentation and repository guidance across workspace packages.',
            sourceKind: 'builtin-global',
            enabled: false,
          },
        ],
      },
      filter: '',
      onSetEnabled,
      onClose: vi.fn(),
      requestRender: vi.fn(),
      maxRows: () => 7,
    });

    const initial7 = panel.renderViewport(80, 7);
    expect(initial7.length).toBeLessThanOrEqual(7);
    const initial7Text = stripVTControlCharacters(initial7.join('\n'));
    expect(initial7Text).toContain('› code-review');
    expect(initial7Text).toContain('● available · builtin-global');

    panel.handleInput(' ');
    await flushMicrotasks();
    expect(onSetEnabled).toHaveBeenCalledWith(expect.objectContaining({ name: 'code-review' }), false);

    const toggled7 = stripVTControlCharacters(panel.renderViewport(80, 7).join('\n'));
    expect(toggled7).toContain('› code-review');
    expect(toggled7).toContain('○ disabled · builtin-global');

    const toggled6 = panel.renderViewport(80, 6);
    expect(toggled6.length).toBeLessThanOrEqual(6);
    const toggled6Text = stripVTControlCharacters(toggled6.join('\n'));
    expect(toggled6Text).toContain('› code-review');
    expect(toggled6Text).toContain('○ disabled · builtin-global');

    panel.handleInput('\x1b[B');
    const moved7 = stripVTControlCharacters(panel.renderViewport(80, 7).join('\n'));
    expect(moved7).toContain('› init');
    expect(moved7).toContain('○ disabled · builtin-global');
  });

  it('preserves enabled/disabled status when displayName is very long or the viewport is narrow', () => {
    const longName = 'ultra-long-skill-display-name-that-exceeds-eighty-columns-by-far-to-test-status-budget-preservation';
    const panel = new TuiSkillsManager({
      result: {
        skills: [
          {
            name: 'long-enabled',
            displayName: longName,
            sourceKind: 'builtin-global',
            enabled: true,
          },
          {
            name: 'long-disabled',
            displayName: `${longName}-second`,
            sourceKind: 'workspace',
            enabled: false,
          },
        ],
      },
      filter: '',
      onSetEnabled: vi.fn(async () => true),
      onClose: vi.fn(),
      requestRender: vi.fn(),
      maxRows: () => 24,
    });

    const wide80 = stripVTControlCharacters(panel.renderViewport(80, 24).join('\n'));
    expect(wide80).toContain('● available · builtin-global');
    expect(wide80).toContain('○ disabled · workspace');
    expect(wide80).toContain('…');

    const narrow40 = stripVTControlCharacters(panel.renderViewport(40, 24).join('\n'));
    expect(narrow40).toContain('● available · builtin-global');
    expect(narrow40).toContain('○ disabled · workspace');
  });

  it('normalizes multi-line displayName labels into single rendered rows without breaking status visibility', () => {
    const panel = new TuiSkillsManager({
      result: {
        skills: [
          {
            name: 'review-helper',
            displayName: 'Review\nhelper\n  tool',
            description: 'Checks workspace edits',
            sourceKind: 'builtin-global',
            enabled: true,
          },
        ],
      },
      filter: 'Review\nfilter',
      onSetEnabled: vi.fn(async () => true),
      onClose: vi.fn(),
      requestRender: vi.fn(),
      maxRows: () => 24,
    });

    const lines = panel.renderViewport(80, 24);
    for (const line of lines) {
      expect(line).not.toMatch(/[\r\n]/u);
    }
    const text = stripVTControlCharacters(lines.join('\n'));
    expect(text).toContain('Matching “Review filter”');
    expect(text).toContain('› Review helper tool');
    expect(text).toContain('● available · builtin-global');
  });
});

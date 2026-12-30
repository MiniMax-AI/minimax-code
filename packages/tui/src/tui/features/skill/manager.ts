import type { TuiSkill, TuiSkillList } from '../../../runtime/port.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalLabel, sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';

export interface TuiSkillToggleResult {
  readonly enabled: boolean;
  readonly list?: TuiSkillList;
}

export interface TuiSkillsManagerOptions {
  readonly result: TuiSkillList;
  readonly filter: string;
  readonly onSetEnabled?: (
    skill: TuiSkill,
    enabled: boolean,
  ) => Promise<boolean | TuiSkillToggleResult>;
  readonly onReload?: () => Promise<TuiSkillList>;
  readonly onClose: () => void;
  readonly requestRender: () => void;
  readonly maxRows: () => number;
}

type SkillGroupKind = 'builtin' | 'user' | 'plugin' | 'other';

interface SkillGroup {
  readonly kind: SkillGroupKind;
  readonly title: string;
  readonly skills: TuiSkill[];
}

type StatusTone = 'success' | 'warning' | 'error' | 'muted';

const SKILL_GROUPS: ReadonlyArray<{ readonly kind: SkillGroupKind; readonly title: string }> = [
  { kind: 'builtin', title: 'Built-in' },
  { kind: 'user', title: 'User' },
  { kind: 'plugin', title: 'Plugin' },
  { kind: 'other', title: 'Other' },
];

/**
 * `/skills`: interactive Skills catalog supporting enable/disable for built-in and
 * user/workspace standalone Skills, while routing plugin Skills to `/plugins`.
 */
export class TuiSkillsManager implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly handlesViewportKeys = true;
  focused = false;
  private skills: TuiSkill[] = [];
  private hasMore = false;
  private orderedSkills: TuiSkill[] = [];
  private selectedIndex = 0;
  private scrollOffset = 0;
  private lastPageStep = 5;
  private busyMessage: string | undefined;
  private status: { readonly text: string; readonly tone: StatusTone } | undefined;
  private disposed = false;

  constructor(private readonly options: TuiSkillsManagerOptions) {
    this.setContent(options.result);
  }

  private get interactive(): boolean {
    return Boolean(this.options.onSetEnabled);
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      this.options.onClose();
      return;
    }
    if (this.busyMessage) return;

    if (matchesKey(data, Key.up) || data === 'k') {
      this.move(-1);
    } else if (matchesKey(data, Key.down) || data === 'j') {
      this.move(1);
    } else if (matchesKey(data, Key.pageUp)) {
      this.move(-this.lastPageStep);
    } else if (matchesKey(data, Key.pageDown)) {
      this.move(this.lastPageStep);
    } else if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      void this.toggleSelected();
    } else if (matchesKey(data, Key.ctrl('r'))) {
      void this.reload();
    }
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed = true;
  }

  render(width: number): string[] {
    return this.renderViewport(width, resolveMaxRows(this.options.maxRows));
  }

  renderViewport(width: number, height?: number): string[] {
    const footer = this.interactive
      ? 'Space/Enter enable/disable · Ctrl+R refresh · ↑↓ select · Esc close'
      : '↑↓ select · Esc close · read only';
    const layout = panelLayout(width, height, footer);
    const contentWidth = Math.max(1, layout.contentWidth);
    const bodyHeight = layout.bodyHeight;
    const headerBudget = Math.max(0, bodyHeight - 1);
    const feedbackSource = this.busyMessage
      ? chalk.hex(colors.accent)(sanitizeSingleLineText(this.busyMessage))
      : this.status
        ? paintStatus(this.status.text, this.status.tone)
        : undefined;
    const rawFeedback = feedbackSource ? wrapTextWithAnsi(feedbackSource, contentWidth) : [];
    const visibleFeedback =
      headerBudget === 0
        ? []
        : rawFeedback.length <= headerBudget
          ? rawFeedback
          : clipWrappedLines(rawFeedback, contentWidth, headerBudget);
    const subtitleBudget = Math.max(0, headerBudget - visibleFeedback.length);
    const rawSubtitle = wrapTextWithAnsi(chalk.hex(colors.muted)(this.subtitle()), contentWidth);
    const visibleSubtitle = rawSubtitle.length <= subtitleBudget ? rawSubtitle : [];
    const header = [...visibleSubtitle, ...visibleFeedback];

    const { lines, selectedLine, selectedLineCount } = this.renderRows(contentWidth);
    const rowsHeight = Math.max(0, bodyHeight - header.length);
    this.lastPageStep = Math.max(1, Math.floor(Math.max(1, rowsHeight) / 2));
    if (rowsHeight > 0) {
      this.scrollOffset = clampScroll(
        this.scrollOffset,
        selectedLine,
        selectedLineCount,
        rowsHeight,
        lines.length,
      );
    }
    const visibleRows =
      rowsHeight > 0 ? lines.slice(this.scrollOffset, this.scrollOffset + rowsHeight) : [];

    const total = this.orderedSkills.length;
    const enabledCount = this.orderedSkills.filter((skill) => skill.enabled !== false).length;
    const metaText = this.interactive
      ? total === 0
        ? '0 FOUND'
        : `${enabledCount}/${total} ENABLED`
      : `${total}${this.hasMore ? '+' : ''} FOUND`;

    return layout.render(
      {
        title: 'Skills',
        meta:
          total > 0
            ? chalk.bold.hex(this.interactive ? colors.success : colors.signal)(metaText)
            : chalk.bold.hex(colors.muted)(metaText),
        body: [...header, ...visibleRows],
      },
      'signal',
    );
  }

  private subtitle(): string {
    const filter = sanitizeTerminalLabel(this.options.filter);
    return [
      filter ? `Matching “${filter}”` : 'Available to the current Agent',
      this.hasMore ? 'More results exist' : undefined,
      this.interactive ? 'Space/Enter to enable or disable' : 'Read-only catalog',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  private renderRows(width: number): {
    lines: string[];
    selectedLine: number;
    selectedLineCount: number;
  } {
    const lines: string[] = [];
    let selectedLine = 0;
    let selectedLineCount = 1;
    if (this.orderedSkills.length === 0) {
      const normalizedFilter = sanitizeTerminalLabel(this.options.filter);
      lines.push(
        chalk.hex(colors.muted)(
          normalizedFilter
            ? `No Skills matched “${normalizedFilter}”.`
            : 'No Skills configured for the current Agent.',
        ),
      );
      return { lines, selectedLine, selectedLineCount };
    }

    let flatIndex = 0;
    for (const group of groupSkills(this.skills)) {
      lines.push('', chalk.bold.hex(colors.text)(`${group.title} · ${group.skills.length}`));
      for (const skill of group.skills) {
        const selected = flatIndex === this.selectedIndex;
        const rendered = renderSkillRow(skill, selected, width);
        if (selected) {
          selectedLine = lines.length;
          selectedLineCount = rendered.length;
        }
        lines.push(...rendered);
        flatIndex += 1;
      }
    }
    return { lines, selectedLine, selectedLineCount };
  }

  private selectedSkill(): TuiSkill | undefined {
    return this.orderedSkills[this.selectedIndex];
  }

  private move(delta: number): void {
    const count = this.orderedSkills.length;
    if (count === 0) return;
    this.selectedIndex = Math.max(0, Math.min(count - 1, this.selectedIndex + delta));
    this.status = undefined;
    this.requestRender();
  }

  private async toggleSelected(): Promise<void> {
    if (!this.options.onSetEnabled) return;
    const skill = this.selectedSkill();
    if (!skill) return;

    const label = skillDisplayLabel(skill);
    if (skill.sourceKind === 'plugin') {
      this.setStatus(
        `“${label}” is provided by a plugin. Use /plugins to enable or disable it.`,
        'warning',
      );
      return;
    }

    const nextEnabled = skill.enabled === false;
    this.busyMessage = `${nextEnabled ? 'Enabling' : 'Disabling'} ${label}…`;
    this.status = undefined;
    this.requestRender();

    try {
      const outcome = await this.options.onSetEnabled(skill, nextEnabled);
      if (this.disposed) return;
      const applied = typeof outcome === 'boolean' ? outcome : outcome.enabled;
      const refreshedList = typeof outcome === 'boolean' ? undefined : outcome.list;
      if (refreshedList) {
        this.setContent(refreshedList);
      } else {
        const targetKey = skillIdentityKey(skill);
        this.setContent({
          skills: this.skills.map((candidate) =>
            candidate === skill || skillIdentityKey(candidate) === targetKey
              ? { ...candidate, enabled: applied }
              : candidate,
          ),
          hasMore: this.hasMore,
        });
      }
      this.busyMessage = undefined;
      this.setStatus(
        `${label}: ${applied ? 'enabled' : 'disabled'}.`,
        applied ? 'success' : 'warning',
      );
    } catch (error) {
      if (this.disposed) return;
      this.busyMessage = undefined;
      this.setStatus(
        formatTuiActionFailure(error, {
          summary: `Couldn't update ${label}.`,
          nextStep: 'Retry or press Ctrl+R to refresh.',
        }),
        'error',
      );
    }
  }

  private async reload(): Promise<void> {
    if (!this.options.onReload) return;
    this.busyMessage = 'Refreshing Skills…';
    this.status = undefined;
    this.requestRender();
    try {
      const fresh = await this.options.onReload();
      if (this.disposed) return;
      this.setContent(fresh);
      this.busyMessage = undefined;
      this.setStatus('Skills refreshed.', 'muted');
    } catch (error) {
      if (this.disposed) return;
      this.busyMessage = undefined;
      this.setStatus(
        formatTuiActionFailure(error, {
          summary: "Couldn't refresh Skills.",
          nextStep: 'Retry with Ctrl+R.',
        }),
        'error',
      );
    }
  }

  private setContent(result: TuiSkillList): void {
    const previous = this.selectedSkill();
    const previousKey = previous ? skillIdentityKey(previous) : undefined;
    this.skills = [...(result.skills ?? [])];
    this.hasMore = result.hasMore === true;
    this.orderedSkills = groupSkills(this.skills).flatMap((group) => group.skills);
    if (this.orderedSkills.length === 0) {
      this.selectedIndex = 0;
      return;
    }
    const kept = previousKey
      ? this.orderedSkills.findIndex((skill) => skillIdentityKey(skill) === previousKey)
      : -1;
    this.selectedIndex =
      kept >= 0 ? kept : Math.max(0, Math.min(this.selectedIndex, this.orderedSkills.length - 1));
  }

  private setStatus(text: string, tone: StatusTone): void {
    this.status = { text, tone };
    this.requestRender();
  }

  private requestRender(): void {
    if (!this.disposed) this.options.requestRender();
  }
}

function groupSkills(skills: readonly TuiSkill[]): SkillGroup[] {
  const buckets: Record<SkillGroupKind, TuiSkill[]> = {
    builtin: [],
    user: [],
    plugin: [],
    other: [],
  };
  for (const skill of skills) {
    buckets[classifySkillGroup(skill)].push(skill);
  }
  return SKILL_GROUPS.filter((group) => buckets[group.kind].length > 0).map((group) => ({
    kind: group.kind,
    title: group.title,
    skills: buckets[group.kind],
  }));
}

function classifySkillGroup(skill: TuiSkill): SkillGroupKind {
  if (skill.sourceKind?.startsWith('builtin') || skill.sourceType === 1) return 'builtin';
  if (skill.sourceKind === 'plugin') return 'plugin';
  if (skill.sourceKind || skill.sourceType === 2) return 'user';
  return 'other';
}

function skillIdentityKey(skill: TuiSkill): string {
  return skill.locationUri
    ? `loc:${skill.locationUri}`
    : `meta:${skill.sourceKind ?? ''}::${skill.name}`;
}

function skillDisplayLabel(skill: TuiSkill): string {
  return (
    sanitizeTerminalLabel(skill.displayName ?? skill.name) || sanitizeTerminalLabel(skill.name)
  );
}

function sanitizeSingleLineText(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}

function skillSourceLabel(skill: TuiSkill): string {
  if (skill.sourceKind) return skill.sourceKind;
  if (skill.sourceType === 1) return 'official';
  if (skill.sourceType === 2) return 'user';
  return skill.sourceType === undefined ? 'unknown source' : `source ${skill.sourceType}`;
}

function renderSkillRow(skill: TuiSkill, selected: boolean, width: number): string[] {
  const cursor = selected ? chalk.bold.hex(colors.signal)('›') : ' ';
  const name = skillDisplayLabel(skill);
  const paintName = (text: string) =>
    selected ? chalk.bold.hex(colors.signal)(text) : chalk.bold.hex(colors.text)(text);
  const enabled = skill.enabled !== false;
  const source = sanitizeTerminalLabel(skillSourceLabel(skill));
  const statusText = enabled ? `● available · ${source}` : `○ disabled · ${source}`;
  const status = enabled
    ? chalk.hex(colors.success)(statusText)
    : chalk.hex(colors.muted)(statusText);
  const statusWidth = visibleWidth(statusText);
  const nameBudget = width - statusWidth - 4;
  const lines: string[] = [];
  if (width < 44 || nameBudget < 12) {
    lines.push(truncateToWidth(`${cursor} ${paintName(name)}`, width, '…'));
    const statusLines = wrapTextWithAnsi(status, Math.max(1, width - 2));
    for (const line of statusLines) lines.push(`  ${line}`);
  } else {
    const fittedName = truncateToWidth(name, nameBudget, '…');
    lines.push(truncateToWidth(`${cursor} ${paintName(fittedName)}  ${status}`, width, '…'));
  }

  const rawDescription = skill.displayDescription ?? skill.description;
  const description = rawDescription
    ? sanitizeTerminalText(rawDescription).replace(/\s+/gu, ' ').trim()
    : '';
  if (description) {
    const detailWidth = Math.max(1, width - 4);
    const wrapped = wrapTextWithAnsi(chalk.hex(colors.muted)(description), detailWidth);
    const clipped = wrapped.length <= 2 ? wrapped : clipWrappedLines(wrapped, detailWidth, 2);
    for (const line of clipped) lines.push(`    ${line}`);
  }
  return lines;
}

function clipWrappedLines(lines: readonly string[], width: number, maxLines: number): string[] {
  const clipped = lines.slice(0, Math.max(1, maxLines));
  const lastIndex = clipped.length - 1;
  clipped[lastIndex] = truncateToWidth(
    `${clipped[lastIndex] ?? ''}${chalk.hex(colors.dim)('…')}`,
    width,
    chalk.hex(colors.dim)('…'),
  );
  return clipped;
}

function paintStatus(text: string, tone: StatusTone): string {
  const color =
    tone === 'success'
      ? colors.success
      : tone === 'error'
        ? colors.error
        : tone === 'warning'
          ? colors.warning
          : colors.muted;
  return chalk.hex(color)(sanitizeSingleLineText(text));
}

function clampScroll(
  offset: number,
  selectedLine: number,
  selectedLineCount: number,
  height: number,
  total: number,
): number {
  if (height <= 0) return 0;
  let next = offset;
  if (selectedLineCount >= height) {
    next = selectedLine;
  } else {
    if (selectedLine + selectedLineCount > next + height) {
      next = selectedLine + selectedLineCount - height;
    }
    if (selectedLine - 1 < next) {
      next = Math.max(0, selectedLine - 1);
    }
  }
  return Math.max(0, Math.min(next, Math.max(0, total - height)));
}

function resolveMaxRows(value: number | (() => number) | undefined): number | undefined {
  const resolved = typeof value === 'function' ? value() : value;
  if (resolved === undefined || !Number.isFinite(resolved)) return undefined;
  return Math.max(6, Math.floor(resolved));
}

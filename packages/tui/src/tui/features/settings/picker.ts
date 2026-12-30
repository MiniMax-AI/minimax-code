import { getKeybindings, Input, Key, matchesKey, type TuiMode } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { truncateToWidth, visibleWidth } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import {
  questionnaireFrameContentWidth,
  renderQuestionnaireFrame,
} from '../interaction/decision-frame.js';

const TUI_MODES = ['regular', 'fullscreen'] as const satisfies readonly TuiMode[];

const TUI_MODE_DESCRIPTIONS: Record<TuiMode, string> = {
  regular: 'Uses terminal scrollback, selection, and copy.',
  fullscreen: 'Keeps MCode in a fixed viewport with in-app scrolling.',
};

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
/** Defensive cap against multi-megabyte pastes; still well above 16-digit safe integers so overflow is rejected rather than truncated into a valid number. */
const MAX_DRAFT_BUFFER_LENGTH = 256;

/** What a switch shows after a read or write. */
export interface TuiSettingsSwitchState {
  readonly enabled: boolean;
  /** Extra line under the row, for example where a change applies. */
  readonly note?: string;
}

/**
 * An on/off preference shown in /settings. Its value lives in the Runtime, so
 * reads and writes are async; resolving undefined means this host has none.
 */
export interface TuiSettingsSwitch {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Short tag after the label, such as `Beta`. */
  readonly tag?: string;
  read(): Promise<TuiSettingsSwitchState | undefined>;
  write(enabled: boolean): Promise<TuiSettingsSwitchState | undefined>;
  /** One-line failure text for a rejected read or write. */
  describeFailure(action: 'read' | 'write'): string;
}

/** What a positive-integer preference shows after a read or write. */
export interface TuiSettingsNumberState {
  readonly value: number;
  /** Extra line under the row, for example where a change applies. */
  readonly note?: string;
}

/**
 * A positive-integer preference shown in /settings. Its value lives in the
 * Runtime, so reads and writes are async; resolving undefined means this host
 * has none.
 */
export interface TuiSettingsNumber {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Short tag after the label, such as `Beta`. */
  readonly tag?: string;
  /** Minimum allowed integer; defaults to 1. */
  readonly min?: number;
  read(): Promise<TuiSettingsNumberState | undefined>;
  write(value: number): Promise<TuiSettingsNumberState | undefined>;
  /** One-line failure text for a rejected read or write. */
  describeFailure(action: 'read' | 'write'): string;
}

type AsyncSettingView<TState> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly state: TState }
  | { readonly kind: 'saving'; readonly state: TState }
  | { readonly kind: 'failed'; readonly message: string; readonly state?: TState };

type SwitchView = AsyncSettingView<TuiSettingsSwitchState>;
type NumberView = AsyncSettingView<TuiSettingsNumberState>;

interface NumberEditState {
  readonly id: string;
  readonly input: Input;
  /** True right after Enter opens edit mode so the first inserted text or paste replaces the old value. */
  fresh: boolean;
  validationError?: string;
}

type SettingsRow =
  | { readonly kind: 'mode'; readonly mode: TuiMode }
  | { readonly kind: 'switch'; readonly item: TuiSettingsSwitch }
  | { readonly kind: 'number'; readonly item: TuiSettingsNumber };

export class TuiSettingsPicker implements Component {
  private selectedIndex: number;
  private readonly switches: readonly TuiSettingsSwitch[];
  private readonly numbers: readonly TuiSettingsNumber[];
  private readonly views = new Map<string, SwitchView>();
  private readonly numberViews = new Map<string, NumberView>();
  private readonly hidden = new Set<string>();
  private editingNumber: NumberEditState | undefined;
  private readonly onChanged: () => void;
  private readonly onClosedFailure: ((message: string) => void) | undefined;
  private closed = false;

  constructor(
    private currentMode: TuiMode,
    private readonly onTuiModeChange: (mode: TuiMode) => boolean,
    private readonly onClose: () => void,
    options: {
      readonly switches?: readonly TuiSettingsSwitch[];
      readonly numbers?: readonly TuiSettingsNumber[];
      /** Called when an async read or write changed what the picker shows. */
      readonly onChanged?: () => void;
      /** Reports a write that failed after the picker closed, where no row can show it. */
      readonly onClosedFailure?: (message: string) => void;
    } = {},
  ) {
    this.selectedIndex = TUI_MODES.indexOf(currentMode);
    this.switches = options.switches ?? [];
    this.numbers = options.numbers ?? [];
    this.onChanged = options.onChanged ?? (() => undefined);
    this.onClosedFailure = options.onClosedFailure;
    for (const item of this.switches) {
      this.views.set(item.id, { kind: 'loading' });
      void this.load(item);
    }
    for (const item of this.numbers) {
      this.numberViews.set(item.id, { kind: 'loading' });
      void this.loadNumber(item);
    }
  }

  handleInput(data: string): void {
    const keybindings = getKeybindings();
    const rows = this.rows();
    const focusedRow = rows[this.selectedIndex];

    if (this.editingNumber) {
      if (focusedRow?.kind !== 'number' || focusedRow.item.id !== this.editingNumber.id) {
        this.editingNumber = undefined;
      } else {
        this.handleNumberEditInput(focusedRow.item, this.editingNumber, data);
        return;
      }
    }

    if (keybindings.matches(data, 'tui.select.up')) {
      this.selectedIndex = this.selectedIndex === 0 ? rows.length - 1 : this.selectedIndex - 1;
      return;
    }
    if (keybindings.matches(data, 'tui.select.down')) {
      this.selectedIndex = (this.selectedIndex + 1) % rows.length;
      return;
    }
    if (focusedRow?.kind === 'number') {
      if (matchesKey(data, Key.left) || data === '-') {
        void this.stepNumber(focusedRow.item, -1);
        return;
      }
      if (matchesKey(data, Key.right) || data === '+' || data === '=') {
        void this.stepNumber(focusedRow.item, 1);
        return;
      }
      if (keybindings.matches(data, 'tui.select.confirm')) {
        void this.activateNumber(focusedRow.item);
        return;
      }
    }
    if (keybindings.matches(data, 'tui.select.confirm') || data === ' ') {
      if (focusedRow?.kind === 'switch') {
        void this.toggle(focusedRow.item);
        return;
      }
      if (focusedRow?.kind === 'number') return;
      if (data === ' ') return;
      this.applyMode(focusedRow?.mode);
      return;
    }
    if (keybindings.matches(data, 'tui.select.cancel')) this.close();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = Math.max(0, Math.floor(width));
    if (safeWidth === 0) return [];
    const contentWidth = questionnaireFrameContentWidth(safeWidth);
    const compact = contentWidth < 56;
    const currentMode = formatTuiMode(this.currentMode);
    const rows = this.rows();
    const focusedRow = rows[this.selectedIndex];
    const preferenceRows = rows.flatMap((row, index) => {
      if (row.kind === 'switch') {
        return renderSwitch(row.item, this.views.get(row.item.id) ?? { kind: 'loading' }, {
          focused: index === this.selectedIndex,
          width: contentWidth,
        });
      }
      if (row.kind === 'number') {
        return renderNumber(row.item, this.numberViews.get(row.item.id) ?? { kind: 'loading' }, {
          focused: index === this.selectedIndex,
          editing: this.editingNumber?.id === row.item.id ? this.editingNumber : undefined,
          width: contentWidth,
        });
      }
      return [];
    });
    return renderQuestionnaireFrame(
      {
        title: safeWidth < 42 ? `Settings · ${currentMode}` : 'Settings',
        ...(safeWidth >= 42 ? { meta: `TUI mode · ${currentMode}` } : {}),
        body: [
          chalk.hex(colors.muted)(
            compact
              ? 'Choose how MCode fills this terminal.'
              : 'Choose how MCode uses this terminal.',
          ),
          '',
          ...rows.flatMap((row, index) =>
            row.kind === 'mode'
              ? renderMode(row.mode, {
                  active: row.mode === this.currentMode,
                  focused: index === this.selectedIndex,
                  compact,
                  width: contentWidth,
                })
              : [],
          ),
          ...(preferenceRows.length > 0
            ? ['', chalk.hex(colors.muted)('Preferences'), ...preferenceRows]
            : []),
        ],
        footer: footerText(safeWidth, {
          hasPreferences: preferenceRows.length > 0,
          focusedKind: focusedRow?.kind ?? 'mode',
          editingNumber: Boolean(this.editingNumber),
        }),
      },
      safeWidth,
      'signal',
    );
  }

  private rows(): SettingsRow[] {
    return [
      ...TUI_MODES.map((mode) => ({ kind: 'mode' as const, mode })),
      ...this.switches
        .filter((item) => !this.hidden.has(`switch:${item.id}`))
        .map((item) => ({ kind: 'switch' as const, item })),
      ...this.numbers
        .filter((item) => !this.hidden.has(`number:${item.id}`))
        .map((item) => ({ kind: 'number' as const, item })),
    ];
  }

  private applyMode(selectedMode: TuiMode | undefined): void {
    if (!selectedMode || selectedMode === this.currentMode) {
      this.close();
      return;
    }
    if (this.onTuiModeChange(selectedMode)) {
      this.currentMode = selectedMode;
      this.close();
    } else {
      this.selectedIndex = TUI_MODES.indexOf(this.currentMode);
    }
  }

  private close(): void {
    this.closed = true;
    this.editingNumber = undefined;
    this.onClose();
  }

  private async load(item: TuiSettingsSwitch): Promise<void> {
    let view: SwitchView | undefined;
    try {
      const state = await item.read();
      view = state ? { kind: 'ready', state } : undefined;
    } catch {
      view = { kind: 'failed', message: item.describeFailure('read') };
    }
    if (!view) {
      this.hide(`switch:${item.id}`);
    } else {
      this.views.set(item.id, view);
    }
    this.notify();
  }

  private async loadNumber(item: TuiSettingsNumber): Promise<void> {
    let view: NumberView | undefined;
    try {
      const state = await item.read();
      view =
        state && isValidMinInteger(state.value, item.min) ? { kind: 'ready', state } : undefined;
    } catch {
      view = { kind: 'failed', message: item.describeFailure('read') };
    }
    if (!view) {
      this.hide(`number:${item.id}`);
    } else {
      this.numberViews.set(item.id, view);
    }
    this.notify();
  }

  private async toggle(item: TuiSettingsSwitch): Promise<void> {
    const view = this.views.get(item.id);
    // A switch whose value is unknown or being saved cannot be flipped safely.
    if (!view || view.kind === 'loading' || view.kind === 'saving' || !view.state) {
      if (view?.kind === 'failed' && !view.state) {
        this.views.set(item.id, { kind: 'loading' });
        this.notify();
        await this.load(item);
      }
      return;
    }
    const previous = view.state;
    this.views.set(item.id, { kind: 'saving', state: previous });
    this.notify();
    let next: SwitchView | undefined;
    try {
      const state = await item.write(!previous.enabled);
      next = state ? { kind: 'ready', state } : undefined;
    } catch {
      next = { kind: 'failed', message: item.describeFailure('write'), state: previous };
      if (this.closed) this.onClosedFailure?.(`${item.label}: ${next.message}`);
    }
    if (!next) {
      this.hide(`switch:${item.id}`);
    } else {
      this.views.set(item.id, next);
    }
    this.notify();
  }

  private async activateNumber(item: TuiSettingsNumber): Promise<void> {
    const view = this.numberViews.get(item.id);
    if (!view || view.kind === 'loading' || view.kind === 'saving' || !view.state) {
      if (view?.kind === 'failed' && !view.state) {
        this.numberViews.set(item.id, { kind: 'loading' });
        this.notify();
        await this.loadNumber(item);
      }
      return;
    }
    const input = createNumberInput();
    input.setValue(String(view.state.value));
    input.moveCursorToEnd();
    const edit: NumberEditState = {
      id: item.id,
      input,
      fresh: true,
    };
    input.onEscape = () => {
      if (this.editingNumber === edit) {
        this.editingNumber = undefined;
        this.notify();
      }
    };
    input.onSubmit = (rawDraft) => {
      if (this.editingNumber !== edit) return;
      const checked = validateIntegerDraft(rawDraft, normalizeMin(item.min), { allowEmpty: false });
      if (!checked.ok) {
        edit.fresh = false;
        edit.validationError = checked.error;
        this.notify();
        return;
      }
      this.editingNumber = undefined;
      void this.commitNumber(item, checked.value);
    };
    this.editingNumber = edit;
    this.notify();
  }

  private handleNumberEditInput(
    item: TuiSettingsNumber,
    edit: NumberEditState,
    data: string,
  ): void {
    if (edit.fresh) {
      const probe = probeNumberInput(data);
      if (probe.insertsText) {
        edit.input.setValue('');
      }
      if (probe.consumesFreshState) {
        edit.fresh = false;
      }
    }
    const previousDraft = edit.input.getValue();
    edit.input.handleInput(data);
    if (this.editingNumber !== edit) return;

    let currentDraft = edit.input.getValue();
    if (currentDraft.length > MAX_DRAFT_BUFFER_LENGTH) {
      currentDraft = currentDraft.slice(0, MAX_DRAFT_BUFFER_LENGTH);
      edit.input.setValue(currentDraft);
      edit.input.moveCursorToEnd();
    }
    if (currentDraft !== previousDraft) {
      const liveCheck = validateIntegerDraft(currentDraft, normalizeMin(item.min), {
        allowEmpty: true,
      });
      edit.validationError = liveCheck.ok ? undefined : liveCheck.error;
    }
    this.notify();
  }

  private async stepNumber(item: TuiSettingsNumber, delta: -1 | 1): Promise<void> {
    const view = this.numberViews.get(item.id);
    if (!view || view.kind === 'loading' || view.kind === 'saving' || !view.state) return;
    const min = normalizeMin(item.min);
    const nextValue = view.state.value + delta;
    if (!Number.isSafeInteger(nextValue) || nextValue < min) return;
    await this.commitNumber(item, nextValue);
  }

  private async commitNumber(item: TuiSettingsNumber, nextValue: number): Promise<void> {
    const view = this.numberViews.get(item.id);
    if (!view || view.kind === 'loading' || view.kind === 'saving' || !view.state) return;
    const previous = view.state;
    if (nextValue === previous.value) {
      if (view.kind !== 'ready') {
        this.numberViews.set(item.id, { kind: 'ready', state: previous });
      }
      this.notify();
      return;
    }
    this.numberViews.set(item.id, { kind: 'saving', state: previous });
    this.notify();
    let next: NumberView | undefined;
    try {
      const state = await item.write(nextValue);
      next =
        state && isValidMinInteger(state.value, item.min) ? { kind: 'ready', state } : undefined;
    } catch {
      next = { kind: 'failed', message: item.describeFailure('write'), state: previous };
      if (this.closed) this.onClosedFailure?.(`${item.label}: ${next.message}`);
    }
    if (!next) {
      this.hide(`number:${item.id}`);
    } else {
      this.numberViews.set(item.id, next);
    }
    this.notify();
  }

  private hide(key: string): void {
    const selected = rowKey(this.rows()[this.selectedIndex]);
    this.hidden.add(key);
    if (this.editingNumber && `number:${this.editingNumber.id}` === key) {
      this.editingNumber = undefined;
    }
    const remaining = this.rows();
    // rows() builds fresh objects, so the focused row is found again by identity key.
    const kept = selected ? remaining.findIndex((row) => rowKey(row) === selected) : -1;
    this.selectedIndex =
      kept >= 0 ? kept : Math.min(this.selectedIndex, Math.max(0, remaining.length - 1));
  }

  private notify(): void {
    if (!this.closed) this.onChanged();
  }
}

function createNumberInput(): Input {
  return new Input({
    prompt: '',
    transformPaste: (value) => value.replace(/[\r\n]+/gu, '').trim(),
  });
}

function probeNumberInput(data: string): {
  readonly insertsText: boolean;
  readonly consumesFreshState: boolean;
} {
  const startsBracketedPaste = data.includes('\x1b[200~');
  const probe = createNumberInput();
  let submitted = false;
  let escaped = false;
  probe.onSubmit = () => {
    submitted = true;
  };
  probe.onEscape = () => {
    escaped = true;
  };
  probe.handleInput(data);
  const insertsText =
    !submitted && !escaped && (startsBracketedPaste || probe.getValue().length > 0);
  const kb = getKeybindings();
  const editsOrMovesExistingDraft =
    kb.matches(data, 'tui.editor.deleteCharBackward') ||
    kb.matches(data, 'tui.editor.deleteCharForward') ||
    kb.matches(data, 'tui.editor.deleteWordBackward') ||
    kb.matches(data, 'tui.editor.deleteWordForward') ||
    kb.matches(data, 'tui.editor.deleteToLineStart') ||
    kb.matches(data, 'tui.editor.deleteToLineEnd') ||
    kb.matches(data, 'tui.editor.cursorLeft') ||
    kb.matches(data, 'tui.editor.cursorRight') ||
    kb.matches(data, 'tui.editor.cursorLineStart') ||
    kb.matches(data, 'tui.editor.cursorLineEnd') ||
    kb.matches(data, 'tui.editor.cursorWordLeft') ||
    kb.matches(data, 'tui.editor.cursorWordRight');
  return {
    insertsText,
    consumesFreshState: insertsText || submitted || escaped || editsOrMovesExistingDraft,
  };
}

function rowKey(row: SettingsRow | undefined): string | undefined {
  if (!row) return undefined;
  if (row.kind === 'mode') return `mode:${row.mode}`;
  return `${row.kind}:${row.item.id}`;
}

function normalizeMin(min: number | undefined): number {
  return typeof min === 'number' && Number.isSafeInteger(min) && min > 0 ? min : 1;
}

function isValidMinInteger(value: unknown, min?: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= normalizeMin(min);
}

type DraftValidationResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string };

function validateIntegerDraft(
  draft: string,
  min: number,
  options: { readonly allowEmpty: boolean },
): DraftValidationResult {
  const trimmed = draft.trim();
  if (!trimmed) {
    return options.allowEmpty
      ? { ok: true, value: min }
      : { ok: false, error: `Enter a positive integer (${String(min)} or greater).` };
  }
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false, error: 'Only positive integers are allowed.' };
  }
  const exact = BigInt(trimmed);
  if (exact < BigInt(min)) {
    return { ok: false, error: `Enter a positive integer (${String(min)} or greater).` };
  }
  if (exact > MAX_SAFE_INTEGER_BIGINT) {
    return {
      ok: false,
      error: `Enter an integer up to ${String(Number.MAX_SAFE_INTEGER)}.`,
    };
  }
  return { ok: true, value: Number(exact) };
}

function readInputCursorOffset(input: Input, draft: string): number {
  const probeWidth = Math.max(4, visibleWidth(draft) + 4);
  const rendered = input.render(probeWidth)[0] ?? '';
  const reverseMarkerIndex = rendered.indexOf('\x1b[7m');
  if (reverseMarkerIndex < 0) return draft.length;
  return Math.max(0, Math.min(draft.length, reverseMarkerIndex));
}

function formatNumberEditPill(input: Input, width: number): string {
  const draft = input.getValue();
  const cursor = readInputCursorOffset(input, draft);
  const maxDraftChars = Math.max(4, Math.min(20, width - 10));
  if (draft.length <= maxDraftChars) {
    return `[${draft.slice(0, cursor)}▏${draft.slice(cursor)}]`;
  }
  const halfWindow = Math.floor(maxDraftChars / 2);
  let start = Math.max(0, cursor - halfWindow);
  let end = Math.min(draft.length, start + maxDraftChars);
  start = Math.max(0, end - maxDraftChars);
  if (start > 0 && end - start >= maxDraftChars) start += 1;
  if (end < draft.length && end - start >= maxDraftChars - (start > 0 ? 1 : 0)) end -= 1;
  const clampedStart = Math.min(start, cursor);
  const clampedEnd = Math.max(end, cursor);
  const leftEllipsis = clampedStart > 0 ? '…' : '';
  const rightEllipsis = clampedEnd < draft.length ? '…' : '';
  return `[${leftEllipsis}${draft.slice(clampedStart, cursor)}▏${draft.slice(cursor, clampedEnd)}${rightEllipsis}]`;
}

function footerText(
  width: number,
  state: {
    readonly hasPreferences: boolean;
    readonly focusedKind: SettingsRow['kind'];
    readonly editingNumber: boolean;
  },
): string {
  if (state.editingNumber) {
    return width < 48
      ? '0-9 edit · Enter save · Esc back'
      : 'Type a number · Enter save · Esc cancel';
  }
  if (state.focusedKind === 'number') {
    return width < 48
      ? '↑/↓ move · ←/→ · Enter · Esc'
      : '↑/↓ select · ←/→ adjust · Enter edit · Esc close';
  }
  if (width < 42) return '↑/↓ move · Enter · Esc close';
  return state.hasPreferences
    ? '↑/↓ select · Enter apply or switch · Esc close'
    : '↑/↓ select · Enter apply · Esc cancel';
}

function renderMode(
  mode: TuiMode,
  options: {
    readonly active: boolean;
    readonly focused: boolean;
    readonly compact: boolean;
    readonly width: number;
  },
): string[] {
  const prefix = options.focused ? chalk.bold.hex(colors.signal)('›') : ' ';
  const label = (options.focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
    formatTuiMode(mode).padEnd(10),
  );
  const status = options.active ? chalk.hex(colors.signal)('● current') : '';
  const description = chalk.hex(colors.muted)(TUI_MODE_DESCRIPTIONS[mode]);
  const heading = `${prefix} ${label}`;

  if (options.compact) {
    return [
      fitWithRightMeta(heading, status, options.width),
      truncateToWidth(`  ${description}`, options.width, ''),
    ];
  }
  return [fitWithRightMeta(`${heading}  ${description}`, status, options.width)];
}

function renderSwitch(
  item: TuiSettingsSwitch,
  view: SwitchView,
  options: { readonly focused: boolean; readonly width: number },
): string[] {
  const prefix = options.focused ? chalk.bold.hex(colors.signal)('›') : ' ';
  const labelText = item.tag ? `${item.label} (${item.tag})` : item.label;
  const label = (options.focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
    labelText,
  );
  const state = 'state' in view ? view.state : undefined;
  const value =
    view.kind === 'loading'
      ? chalk.hex(colors.muted)('…')
      : view.kind === 'saving'
        ? chalk.hex(colors.muted)('saving…')
        : state
          ? state.enabled
            ? chalk.hex(colors.signal)('● on')
            : chalk.hex(colors.muted)('○ off')
          : chalk.hex(colors.error)('unavailable');
  const lines = [fitWithRightMeta(`${prefix} ${label}`, value, options.width)];
  const indent = '    ';
  if (view.kind === 'failed') {
    lines.push(
      truncateToWidth(`${indent}${chalk.hex(colors.error)(view.message)}`, options.width, '…'),
    );
  }
  // The description explains the focused row; a note (where a change applies) always shows.
  const detail = [
    ...(options.focused ? [item.description] : []),
    ...(state?.note ? [state.note] : []),
  ];
  for (const text of detail) {
    lines.push(truncateToWidth(`${indent}${chalk.hex(colors.muted)(text)}`, options.width, '…'));
  }
  return lines;
}

function renderNumber(
  item: TuiSettingsNumber,
  view: NumberView,
  options: {
    readonly focused: boolean;
    readonly editing: NumberEditState | undefined;
    readonly width: number;
  },
): string[] {
  const prefix = options.focused ? chalk.bold.hex(colors.signal)('›') : ' ';
  const labelText = item.tag ? `${item.label} (${item.tag})` : item.label;
  const label = (options.focused ? chalk.bold.hex(colors.signal) : chalk.hex(colors.text))(
    labelText,
  );
  const state = 'state' in view ? view.state : undefined;
  const value = options.editing
    ? chalk.bold.hex(colors.signal)(formatNumberEditPill(options.editing.input, options.width))
    : view.kind === 'loading'
      ? chalk.hex(colors.muted)('…')
      : view.kind === 'saving'
        ? chalk.hex(colors.muted)('saving…')
        : state
          ? chalk.hex(colors.signal)(String(state.value))
          : chalk.hex(colors.error)('unavailable');
  const lines = [fitWithRightMeta(`${prefix} ${label}`, value, options.width)];
  const indent = '    ';
  if (options.editing?.validationError) {
    lines.push(
      truncateToWidth(
        `${indent}${chalk.hex(colors.error)(options.editing.validationError)}`,
        options.width,
        '…',
      ),
    );
  } else if (view.kind === 'failed') {
    lines.push(
      truncateToWidth(`${indent}${chalk.hex(colors.error)(view.message)}`, options.width, '…'),
    );
  }
  const detail = [
    ...(options.focused ? [item.description] : []),
    ...(state?.note ? [state.note] : []),
  ];
  for (const text of detail) {
    lines.push(truncateToWidth(`${indent}${chalk.hex(colors.muted)(text)}`, options.width, '…'));
  }
  return lines;
}

function formatTuiMode(mode: TuiMode): string {
  return mode === 'regular' ? 'Regular' : 'Fullscreen';
}

function fitWithRightMeta(content: string, meta: string, width: number): string {
  if (!meta) return truncateToWidth(content, width, '');
  const metaWidth = visibleWidth(meta);
  if (metaWidth >= width) return truncateToWidth(meta, width, '…');
  const gap = width - visibleWidth(content) - metaWidth;
  if (gap >= 2) return `${content}${' '.repeat(gap)}${meta}`;
  const contentWidth = Math.max(0, width - metaWidth - 2);
  if (contentWidth === 0) return truncateToWidth(meta, width, '…');
  return `${truncateToWidth(content, contentWidth, '')}  ${meta}`;
}

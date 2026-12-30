import { modifierBit } from './browser-action-helpers.js';
import {
  browserKeyDescriptor,
  browserKeyPressEvents,
  browserPhysicalKeyDescriptor,
  browserPrintableKeyDescriptor,
  browserShiftedKey,
  type BrowserKeyDescriptor,
} from './browser-keyboard.js';
import { BrowserScriptOperationError } from './browser-script-worker.js';
import { inputCoordinate, type BrowserSessionState } from './browser-state.js';
import { withTimeout } from './operation-timeout.js';

/** Release events get their own budget, independent of an aborted caller. */
export const BROWSER_INPUT_RELEASE_BUDGET_MS = 2_000;
/** Characters one keyboard.type / insertText call may send. */
export const BROWSER_INPUT_MAX_TYPE_CHARS = 2_000;
const MAX_HELD_KEYS = 16;
const CONTROL_MODIFIER = 2;
const META_MODIFIER = 4;
const SHIFT_MODIFIER = 8;

export type BrowserInputEvent = { method: string; params: Record<string, unknown> };

interface HeldKey {
  readonly descriptor: BrowserKeyDescriptor;
  readonly modifier: number;
}

/**
 * Keyboard and mouse as one device a caller holds keys and buttons on: the
 * held keys and buttons, the modifier bits they set, and the pointer
 * position. A run_script page script owns one for its run; a Browser Core
 * session owns one for the Browser programs that run on its page. Every event
 * goes through `send` (the root page session: CDP routes input by viewport).
 *
 * The pointer position is only what this device set: the real pointer is
 * moved by other actions too, so positionless operations (down, up, wheel)
 * need a move or click first instead of silently acting at (0, 0).
 */
export class BrowserHeldInput {
  private readonly heldKeys = new Map<string, HeldKey>();
  private readonly heldButtons = new Set<string>();
  private modifierBits = 0;
  private pointer: { x: number; y: number } | undefined;
  private keyEventCount = 0;
  private mouseEventCount = 0;

  constructor(
    private readonly session: BrowserSessionState,
    private readonly send: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  ) {}

  get keyEvents(): number {
    return this.keyEventCount;
  }

  get mouseEvents(): number {
    return this.mouseEventCount;
  }

  /** CDP modifier bits of the keys held now. */
  get modifiers(): number {
    return this.modifierBits;
  }

  /** Any key or mouse button is held. */
  get holding(): boolean {
    return this.heldKeys.size > 0 || this.heldButtons.size > 0;
  }

  /** CDP `buttons` mask of the buttons held now. */
  get buttons(): number {
    return heldButtonMask(this.heldButtons);
  }

  /** Another action moved the real pointer there (a locator click, a hover). */
  notePointer(x: number, y: number): void {
    this.pointer = { x, y };
  }

  /** Something outside this device moved the real pointer to an unknown place. */
  forgetPointer(): void {
    this.pointer = undefined;
  }

  isKeyHeld(key: string): boolean {
    return this.heldKeys.has(scriptKeyDescriptor(key).code);
  }

  isButtonHeld(button: string): boolean {
    return this.heldButtons.has(button);
  }

  /**
   * A one-off press of a held key would send its keyUp and end the hold while
   * it is still recorded as down: refused, as keyboard.type refuses it.
   */
  assertNotHeld(key: string): void {
    const { code } = scriptKeyDescriptor(key);
    if (!this.heldKeys.has(code)) return;
    throw new BrowserScriptOperationError(
      'KEY_ALREADY_HELD',
      `Pressing ${key} would release held key ${code}; call keyboard.up('${key}') first`,
    );
  }

  /**
   * A click with a held button would send its mouseup and end the hold (a
   * drag) while it is still recorded as down: refused before the press.
   */
  assertButtonNotHeld(button: string): void {
    if (!this.heldButtons.has(button)) return;
    throw new BrowserScriptOperationError(
      'BUTTON_ALREADY_HELD',
      `Clicking with the ${button} button would release it while it is held; call mouse.up() first`,
    );
  }

  async key(type: 'down' | 'up', key: string): Promise<void> {
    if (!key)
      throw new BrowserScriptOperationError('INVALID_KEY', 'Key must be a non-empty string');
    const descriptor = scriptKeyDescriptor(key);
    if (type === 'down') {
      if (!this.heldKeys.has(descriptor.code) && this.heldKeys.size >= MAX_HELD_KEYS) {
        throw new BrowserScriptOperationError(
          'TOO_MANY_HELD_KEYS',
          `At most ${MAX_HELD_KEYS} keys can be held at once`,
        );
      }
      const modifier = modifierBit(descriptor.key);
      const autoRepeat = this.heldKeys.has(descriptor.code);
      this.heldKeys.set(descriptor.code, { descriptor, modifier });
      this.modifierBits |= modifier;
      await this.dispatchKey('keyDown', descriptor, autoRepeat);
      return;
    }
    const held = this.heldKeys.get(descriptor.code);
    if (held?.modifier) this.modifierBits &= ~held.modifier;
    await this.dispatchKey('keyUp', held?.descriptor ?? descriptor, false);
    // Forget the key only once its keyUp reached the page; an aborted
    // dispatch leaves it for the release.
    this.heldKeys.delete(descriptor.code);
  }

  /**
   * Same rule as the virtual-editor typing path: characters with a physical
   * US-layout key are typed as key events; everything else (CJK, emoji,
   * control characters) is inserted with Input.insertText, which is how
   * Chrome receives IME-committed text.
   */
  async type(text: string, delayMs: number, wait: (ms: number) => Promise<void>): Promise<void> {
    const strokes = Array.from(limitedInputText(text)).map((char) => typedStroke(char));
    // Typing a key that is held would send a keyUp and end the hold early
    // while it is still recorded as down. Reject the call up front so the
    // page and the held-key record cannot diverge.
    const conflict = strokes
      .flatMap((stroke) => (stroke.key ? [stroke.key.code] : []))
      .find((code) => this.heldKeys.has(code));
    if (conflict) {
      throw new BrowserScriptOperationError(
        'KEY_ALREADY_HELD',
        `keyboard.type would release held key ${conflict}; call keyboard.up('${conflict}') first`,
      );
    }
    for (const stroke of strokes) {
      if (stroke.key) {
        // Track each typed key like a held key so cancellation between
        // keyDown and keyUp still releases it.
        this.heldKeys.set(stroke.key.code, { descriptor: stroke.key, modifier: 0 });
        await this.dispatchKey('keyDown', stroke.key, false);
        await this.dispatchKey('keyUp', stroke.key, false);
        this.heldKeys.delete(stroke.key.code);
      } else {
        await this.send('Input.insertText', { text: stroke.text });
      }
      if (delayMs > 0) await wait(delayMs);
    }
  }

  /** Moves in `steps` interpolated events; without a known start it jumps to the target. */
  async move(x: number, y: number, steps = 1): Promise<void> {
    const from = this.pointer ?? { x, y };
    const count = this.pointer ? Math.max(1, Math.min(100, Math.floor(steps))) : 1;
    for (let step = 1; step <= count; step += 1) {
      this.pointer = {
        x: from.x + ((x - from.x) * step) / count,
        y: from.y + ((y - from.y) * step) / count,
      };
      await this.dispatchMouse('mouseMoved', {});
    }
  }

  async button(
    type: 'mousePressed' | 'mouseReleased',
    button: string,
    clickCount = 1,
  ): Promise<void> {
    // Reject before recording the press: a refused down must leave no held
    // state behind (no later release at (0, 0), no stray button mask).
    this.requirePointer();
    if (type === 'mousePressed') this.heldButtons.add(button);
    await this.dispatchMouse(type, {
      button,
      clickCount: Math.max(1, Math.floor(clickCount)),
      // The release event reports the buttons still down after it.
      ...(type === 'mouseReleased' ? { buttons: heldButtonMask(this.heldButtons, button) } : {}),
    });
    if (type === 'mouseReleased') this.heldButtons.delete(button);
  }

  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.dispatchMouse('mouseWheel', { deltaX, deltaY });
  }

  /**
   * Every held button and key as release events, in the order keyboard.up()
   * would send them, and the names released (`mouse:<button>` and key codes).
   * The device forgets them and the pointer: the caller delivers the events.
   */
  takeRelease(): { released: string[]; events: BrowserInputEvent[] } {
    const released: string[] = [];
    const events: BrowserInputEvent[] = [];
    for (const button of [...this.heldButtons]) {
      this.heldButtons.delete(button);
      released.push(`mouse:${button}`);
      events.push({
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseReleased',
          // A held button implies the press set a position; fall back to the
          // origin only to keep the release itself unconditional.
          ...inputCoordinate(this.session, this.pointer ?? { x: 0, y: 0 }),
          button,
          clickCount: 1,
          modifiers: this.modifierBits,
          buttons: heldButtonMask(this.heldButtons),
        },
      });
    }
    for (const [code, held] of [...this.heldKeys].reverse()) {
      this.heldKeys.delete(code);
      // Same order as keyboard.up(): a modifier's own bit clears before its
      // keyUp, while other held modifiers still apply (D under Shift is "D").
      if (held.modifier) this.modifierBits &= ~held.modifier;
      released.push(held.descriptor.code);
      events.push({
        method: 'Input.dispatchKeyEvent',
        params: this.keyEventParams('keyUp', held.descriptor, false),
      });
    }
    this.pointer = undefined;
    return { released, events };
  }

  private requirePointer(): { x: number; y: number } {
    if (!this.pointer) {
      throw new BrowserScriptOperationError(
        'POINTER_POSITION_UNKNOWN',
        'Call page.mouse.move(x, y) or page.mouse.click(x, y) before mouse.down/up/wheel; the pointer position is not carried between actions',
      );
    }
    return this.pointer;
  }

  private async dispatchMouse(type: string, extra: Record<string, unknown>): Promise<void> {
    const pointer = this.requirePointer();
    this.mouseEventCount += 1;
    await this.send('Input.dispatchMouseEvent', {
      type,
      ...inputCoordinate(this.session, pointer),
      modifiers: this.modifierBits,
      buttons: heldButtonMask(this.heldButtons),
      ...extra,
    });
  }

  /**
   * One-off key press under the currently held modifiers plus any explicit
   * combo modifiers, sharing US-layout Shift and text rules with key('down').
   */
  async press(key: string, extraModifiers: readonly string[] = []): Promise<void> {
    if (!key)
      throw new BrowserScriptOperationError('INVALID_KEY', 'Key must be a non-empty string');
    this.assertNotHeld(key);
    const descriptor = scriptKeyDescriptor(key);
    const extraMask = extraModifiers.reduce((mask, mod) => mask | modifierBit(mod), 0);
    const ownModifier = modifierBit(descriptor.key);
    const downModifiers = this.modifierBits | extraMask | ownModifier;
    const upModifiers = this.modifierBits | extraMask;
    if (
      descriptor.code === 'KeyA' &&
      (upModifiers === CONTROL_MODIFIER || upModifiers === META_MODIFIER)
    ) {
      const selectAll = browserKeyPressEvents(key, upModifiers);
      this.keyEventCount += 2;
      await this.send('Input.dispatchKeyEvent', selectAll.keyDown);
      await this.send('Input.dispatchKeyEvent', selectAll.keyUp);
      return;
    }
    await this.dispatchKey('keyDown', descriptor, false, downModifiers);
    await this.dispatchKey('keyUp', descriptor, false, upModifiers);
  }

  private async dispatchKey(
    type: 'keyDown' | 'keyUp',
    descriptor: BrowserKeyDescriptor,
    autoRepeat: boolean,
    modifiers = this.modifierBits,
  ): Promise<void> {
    this.keyEventCount += 1;
    await this.send(
      'Input.dispatchKeyEvent',
      this.keyEventParams(type, descriptor, autoRepeat, modifiers),
    );
  }

  /**
   * Key event as a physical US keyboard reports it under the current
   * modifiers: Shift selects the key's shifted character (D, !, ?), and
   * Ctrl/Alt/Meta shortcuts insert no text. Input and the release share this
   * so a page that tracks `event.key` sees matching pairs.
   */
  private keyEventParams(
    type: 'keyDown' | 'keyUp',
    descriptor: BrowserKeyDescriptor,
    autoRepeat: boolean,
    modifiers = this.modifierBits,
  ): Record<string, unknown> {
    const shiftedKey =
      (modifiers & SHIFT_MODIFIER) !== 0 && descriptor.text !== undefined
        ? browserShiftedKey(descriptor.code)
        : undefined;
    const key = shiftedKey ?? descriptor.key;
    const text =
      type === 'keyDown' && descriptor.text !== undefined && (modifiers & ~SHIFT_MODIFIER) === 0
        ? (shiftedKey ?? descriptor.text)
        : undefined;
    return {
      type,
      key,
      code: descriptor.code,
      modifiers,
      ...(descriptor.windowsVirtualKeyCode === undefined
        ? {}
        : { windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode }),
      ...(text === undefined ? {} : { text, unmodifiedText: descriptor.text }),
      ...(autoRepeat ? { autoRepeat: true } : {}),
    };
  }
}

/**
 * Send release events in order on a fresh bounded budget, independent of any
 * aborted caller signal. Returns the events that did not reach the page, in
 * order, so a caller can retry them after the connection is recovered.
 */
export async function deliverInputRelease(
  session: BrowserSessionState,
  events: readonly BrowserInputEvent[],
): Promise<BrowserInputEvent[]> {
  const deadline = Date.now() + BROWSER_INPUT_RELEASE_BUDGET_MS;
  const undelivered: BrowserInputEvent[] = [];
  for (const event of events) {
    try {
      const timeoutMs = Math.max(1, deadline - Date.now());
      await withTimeout(
        session.transport.send(event.method, event.params, undefined, { timeoutMs }),
        timeoutMs,
        event.method,
      );
    } catch {
      undelivered.push(event);
    }
  }
  return undelivered;
}

export function limitedInputText(text: string): string {
  if (text.length > BROWSER_INPUT_MAX_TYPE_CHARS) {
    throw new BrowserScriptOperationError(
      'TEXT_TOO_LONG',
      `Text input is limited to ${BROWSER_INPUT_MAX_TYPE_CHARS} characters per call`,
    );
  }
  return text;
}

const MODIFIER_KEYS: Readonly<Record<string, BrowserKeyDescriptor>> = {
  shift: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
  control: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
  ctrl: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
  alt: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
  meta: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
  command: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
};

/**
 * Resolve Playwright-style key names: `KeyW`/`Digit5` codes, modifier names,
 * and the shared named/printable keys. Physical codes are kept distinct so
 * games listening to `event.code` see the key the caller asked for.
 */
function scriptKeyDescriptor(key: string): BrowserKeyDescriptor {
  const modifier = MODIFIER_KEYS[key.toLowerCase()];
  if (modifier) return modifier;
  return (
    browserPhysicalKeyDescriptor(key) ??
    (Array.from(key).length === 1 ? characterKeyDescriptor(key) : browserKeyDescriptor(key))
  );
}

/**
 * A single character keeps its own `key` and `text` ("!" stays "!"), as
 * Playwright sends it, but reports the physical US-layout `code` (Digit1) so
 * pages reading `event.code` and the Shift layer agree.
 */
function characterKeyDescriptor(char: string): BrowserKeyDescriptor {
  const printable = browserPrintableKeyDescriptor(char);
  if (!printable) return browserKeyDescriptor(char);
  return {
    key: char,
    code: printable.code,
    windowsVirtualKeyCode: printable.windowsVirtualKeyCode,
    text: char,
  };
}

/**
 * How keyboard.type delivers one character: a key event when the character
 * has a physical US-layout key, otherwise a text insertion. Control
 * characters such as \n and \t are inserted as text too: a synthetic
 * Enter/Tab key event does not insert a line break or a tab. Without this,
 * browserKeyDescriptor would produce a text-less key event for an emoji (two
 * UTF-16 units) and the character would be lost.
 */
function typedStroke(
  char: string,
): { key: BrowserKeyDescriptor; text?: never } | { key?: never; text: string } {
  return browserPrintableKeyDescriptor(char)
    ? { key: characterKeyDescriptor(char) }
    : { text: char };
}

/** Buttons still down, optionally excluding one being released. */
function heldButtonMask(buttons: ReadonlySet<string>, releasing?: string): number {
  let mask = 0;
  if (buttons.has('left') && releasing !== 'left') mask |= 1;
  if (buttons.has('right') && releasing !== 'right') mask |= 2;
  if (buttons.has('middle') && releasing !== 'middle') mask |= 4;
  return mask;
}

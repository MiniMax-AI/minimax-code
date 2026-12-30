import type {
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookDecision,
  PiBeforeLlmCallHookInput,
  RunTurnInput,
} from '@mavis/agent-core/pi-turn-runner';

import type { ContextUsageAnchorState } from '../../../compaction/execution/usage-anchor.js';
import { fitsReminderInFinalRequest } from './reminder-admission.js';

/**
 * What a Turn currently has to show for one window-frozen reminder.
 * - `ready`: the text to place when the window carries no copy yet.
 * - `none`: nothing to show right now; a copy already in the window stays frozen.
 * - `withdrawn`: no access at all, so every copy leaves the provider request.
 */
export type WindowReminderContent =
  | { readonly status: 'ready'; readonly content: string }
  | { readonly status: 'none' }
  | { readonly status: 'withdrawn' };

export interface PreparedWindowReminder {
  readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
  /** Run in order after compaction: request copy filtering first, then restoration. */
  readonly hooks: readonly PiBeforeLlmCallHook[];
}

/**
 * Final-request admission of one hidden marker: whether the request still fits
 * with the marker appended. Every durable reminder measures through this, so a
 * reminder that shares the window with the Memory summary and the PTC catalog
 * cannot admit itself against a request view its siblings already grew.
 */
export type WindowReminderAdmission = (
  input: PiBeforeLlmCallHookInput,
  marker: PiBeforeLlmCallHookInput['messages'][number],
) => boolean;

/**
 * The hidden message a window-frozen reminder places: never displayed, and
 * frozen for one context window so the copy in context stays byte-identical.
 */
export function createWindowFrozenMarker(customType: string, content: string) {
  return {
    role: 'custom' as const,
    customType,
    content,
    display: false as const,
    timestamp: Date.now(),
  };
}

/**
 * A hidden message appended near the start of the model-visible context and
 * frozen for one context window: the copy in context stays byte-identical even
 * after the source changes, so the prompt cache keeps hitting, and the current
 * text only replaces it once compaction has summarized the old copy away.
 *
 * The Memory summary and the PTC script catalog share this; each owns only its
 * own `customType` and its own loader.
 */
export async function prepareWindowFrozenReminder(input: {
  readonly customType: string;
  readonly content: WindowReminderContent;
  /**
   * Produces the text only when a copy really has to be written. A window that
   * already carries one places nothing now, so a caller that offers this is
   * never asked for its text on such a Turn: the PTC catalog would otherwise
   * read both script directories and every listed header again on every Turn
   * of an unchanged window.
   *
   * The restore hook runs it whenever a compaction drops the copy mid-Turn,
   * including on the Turn that placed the copy itself: the source can change
   * between placing a copy and restoring it (a script saved later in the same
   * Turn), and the new window is rebuilt from the prefix anyway, so the
   * restored text is the current one rather than the text this Turn started
   * with. A caller without a loader replays what it placed.
   */
  readonly loadContentWhenRestoring?: () => Promise<WindowReminderContent>;
  readonly hookInput: Parameters<PiBeforeLlmCallHook>[0];
  readonly usageAnchor: ContextUsageAnchorState;
  /** Called when a copy is really placed, not when one is merely available. */
  readonly onInjected?: () => void;
}): Promise<PreparedWindowReminder> {
  const { customType, hookInput, usageAnchor } = input;
  const admits: WindowReminderAdmission = (candidate, marker) =>
    fitsReminderInFinalRequest(candidate, marker, usageAnchor);
  const keepOne = createKeepWindowCopyHook(customType);
  const carried = carriesInWindow(customType, hookInput.canonicalMessages);
  // Without access no copy may reach the model, whatever the window already
  // carries. This is checked before the lazy branch below, so a window that
  // holds a copy stops sending it the moment access is lost instead of
  // freezing it until the next compaction. Deciding it is cheap: the caller
  // only reads the Session's own mode, never the source of the text.
  if (input.content.status === 'withdrawn') {
    return { beforeUserMessages: [], hooks: [createWithdrawAllHook(customType)] };
  }
  if (carried && input.loadContentWhenRestoring) {
    return {
      beforeUserMessages: [],
      hooks: [
        keepOne,
        createRestoreHook(customType, input.loadContentWhenRestoring, admits, input.onInjected),
      ],
    };
  }
  const ready = input.content.status === 'ready' ? input.content.content : undefined;
  if (ready === undefined) {
    // Nothing to place now. A caller that can read the source again still gets
    // a restore hook: the window may gain its first entry later in this very
    // Turn, and a compaction then rebuilds the window from the prefix, so
    // without the hook the new window would carry nothing at all. A caller
    // without a loader (the Memory summary) keeps the plain keep-one hook.
    return {
      beforeUserMessages: [],
      hooks: nothingPlacedHooks({
        customType,
        loadContentWhenRestoring: input.loadContentWhenRestoring,
        admits,
        onInjected: input.onInjected,
        canonicalMessages: hookInput.canonicalMessages,
      }),
    };
  }
  // A caller that can read the source again gets the current text restored,
  // because a compaction inside the Turn that placed the copy must not replay
  // a stale one: a script saved later in this very Turn would be missing from
  // the new window, and a deleted one would still be listed. A caller without
  // a loader (the Memory summary) replays exactly what it placed.
  const replayPlaced = (): WindowReminderContent => ({ status: 'ready', content: ready });
  const restore = createRestoreHook(
    customType,
    input.loadContentWhenRestoring ?? replayPlaced,
    admits,
    input.onInjected,
  );
  // A window that already carries a copy keeps it frozen; nothing is placed.
  if (carried) return { beforeUserMessages: [], hooks: [keepOne, restore] };
  const marker = createWindowFrozenMarker(customType, ready);
  const fits = admits(hookInput, marker);
  if (fits) input.onInjected?.();
  return { beforeUserMessages: fits ? [marker] : [], hooks: [keepOne, restore] };
}

/** Request-only: without access no copy may reach the model. */
function createWithdrawAllHook(customType: string): PiBeforeLlmCallHook {
  return (input) => withdrawAllDecision(customType, input.messages);
}

function withdrawAllDecision(
  customType: string,
  messages: Parameters<PiBeforeLlmCallHook>[0]['messages'],
) {
  if (!messages.some((message) => isMarker(customType, message))) return undefined;
  return {
    type: 'replaceRequestMessages' as const,
    reason: `${customType}_withdrawn`,
    messages: messages.filter((message) => !isMarker(customType, message)),
  };
}

/**
 * Request-only: sends exactly the frozen copy of the current window. Earlier
 * Runtimes appended a fresh copy whenever the text changed; keeping the latest
 * one matches what they sent, so upgrading does not move the prefix.
 */
function createKeepWindowCopyHook(customType: string): PiBeforeLlmCallHook {
  return (input) => {
    const keep = latestIndexInWindow(customType, input.messages);
    const extra = (message: unknown, index: number) =>
      isMarker(customType, message) && index !== keep;
    if (!input.messages.some(extra)) return undefined;
    return {
      type: 'replaceRequestMessages',
      reason: `${customType}_deduplicated`,
      messages: input.messages.filter((message, index) => !extra(message, index)),
    };
  };
}

/**
 * What a restore hook does once it has the source's current content: withdraw
 * every copy when access is gone, place nothing when there is nothing to place,
 * and otherwise append the frozen marker when it still fits.
 *
 * The two restore hooks differ only in when they decide to read the source
 * again — one when the window carries no copy, one when the compaction boundary
 * moved — so everything after that read lives here and the two cannot drift
 * apart.
 */
function restoreDecision(input: {
  readonly hookInput: PiBeforeLlmCallHookInput;
  readonly customType: string;
  readonly resolved: WindowReminderContent;
  readonly admits: WindowReminderAdmission;
  readonly onInjected: (() => void) | undefined;
}): PiBeforeLlmCallHookDecision | undefined {
  const { hookInput, customType, resolved, admits, onInjected } = input;
  // Access can be lost between placing a copy and restoring it.
  if (resolved.status === 'withdrawn') return withdrawAllDecision(customType, hookInput.messages);
  if (resolved.status !== 'ready') return undefined;
  const marker = createWindowFrozenMarker(customType, resolved.content);
  if (!admits(hookInput, marker)) return undefined;
  onInjected?.();
  return {
    type: 'appendMessage',
    reason: customType,
    message: marker,
    // Only takes effect after an initial compaction; otherwise the prepared
    // before-user message already covers the first request.
    ...(hookInput.phase === 'initial' ? { placement: 'before-current-user' as const } : {}),
  };
}

function createRestoreHook(
  customType: string,
  resolveContent: () => WindowReminderContent | Promise<WindowReminderContent>,
  admits: WindowReminderAdmission,
  onInjected: (() => void) | undefined,
): PiBeforeLlmCallHook {
  return async (input) => {
    // The window still carries a copy: nothing to restore.
    if (carriesInWindow(customType, input.canonicalMessages)) return undefined;
    const resolved = await resolveContent();
    return restoreDecision({ hookInput: input, customType, resolved, admits, onInjected });
  };
}

/**
 * The restore hook for a Turn that started with nothing to show. Such a window
 * can still gain its first entry later in the same Turn, and a compaction then
 * rebuilds the window from the prefix, so without this the new window would
 * carry no copy at all.
 *
 * Only a compaction that happened after `prepare` is worth a read:
 * without one the window still holds the prefix this Turn started with, and
 * inserting a copy mid-window would move it. Each new boundary is read once,
 * whatever the read returns, so a still-empty source is not read again on
 * every request of the same window.
 */
function nothingPlacedHooks(input: {
  readonly customType: string;
  readonly loadContentWhenRestoring: (() => Promise<WindowReminderContent>) | undefined;
  readonly admits: WindowReminderAdmission;
  readonly onInjected: (() => void) | undefined;
  readonly canonicalMessages: readonly unknown[];
}): readonly PiBeforeLlmCallHook[] {
  const keepOne = createKeepWindowCopyHook(input.customType);
  // A caller without a loader (the Memory summary) keeps the plain keep-one
  // hook: there is nothing it could read again.
  if (!input.loadContentWhenRestoring) return [keepOne];
  return [
    keepOne,
    createCompactionRestoreHook({
      customType: input.customType,
      loadContentWhenRestoring: input.loadContentWhenRestoring,
      admits: input.admits,
      preparedBoundary: latestCompactionBoundary(input.canonicalMessages),
      ...(input.onInjected ? { onInjected: input.onInjected } : {}),
    }),
  ];
}

/**
 * Restores a reminder in the window a compaction inside this Turn rebuilds.
 *
 * Only a compaction that happened after `prepare` is worth a read: without one
 * the window still holds the prefix this Turn started with, and inserting a copy
 * mid-window would move it. Each new boundary is read once, whatever the read
 * returns, so a still-empty source is not read again on every request of the
 * same window.
 *
 * `shouldSkip` lets a caller answer from the window alone before anything is
 * read or marked: a window that already carries the reminder in another shape
 * keeps exactly what it has, and that boundary stays unhandled so a later
 * compaction can still try again.
 */
export function createCompactionRestoreHook(input: {
  readonly customType: string;
  readonly loadContentWhenRestoring: () => WindowReminderContent | Promise<WindowReminderContent>;
  readonly preparedBoundary: string | undefined;
  readonly admits: WindowReminderAdmission;
  readonly shouldSkip?: (hookInput: PiBeforeLlmCallHookInput) => boolean;
  readonly onInjected?: () => void;
}): PiBeforeLlmCallHook {
  const { customType, loadContentWhenRestoring, preparedBoundary, admits, shouldSkip, onInjected } =
    input;
  const handled = new Set<string | undefined>();
  return async (hookInput) => {
    const boundary = latestCompactionBoundary(hookInput.canonicalMessages);
    if (boundary === preparedBoundary || handled.has(boundary)) return undefined;
    if (shouldSkip?.(hookInput)) return undefined;
    // Marked before the read, so one boundary is read once whether it comes
    // back ready, none or withdrawn.
    handled.add(boundary);
    const resolved = await loadContentWhenRestoring();
    return restoreDecision({ hookInput, customType, resolved, admits, onInjected });
  };
}

/**
 * Identifies the latest compaction boundary in a message list, or undefined
 * when the window was never compacted. Two lists reporting the same boundary
 * have the same model-visible prefix; a different one means a compaction
 * happened in between. The markers are the ones `latestIndexInWindow`
 * already treats as starting a fresh context.
 */
export function latestCompactionBoundary(messages: readonly unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRecord(message)) continue;
    const timestamp = String(message.timestamp ?? '');
    if (message.role === 'compactionSummary') {
      return `summary:${timestamp}:${String(message.summary ?? '')}`;
    }
    if (Object.hasOwn(message, 'archonCompaction')) {
      return `archon:${timestamp}:${JSON.stringify(message.archonCompaction)}`;
    }
  }
  return undefined;
}

/**
 * Whether a copy, whatever its text, is in context after the latest
 * compaction (or anywhere when never compacted).
 */
export function carriesInWindow(customType: string, messages: readonly unknown[]): boolean {
  return latestIndexInWindow(customType, messages) !== -1;
}

function latestIndexInWindow(customType: string, messages: readonly unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRecord(message)) continue;
    // Native summaries and legacy (archon) compaction markers both start a
    // fresh model-visible context; anything before them was summarized away.
    if (message.role === 'compactionSummary' || Object.hasOwn(message, 'archonCompaction')) {
      return -1;
    }
    if (isMarker(customType, message)) return index;
  }
  return -1;
}

function isMarker(customType: string, message: unknown): message is Record<string, unknown> {
  return isRecord(message) && message.role === 'custom' && message.customType === customType;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

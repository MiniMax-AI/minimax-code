import type {
  PiBeforeLlmCallHook,
  PiBeforeLlmCallHookInput,
  RunTurnInput,
} from '@mavis/agent-core/pi-turn-runner';

import {
  readLastPluginAgentsAnnouncement,
  renderPluginAgentsStaticReminder,
  type PluginAgentsAnnouncement,
} from '../../assembly/host-capability/plugin-agent-turn-roster.js';
import { announcedRuntimePrefix } from '../../execution/model-hooks/static-first-user-message.js';
import {
  carriesInWindow,
  createCompactionRestoreHook,
  createWindowFrozenMarker,
  latestCompactionBoundary,
} from './window-frozen-reminder.js';

/** @internal Exported only for focused tests. */
export const PLUGIN_AGENTS_ROSTER_CUSTOM_TYPE = 'plugin_agents_roster';

type RequestMessage = PiBeforeLlmCallHookInput['messages'][number];
type CanAppend = (input: PiBeforeLlmCallHookInput, marker: RequestMessage) => boolean;

/**
 * What one Turn does with the `<plugin-agents>` roster, decided by the prefix
 * builder that also strips the roster out of this Turn's user prefix.
 */
export interface PluginAgentsRosterTurn {
  /** This Turn's roster, the exact string its catalog inlined in the assembly prefix. */
  readonly current: string | undefined;
  /**
   * Whether this Turn may write the window's first durable copy: an ordinary
   * user Turn whose window carries no announcement yet.
   */
  readonly places: boolean;
  /**
   * Whether a compaction inside this Turn has to restore the roster in the
   * window it rebuilds.
   */
  readonly restores: boolean;
}

export interface PreparedPluginAgentsRosterReminder {
  readonly beforeUserMessages: NonNullable<RunTurnInput['beforeUserMessages']>;
  /** Run after compaction; never rewrites or removes a copy the window already carries. */
  readonly hooks: readonly PiBeforeLlmCallHook[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Where the active window starts: right after the newest compaction boundary. */
function windowStartIndex(messages: readonly unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRecord(message)) continue;
    // Native summaries and legacy (archon) compaction markers both start a
    // fresh model-visible context; anything before them was summarized away.
    if (message['role'] === 'compactionSummary' || Object.hasOwn(message, 'archonCompaction')) {
      return index + 1;
    }
  }
  return 0;
}

function readMarkerText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      isRecord(part) && part['type'] === 'text' ? [String(part['text'] ?? '')] : [],
    )
    .join('\n');
}

/** The announcement one persisted message carries, if it carries any at all. */
function readMessagePluginAgentsAnnouncement(
  message: Record<string, unknown>,
): PluginAgentsAnnouncement | undefined {
  if (message['role'] === 'custom' && message['customType'] === PLUGIN_AGENTS_ROSTER_CUSTOM_TYPE) {
    return readLastPluginAgentsAnnouncement(readMarkerText(message['content']));
  }
  if (message['role'] === 'user') {
    return readLastPluginAgentsAnnouncement(announcedRuntimePrefix(message));
  }
  return undefined;
}

/**
 * The roster the model currently holds, read from the persisted window itself
 * rather than from any per-session bookkeeping: the newest durable copy, or the
 * newest declaration a persisted runtime user prefix of the window carries.
 *
 * Nothing here writes, and nothing here reads a signed prefix: a window that
 * already announced a roster answers from what it already sent, so a later Turn
 * never moves a byte in front of a message that carries a thinking signature.
 */
export function readWindowPluginAgentsAnnouncement(
  messages: readonly unknown[] | undefined,
): PluginAgentsAnnouncement | undefined {
  const list = messages ?? [];
  // The window start is fixed for one read: recomputing it per message turned an
  // uncompacted window without plugins into a quadratic scan.
  const startIndex = windowStartIndex(list);
  for (let index = list.length - 1; index >= startIndex; index -= 1) {
    const message = list[index];
    if (!isRecord(message)) continue;
    const announcement = readMessagePluginAgentsAnnouncement(message);
    if (announcement) return announcement;
  }
  return undefined;
}

/** Whether the active window already told the model about a roster, whatever its text. */
function windowCarriesPluginAgentsAnnouncement(messages: readonly unknown[] | undefined): boolean {
  return readWindowPluginAgentsAnnouncement(messages) !== undefined;
}

function admits(
  canAppend: CanAppend | undefined,
  hookInput: PiBeforeLlmCallHookInput,
  marker: RequestMessage,
): boolean {
  return canAppend ? canAppend(hookInput, marker) : true;
}

/**
 * Places the roster as one durable hidden message, the way the Memory summary
 * and the PTC script catalog are placed: it enters Canonical History with
 * `beforeUserMessages`, so a restart, a session release or an LRU eviction can
 * never rebuild it in front of a message that already carries a thinking
 * signature.
 *
 * A window that already carries an announcement places nothing and keeps every
 * copy it has: mid-window changes reach the model through the next ordinary
 * user Turn's prefix instead, which is appended after the signed prefix rather
 * than inside it.
 */
export function preparePluginAgentsRosterReminder(input: {
  readonly turn: PluginAgentsRosterTurn | undefined;
  readonly hookInput: PiBeforeLlmCallHookInput;
  readonly canAppend?: CanAppend | undefined;
}): PreparedPluginAgentsRosterReminder {
  const { turn, hookInput } = input;
  const roster = turn?.current;
  if (!turn || !roster) return { beforeUserMessages: [], hooks: [] };
  const marker = createWindowFrozenMarker(
    PLUGIN_AGENTS_ROSTER_CUSTOM_TYPE,
    renderPluginAgentsStaticReminder(roster),
  );
  // A second copy would move the prefix, so a window that already carries a
  // durable copy keeps exactly the copy it has. Only a durable copy counts
  // here: the prefix builder already decided from the pure history that this
  // window announced nothing, while `canonicalMessages` also holds this Turn's
  // user message, which is not sent yet and whose own body a degraded
  // `canonicalTextRange` can make read like a runtime prefix.
  const carried = carriesInWindow(PLUGIN_AGENTS_ROSTER_CUSTOM_TYPE, hookInput.canonicalMessages);
  const placed =
    turn.places && !carried && admits(input.canAppend, hookInput, marker as RequestMessage);
  return {
    beforeUserMessages: placed ? [marker] : [],
    hooks: turn.restores
      ? [
          createCompactionRestoreHook({
            customType: PLUGIN_AGENTS_ROSTER_CUSTOM_TYPE,
            loadContentWhenRestoring: () => ({
              status: 'ready',
              content: renderPluginAgentsStaticReminder(roster),
            }),
            preparedBoundary: latestCompactionBoundary(hookInput.canonicalMessages),
            // A compaction tail can already declare a roster through a kept
            // user prefix, so the rebuilt window needs no second copy.
            shouldSkip: (nextHookInput) =>
              windowCarriesPluginAgentsAnnouncement(nextHookInput.canonicalMessages),
            admits: (nextHookInput, candidate) => admits(input.canAppend, nextHookInput, candidate),
          }),
        ]
      : [],
  };
}

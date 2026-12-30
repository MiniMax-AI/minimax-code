import type {
  PromptFillReason,
  PromptFillResult,
  PromptSuggestReason,
  PromptSuggestResult,
} from '../sdk/contracts/context.js';
import {
  validatePaneCloseId,
  validatePaneOpenOptions,
  validatePromptFillInput,
  validateSuggestionText,
  validateToastInput,
} from '../sdk/prompt-suggestion.js';
import type { ExtensionInvocation, ExtensionStreamSink, HostDiagnose } from '../contracts.js';
import { ExtensionServiceError } from '../errors.js';
import type { CallBoundary } from './call-boundary.js';
import type { ExtensionQueryAnswer, ExtensionQueryService } from './query.service.js';
import { EXTENSION_QUOTAS, PerPluginRateLimiter } from './quota.js';

/** Open panes one plugin may have in one session. */
const MAX_PANES_PER_PLUGIN = 16;
const FILL_REFUSALS: ReadonlySet<unknown> = new Set<PromptFillReason>(['draft', 'modal']);
const SUGGEST_REFUSALS: ReadonlySet<unknown> = new Set<PromptSuggestReason>([
  'draft-not-empty',
  'turn-running',
  'dismissed',
  'no-turn',
]);

/** A pane tab a plugin opened in a session. */
export interface ExtensionPaneEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
}

/**
 * The runtime's record of the pane tabs open in each session, the authority every renderer stream
 * starts from: a renderer that subscribes later (one opened after `session.start`, a reloaded
 * window, one back on the session) is told exactly which are open. `ctx.ui.open` adds
 * or retitles a tab, `ctx.ui.close` and the user's close remove it, and a plugin that stops being
 * active in the session takes its tabs with it. Kept in memory: a runtime restart re-runs
 * `session.start`, which reopens what the plugin opens there.
 */
export class ExtensionPaneRoster {
  /** `sessionId → pluginId\0id → entry`, in the order the tabs were first opened. */
  private readonly sessions = new Map<string, Map<string, ExtensionPaneEntry>>();

  /**
   * Adds the tab, or retitles an open one; false, keeping nothing, when it would be the plugin's
   * pane past `MAX_PANES_PER_PLUGIN` in the session.
   */
  open(sessionId: string, entry: ExtensionPaneEntry): boolean {
    const panes = this.sessions.get(sessionId) ?? new Map<string, ExtensionPaneEntry>();
    const key = paneKey(entry.pluginId, entry.id);
    if (!panes.has(key)) {
      let owned = 0;
      for (const pane of panes.values()) if (pane.pluginId === entry.pluginId) owned += 1;
      if (owned >= MAX_PANES_PER_PLUGIN) return false;
    }
    panes.set(key, entry);
    this.sessions.set(sessionId, panes);
    return true;
  }

  close(sessionId: string, pluginId: string, id: string): void {
    const panes = this.sessions.get(sessionId);
    panes?.delete(paneKey(pluginId, id));
    if (panes?.size === 0) this.sessions.delete(sessionId);
  }

  /** The plugin left the session: drops its tabs and returns them. */
  withdraw(sessionId: string, pluginId: string): ExtensionPaneEntry[] {
    const panes = this.sessions.get(sessionId);
    const removed: ExtensionPaneEntry[] = [];
    for (const [key, entry] of panes ?? []) {
      if (entry.pluginId !== pluginId) continue;
      panes?.delete(key);
      removed.push(entry);
    }
    if (panes?.size === 0) this.sessions.delete(sessionId);
    return removed;
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  list(sessionId: string): readonly ExtensionPaneEntry[] {
    return [...(this.sessions.get(sessionId)?.values() ?? [])];
  }
}

function paneKey(pluginId: string, id: string): string {
  return `${pluginId}\u0000${id}`;
}

export interface UiServiceDeps {
  readonly boundary: CallBoundary;
  readonly stream: ExtensionStreamSink;
  /** The session's open pane tabs, the snapshot every renderer stream starts with. */
  readonly panes: Pick<ExtensionPaneRoster, 'open' | 'close'>;
  /** `ctx.prompt.fill`, `suggest` and `read` ask the renderer: only its stores know the composer. */
  readonly query: Pick<ExtensionQueryService, 'ask'>;
  /** Records author-visible findings in the host ring `inspect` reads. */
  readonly diagnose: HostDiagnose;
  readonly nowMs?: () => number;
}

/** `ctx.ui` and `ctx.prompt`: validated on the main thread, delivered over the stream. */
export class ExtensionUiService {
  private readonly toastQuota: PerPluginRateLimiter;

  constructor(private readonly deps: UiServiceDeps) {
    this.toastQuota = new PerPluginRateLimiter(EXTENSION_QUOTAS.toast, deps.nowMs);
  }

  /** Over quota the toast is dropped; the call itself still succeeds. */
  async toast(callId: string, text: unknown, opts?: unknown): Promise<void> {
    await this.deps.boundary.run(
      { callId, domain: 'ui', method: 'toast' },
      async (invocation, detail) => {
        const { text: validatedText, tone } = validateToastInput(text, opts);
        const { pluginId, sessionId } = invocation.origin;
        const verdict = this.toastQuota.take(pluginId);
        if (verdict !== 'allowed') {
          detail.status = 'dropped';
          // The first drop of a run is diagnosed.
          if (verdict === 'dropped') return;
          this.deps.diagnose({
            code: 'toast.dropped',
            message: `more than ${EXTENSION_QUOTAS.toast} toasts a minute; dropping until the window rolls`,
            pluginId,
            sessionId,
          });
          return;
        }
        this.deps.stream.emit({
          type: 'ui.toast',
          sessionId,
          pluginId,
          text: validatedText,
          ...(tone ? { tone } : {}),
        });
      },
    );
  }

  /**
   * Shows or updates the plugin's pane tab in the invocation's session. Allowed from any
   * Invocation; repeats are not deduplicated here, the renderer treats a known id as an update.
   * The roster keeps the tab for the snapshot of renderers that subscribe later, without `focus`.
   */
  async open(callId: string, options: unknown): Promise<void> {
    await this.deps.boundary.run({ callId, domain: 'ui', method: 'open' }, async (invocation) => {
      const { id, title, focus } = validatePaneOpenOptions(options);
      const { pluginId, sessionId } = invocation.origin;
      const entry = { pluginId, id, title };
      if (!this.deps.panes.open(sessionId, entry)) {
        throw new ExtensionServiceError(
          'ARGUMENT_INVALID',
          `ui.open: ${MAX_PANES_PER_PLUGIN} panes of this plugin are already open in this conversation; close one with ctx.ui.close(id) first`,
        );
      }
      this.deps.stream.emit({
        type: 'ui.open',
        sessionId,
        ...entry,
        ...(focus === undefined ? {} : { focus }),
      });
    });
  }

  /** Removes the plugin's pane tab; the renderer does not report it back as `ui.close`. */
  async close(callId: string, id: unknown): Promise<void> {
    await this.deps.boundary.run({ callId, domain: 'ui', method: 'close' }, async (invocation) => {
      const paneId = validatePaneCloseId(id);
      const { pluginId, sessionId } = invocation.origin;
      this.deps.panes.close(sessionId, pluginId, paneId);
      this.deps.stream.emit({ type: 'ui.close', sessionId, pluginId, id: paneId });
    });
  }

  /**
   * Replaces or appends to the composer draft of the invocation's own session; never confirms or
   * submits. Any Invocation may ask, a drawing included; the renderer, which alone sees the draft
   * and open dialogs, decides whether the draft takes it, and the audit row keeps that verdict,
   * never the text.
   */
  async fill(callId: string, args: unknown): Promise<PromptFillResult> {
    return this.deps.boundary.run(
      { callId, domain: 'prompt', method: 'fill' },
      async (invocation, detail) => {
        const { text, mode } = validatePromptFillInput(args);
        const result = fillResult(
          await this.deps.query.ask({
            sessionId: invocation.origin.sessionId,
            op: 'composer.fill',
            composerFill: { text, mode },
            ...signalOf(invocation),
          }),
        );
        detail.reason = result.written ? 'written' : result.reason;
        if (!result.written) detail.status = 'dropped';
        return result;
      },
    );
  }

  /**
   * Offers text as the composer's suggestion. The renderer decides whether it took the slot; the
   * audit row keeps that verdict, never the text.
   */
  async suggest(callId: string, args: unknown): Promise<PromptSuggestResult> {
    return this.deps.boundary.run(
      { callId, domain: 'prompt', method: 'suggest' },
      async (invocation, detail) => {
        const text = validateSuggestionText(args);
        const result = suggestResult(
          await this.deps.query.ask({
            sessionId: invocation.origin.sessionId,
            op: 'composer.suggest',
            composerSuggest: { text },
            ...signalOf(invocation),
          }),
        );
        detail.reason = result.isShown ? 'shown' : result.reason;
        if (!result.isShown) detail.status = 'dropped';
        return result;
      },
    );
  }

  /** The composer draft of the invocation's own session; the audit row never keeps it. */
  async read(callId: string): Promise<{ readonly text: string }> {
    return this.deps.boundary.run(
      { callId, domain: 'prompt', method: 'read' },
      async (invocation) => {
        const answer = await this.deps.query.ask({
          sessionId: invocation.origin.sessionId,
          op: 'composer.read',
          ...signalOf(invocation),
        });
        if (answer.kind === 'composer.read') return { text: answer.draft };
        throw new ExtensionServiceError(
          'PROMPT_READ_UNAVAILABLE',
          'the composer did not answer in time',
        );
      },
    );
  }
}

function signalOf(invocation: ExtensionInvocation): { readonly signal?: AbortSignal } {
  return invocation.signal ? { signal: invocation.signal } : {};
}

/** A renderer that is not there, or cannot answer, is the same to the author: no composer. */
function fillResult(answer: ExtensionQueryAnswer): PromptFillResult {
  if (answer.kind !== 'composer.fill') return { written: false, reason: 'no-composer' };
  if (answer.written) return { written: true };
  return {
    written: false,
    reason: FILL_REFUSALS.has(answer.reason) ? (answer.reason as PromptFillReason) : 'no-composer',
  };
}

/** A renderer that is not there, or cannot answer, is the same to the author: no composer. */
function suggestResult(answer: ExtensionQueryAnswer): PromptSuggestResult {
  if (answer.kind !== 'composer.suggest') return { isShown: false, reason: 'no-composer' };
  if (answer.shown) return { isShown: true };
  return {
    isShown: false,
    reason: SUGGEST_REFUSALS.has(answer.reason)
      ? (answer.reason as PromptSuggestReason)
      : 'no-composer',
  };
}

import { jsonEqual } from '@mavis/shared/plugin-extension';
import type {
  BackdropSiteProps,
  BackdropThemePalette,
  ResolvedThemeMode,
} from '@mavis/shared/plugin-extension';

import type { ThemeBackdrop, ThemeSetColors } from '../sdk/theme-set.js';
import { planThemeSet } from '../sdk/theme-set.js';
import type { CallBoundary } from './call-boundary.js';

/**
 * The one theme a session has: a single overlay, the last `set` wins outright and `clear` removes
 * it. There is no stack and no restore of the plugin before.
 */
export interface SessionThemeRecord {
  /** `InvocationIdentity.pluginId` of the layer that set it: reclaim, inspect and audit use it. */
  readonly owner: string;
  readonly backdrop: ThemeBackdrop;
  /**
   * The derived 47 colors and 9 code roles per mode, not the anchors. Deriving here rather than at
   * every redraw keeps the renderer out of the host's color math and keeps a repaint free.
   */
  readonly colors?: ThemeSetColors;
  /** The light or dark the window wears; absent with no colors or both halves (`ThemeSetPlan`). */
  readonly scheme?: ResolvedThemeMode;
  /**
   * Bumped on every `set` that changes the record and on every `clear`; the site props carry it so
   * an evaluation is not reused. A `set` equal to the current record bumps nothing.
   */
  readonly revision: number;
}

export interface ThemeServiceDeps {
  readonly boundary: CallBoundary;
  /**
   * The session's theme changed: the renderer drops the evaluation of the `backdrop` and `theme`
   * instances and asks again. Nothing about the theme itself travels on the stream.
   */
  readonly invalidateTheme: (sessionId: string) => void;
  /**
   * The plugin set or cleared the session's theme. A first answer held for its `session.start`
   * need not wait for the rest of that hook.
   */
  readonly decided?: (sessionId: string, pluginId: string) => void;
  /** A palette that was corrected or filled from a default: `inspect` shows it to the author. */
  readonly diagnose?: (entry: {
    readonly code: string;
    readonly message: string;
    readonly sessionId?: string;
    readonly pluginId?: string;
  }) => void;
}

/**
 * `ctx.theme`: one record per session, replaced as a whole by each `set`. The record keeps the
 * pack derived from the author's anchors, so a repaint costs nothing and the renderer never runs
 * the host's color math.
 *
 * `clear` takes no identity check (any plugin of the session clears), while a record whose owner
 * is gone is reclaimed by the host: withdrawn, disabled and uninstalled all mean the same thing.
 */
export class ExtensionThemeService {
  private readonly records = new Map<string, SessionThemeRecord>();
  /** Last revision handed out per session; it keeps counting while no record exists. */
  private readonly revisions = new Map<string, number>();

  constructor(private readonly deps: ThemeServiceDeps) {}

  /** Replaces the session's record as a whole. */
  async set(callId: string, arg: unknown): Promise<void> {
    await this.deps.boundary.run(
      { callId, domain: 'ui', method: 'theme.set' },
      async (invocation) => {
        const { sessionId, pluginId } = invocation.origin;
        // Read before the record is touched: a refused palette leaves the session's theme as it
        // was, rather than dropping the user back to a wallpaper the author did not ask for.
        const plan = planThemeSet(arg);
        const colors = plan.colors;
        this.deps.decided?.(sessionId, pluginId);
        // The same theme again is a no-op: a layer that calls `set` from its own render would
        // otherwise bump the revision, invalidate the site and render itself again, forever.
        if (this.isCurrent(sessionId, pluginId, plan.backdrop, colors)) return;
        this.records.set(sessionId, {
          owner: pluginId,
          backdrop: plan.backdrop,
          ...(colors === undefined ? {} : { colors }),
          ...(plan.scheme === undefined ? {} : { scheme: plan.scheme }),
          revision: this.nextRevision(sessionId),
        });
        for (const line of colors?.diagnostics ?? []) {
          this.deps.diagnose?.({
            code: 'THEME_PALETTE_ADJUSTED',
            message: line,
            sessionId,
            pluginId,
          });
        }
        this.deps.invalidateTheme(sessionId);
      },
    );
  }

  /** Empties the session record; it does not check who is asking. */
  async clear(callId: string): Promise<void> {
    await this.deps.boundary.run(
      { callId, domain: 'ui', method: 'theme.clear' },
      async (invocation) => {
        const { sessionId, pluginId } = invocation.origin;
        this.deps.decided?.(sessionId, pluginId);
        this.clearRecord(sessionId);
      },
    );
  }

  /**
   * The plugin stopped being active in the session (withdrawn, disabled, uninstalled): its theme
   * goes with it and the user's wallpaper comes back. Another plugin's theme is untouched.
   */
  reclaim(sessionId: string, pluginId: string): void {
    if (this.records.get(sessionId)?.owner !== pluginId) return;
    this.clearRecord(sessionId);
  }

  deleteSession(sessionId: string): void {
    this.records.delete(sessionId);
    this.revisions.delete(sessionId);
  }

  /**
   * The last revision handed out in the session, `0` before any. It never goes back while the
   * session lives, not even on `clear`, so the `theme` instance answers with it as its `renderSeq`.
   */
  revision(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0;
  }

  /** The session's record, or `undefined` when no plugin theme is set. Read by the render path. */
  record(sessionId: string): SessionThemeRecord | undefined {
    return this.records.get(sessionId);
  }

  private isCurrent(
    sessionId: string,
    owner: string,
    backdrop: ThemeBackdrop,
    colors: ThemeSetColors | undefined,
  ): boolean {
    const current = this.records.get(sessionId);
    return (
      current !== undefined &&
      current.owner === owner &&
      jsonEqual(current.backdrop, backdrop) &&
      jsonEqual(current.colors, colors)
    );
  }

  private clearRecord(sessionId: string): void {
    // The revision moves even with no record, so a renderer holding the previous one asks again.
    this.nextRevision(sessionId);
    if (this.records.delete(sessionId)) this.deps.invalidateTheme(sessionId);
  }

  private nextRevision(sessionId: string): number {
    const revision = (this.revisions.get(sessionId) ?? 0) + 1;
    this.revisions.set(sessionId, revision);
    return revision;
  }
}

/**
 * The `backdrop` site's props for a session: what the runtime writes into every backdrop render
 * (`themedProps`) and returns as the `hostDefault` `coreProps`, and what every layer compares
 * `e.props` against. The renderer never sends it. No record means the user's wallpaper.
 */
export function backdropPropsOf(record: SessionThemeRecord | undefined): BackdropSiteProps {
  if (!record) return { plugin: '', scene: '', revision: 0 };
  return { plugin: record.owner, scene: record.backdrop.scene, revision: record.revision };
}

/**
 * The palette the session's plugin theme derived, both modes as a theme pack writes them. The host
 * answers it in the `coreProps` of the host-only `theme` instance, and the window feeds it to the
 * desktop palette resolver as the plugin layer; no backdrop layer sees it.
 */
export function backdropPaletteOf(
  record: SessionThemeRecord | undefined,
): BackdropThemePalette | undefined {
  if (!record?.colors) return undefined;
  return { light: record.colors.modes.light, dark: record.colors.modes.dark };
}

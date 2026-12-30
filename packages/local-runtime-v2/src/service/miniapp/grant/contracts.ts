import type { MiniAppPermissionId, MiniAppPermissionState } from '@mavis/shared/miniapp-surface';

export type MiniAppGrantChange =
  | {
      readonly kind: 'permission';
      readonly pluginId: string;
      readonly permission: MiniAppPermissionId;
      readonly resource?: string;
      /** What a call for this permission (and resource) meets from now on. */
      readonly state: MiniAppPermissionState;
    }
  /** This-run grants ended: of one Mini App (it stopped), or of all (the account changed). */
  | { readonly kind: 'reset'; readonly pluginId?: string };

/**
 * The user's grants as the Mini App gateways read them, by permission id (`connector:<provider>`,
 * `agent:run`, `session:read`, ...). Gateways judge at every admission, so a change applies to new
 * calls at once without restarting the process. The manifest still decides what a Mini App may ask
 * for at all; a grant never opens an undeclared permission.
 */
export interface MiniAppGrants {
  /** Synchronous and read-only. `resource` is a tool's runtime name under `tool:call`. */
  judge(
    pluginId: string,
    permission: MiniAppPermissionId,
    resource?: string,
  ): MiniAppPermissionState;
  subscribe(listener: (change: MiniAppGrantChange) => void): () => void;
  /** "Always allow" from the tool prompt, kept for this Mini App only. */
  allowTool(pluginId: string, toolName: string): void;
  /** The Mini App no longer has a running backend. */
  runEnded(pluginId: string): void;
}

export interface MiniAppGrantWaitContext {
  readonly pluginId: string;
  /** The generation the call belongs to; a page's `runId` on the page path. */
  readonly processGeneration: string;
  readonly origin: 'page' | 'process';
  readonly signal?: AbortSignal;
  /** Told when the call starts and stops waiting; every `true` is followed by one `false`. */
  readonly onWaiting?: (waiting: boolean) => void;
}

/**
 * Calls that need a permission the user has not chosen yet wait here while someone can be asked:
 * a page call always (its page is open), a backend call while its Mini App has an open page.
 * Waiting has no time limit; it ends when an awaited permission changes, or with `unavailable`
 * when the last open page goes, the generation ends, the account changes or the caller aborts.
 * A permission with at least one waiting call is *requested*: the Host asks the user for it.
 * A call refused without waiting leaves nothing behind.
 */
export interface MiniAppGrantWaits {
  /** `changed`: judge again. `unavailable`: nobody can be asked, or the wait ended. */
  wait(
    context: MiniAppGrantWaitContext,
    permissions: readonly MiniAppPermissionId[],
  ): Promise<'changed' | 'unavailable'>;
  /** Runs `attempt`; while it fails with pending grants the user can still give, waits and runs it again. */
  run<T>(context: MiniAppGrantWaitContext, attempt: () => Promise<T>): Promise<T>;
  endGeneration(pluginId: string, processGeneration: string): void;
  /** The permissions of this Mini App that at least one waiting call is waiting on, right now. */
  requested(pluginId: string): ReadonlySet<MiniAppPermissionId>;
  /**
   * Told the Mini App id whenever its requested set changes: a permission gains its first
   * waiting call or loses its last. Once per change, not per call; `close()` tells nobody.
   * Returns the unsubscribe.
   */
  subscribeRequested(listener: (pluginId: string) => void): () => void;
  reportPages(snapshot: {
    readonly tabs: readonly {
      readonly pluginId: string;
      readonly state: 'visible' | 'hidden' | 'sleeping';
    }[];
    readonly opening?: readonly string[];
  }): void;
  close(): void;
}

export interface MiniAppGrantRecords {
  /** The stored decision for the Mini App the Host serves under this id. */
  read(
    pluginId: string,
    permission: MiniAppPermissionId,
    resource?: string,
  ): 'allow' | 'deny' | undefined;
}

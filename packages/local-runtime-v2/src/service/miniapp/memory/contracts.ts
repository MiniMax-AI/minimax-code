import type {
  MiniAppCapacity,
  MiniAppMemoryProtection,
  MiniAppSleepReason,
} from '@mavis/shared/miniapp-surface';

import type { MiniAppHostRequestActivityTracker } from './activity.js';

export type { MiniAppMemoryProtection, MiniAppSleepReason };

/** Per-plugin memory events the coordinator appends to the Supervisor's run diagnostics. */
export type MiniAppMemoryHostEventCode =
  | 'memory.page_slept'
  | 'memory.app_slept'
  | 'memory.sleep_skipped'
  | 'memory.restored'
  | 'memory.admission_denied';

/** Who asked for a new Mini App backend. Only `user` may put another Mini App to sleep. */
export type MiniAppStartInitiator = 'user' | 'agent';

export type MiniAppMemoryPressure = 'normal' | 'moderate' | 'critical';

/**
 * One Mini App tab as Electron main last saw it. `visible`: the tab the File Panel shows (including
 * one parked offscreen by a blocking native overlay), or one in a pop-out window that is shown and
 * not minimized. A minimized or hidden pop-out is `hidden` from that moment; minimizing the main
 * window hides nothing. `sleeping`: the page was destroyed to free memory, whether or not its
 * pop-out window is kept. `hiddenAtMs`: when it stopped being visible (creation time for a tab that
 * was never shown); present unless `visible`.
 */
export interface MiniAppAttentionTab {
  readonly sessionId: string;
  readonly pluginId: string;
  readonly tabId: number;
  readonly state: 'visible' | 'hidden' | 'sleeping';
  readonly hiddenAtMs?: number;
}

/**
 * Full replacement of every Mini App tab Main holds; sent on change and on each Utility ready.
 * Capped at 256 tabs, live (not sleeping) tabs first.
 */
export interface MiniAppAttentionSnapshot {
  readonly tabs: readonly MiniAppAttentionTab[];
  /** Mini Apps whose page is opening: the tab is not committed yet, so it is not in `tabs`. */
  readonly opening?: readonly string[];
  readonly atMs: number;
}

/** Main's answer to a sleep request. A refusal changes nothing; the caller picks another unit. */
type MiniAppSurfaceSleepResult =
  | { readonly slept: true }
  | { readonly slept: false; readonly refusal: 'visible' | 'loading' | 'busy' | 'not_found' };

/** Host presenter port the coordinator uses; absent outside the desktop Host. */
export interface MiniAppSurfaceSleeper {
  /**
   * `sessionId` present: sleep that one hidden page (backend keeps running). Absent: sleep every
   * page of the plugin, refusing when any is visible.
   */
  sleep(input: {
    readonly pluginId: string;
    readonly sessionId?: string;
    readonly reason: MiniAppSleepReason;
    readonly notify: boolean;
  }): Promise<MiniAppSurfaceSleepResult>;
}

/** Held capacity slot from `admit` until the start settles; release is idempotent. */
export interface MiniAppAdmission {
  release(): void;
}

/** Per-plugin view projected into the renderer-safe summary and `inspect`. */
export interface MiniAppMemoryEntry {
  readonly pluginId: string;
  readonly lastAttendedAtMs?: number;
  readonly protection?: MiniAppMemoryProtection;
  readonly lastSleep?: {
    readonly atMs: number;
    readonly reason: MiniAppSleepReason;
    readonly unit: 'page' | 'app';
  };
}

export interface MiniAppMemoryView {
  readonly capacity: MiniAppCapacity;
  readonly pressure: MiniAppMemoryPressure;
  readonly entries: readonly MiniAppMemoryEntry[];
}

/**
 * Single decision-maker for Mini App backends and pages (design: 分档 LRU 与系统内存压力).
 * Electron main only reports tab state and executes sleeps.
 */
export interface MiniAppMemoryCoordinator {
  /**
   * Called before a backend that is not already running starts. Serialized. When the device limit
   * is reached and `initiator` is `user`, puts the least recently attended `normal`-tier Mini App
   * to sleep (pages, then backend) and waits for its root to exit. When no slot can be made (an
   * Agent start, or no `normal` candidate left) it rejects with `BUSY` / `capacity_busy`. A closed
   * coordinator admits without reserving anything.
   */
  admit(input: {
    readonly pluginId: string;
    readonly initiator: MiniAppStartInitiator;
    readonly signal?: AbortSignal;
  }): Promise<MiniAppAdmission>;
  /** User attention that Main cannot see: open, @ mention in a user message, main-Agent MCP call. */
  recordAttention(pluginId: string): void;
  /**
   * Keeps the turn's @ dependencies `pluginIds` in the foreground tier until `releaseTurn`. Adds
   * to what the turn already holds; ignored once the turn was released.
   */
  holdForTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly pluginIds: readonly string[];
  }): void;
  /** A main-Agent managed MCP call holds `pluginId` like an @ dependency until `releaseTurn`. */
  holdForToolCall(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly pluginId: string;
  }): void;
  /**
   * Drops only the tool-call hold of `pluginId` (the caller turned out to be a Mini App's own
   * session tree); an @ hold on the same plugin stays.
   */
  releaseToolCallHold(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly pluginId: string;
  }): void;
  /** Drops every hold of the turn; later holds for the same turn are ignored. */
  releaseTurn(input: { readonly sessionId: string; readonly turnId: string }): void;
  reportSurfaces(snapshot: MiniAppAttentionSnapshot): void;
  view(): MiniAppMemoryView;
  /** Stops the pressure loop; pending admissions resolve without sleeping anything. */
  close(): void;
}

/**
 * Physical occupancy read from the Node runtime direct-root seam (the only authoritative count),
 * forwarded by the Supervisor as `capacity()`.
 */
export interface MiniAppRuntimeCapacity {
  readonly limit: number;
  /** Distinct pluginIds whose direct root (or spawn reservation) still holds a slot. */
  readonly occupiedPluginIds: readonly string[];
}

/** One raw reading; the coordinator's classifier turns it into a debounced level. */
export type MiniAppMemoryPressureSample =
  | { readonly source: 'sysctl'; readonly level: 1 | 2 | 4 }
  | { readonly source: 'available-bytes'; readonly availableBytes: number }
  | { readonly source: 'unavailable' };

export interface MiniAppMemoryCoordinatorOptions {
  readonly supervisor: {
    inspect(): readonly {
      readonly pluginId: string;
      readonly phase: string;
      /** The live root's process generation; a replacement (publish, restart, update) changes it. */
      readonly active?: { readonly processGeneration?: string };
    }[];
    capacity(): MiniAppRuntimeCapacity;
    /** Appends a fixed-message memory event to the plugin's latest run diagnostics. */
    recordMemoryEvent?(pluginId: string, code: MiniAppMemoryHostEventCode): void;
  };
  /**
   * The controller's stop (persists the explicit-start fence, drops managed MCP tools). With
   * `expectedProcessGeneration`, a root replaced while the stop queued is kept and the stop
   * rejects with `MINIAPP_STOP_TARGET_REPLACED`.
   */
  readonly stopMiniApp: (input: {
    readonly pluginId: string;
    readonly signal?: AbortSignal;
    readonly expectedProcessGeneration?: string;
  }) => Promise<void>;
  readonly surface?: MiniAppSurfaceSleeper;
  /** Requests the plugin-process IPC session is serving; decides the `active` tier. */
  readonly activity: Pick<MiniAppHostRequestActivityTracker, 'read'>;
  /** Default: the platform sampler (sysctl on darwin, free bytes on win32, unavailable else). */
  readonly samplePressure?: () => Promise<MiniAppMemoryPressureSample>;
  readonly nowMs?: () => number;
  /** Default 5 s. */
  readonly sampleIntervalMs?: number;
  /** Default setInterval/clearInterval; tests inject a manual scheduler. */
  readonly scheduleInterval?: (callback: () => void, intervalMs: number) => { cancel(): void };
  readonly logger?: {
    info?(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
    error(fields: Record<string, unknown>, message: string): void;
  };
}

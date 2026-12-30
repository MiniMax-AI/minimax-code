export interface ComputerUseSelectionScope {
  readonly principalId: string;
  readonly deployment: string;
}

export interface ComputerUseRequest {
  readonly kind:
    | 'app_list'
    | 'window_list'
    | 'display_list'
    | 'window_set_frame'
    | 'desktop_state'
    | 'app_launch'
    | 'app_activate'
    | 'app_state'
    | 'click'
    | 'drag'
    | 'type'
    | 'set_value'
    | 'select_text'
    | 'key'
    | 'scroll'
    | 'secondary_action'
    | 'verify_state';
  readonly sessionId: string;
  /** Trusted display metadata; never used for ownership or cleanup. */
  readonly sessionTitle?: string;
  readonly turnId?: string;
  /** The user watches this Turn and can answer the background desktop setup card. */
  readonly interactive?: boolean;
  readonly leaseId?: string;
  readonly generation: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Read-only host permission projection. Structurally a subset of the
 * Computer Use SDK status; Runtime never requests OS permissions itself.
 */
interface ComputerUseHostStatus {
  readonly supported: boolean;
  readonly ready: boolean;
  readonly granted: boolean;
  readonly accessibility: boolean;
  readonly screenRecording: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface ComputerUseClient {
  /** CLI clients require explicit selection and local foreground Turn provenance. */
  readonly selectionPolicy?: 'explicit-interactive';
  /** Ensures the isolated driver channel is attached before a CU Turn is admitted. */
  ensureReady?(): Promise<void>;
  /** Reads host permissions without prompting; absent on hosts that own setup elsewhere. */
  getStatus?(): Promise<ComputerUseHostStatus>;
  call(request: ComputerUseRequest, signal?: AbortSignal): Promise<unknown>;
  /** Releases the physical-control lease after abort, disable, or Session switch. */
  release?(sessionId?: string, turnId?: string): void;
}

export interface ComputerUseMessagePort {
  start?(): void;
  close?(): void;
  postMessage(message: unknown): void;
  on(event: 'message' | 'close', listener: (event: { data?: unknown }) => void): unknown;
}

export interface ComputerUseCatalogLogger {
  info(fields: Record<string, unknown>, message: string): void;
}

const RUNTIME_FEATURE_ASSIGNMENT_EXECUTOR = 'assignment-executor' as const;
type RuntimeTransportLink = any;
type DesktopServiceClient = any;

export const ASSIGNMENT_EXECUTOR_FEATURE = RUNTIME_FEATURE_ASSIGNMENT_EXECUTOR;

export interface PeerRuntimeInfo {
  readonly runtimeId: string;
  readonly name: string;
  readonly host: string;
  readonly hostDisplayName?: string;
  readonly workspaceDir: string;
  readonly connected: boolean;
  readonly state?: string;
  readonly remoteVersion?: string;
  readonly features: readonly string[];
}

export interface PeerPortLease {
  readonly connectionId: string;
  readonly link: RuntimeTransportLink;
  close(): void;
}

export interface PeerRuntimeUploadResult {
  readonly remotePath: string;
  readonly sha256: string;
}

export interface PeerOpenOptions {
  readonly connectIfEnabled?: boolean;
}

export interface PeerRuntimeHost {
  list(signal?: AbortSignal): Promise<PeerRuntimeInfo[]>;
  open(runtimeId: string, signal?: AbortSignal, options?: PeerOpenOptions): Promise<PeerPortLease>;
  upload(
    runtimeId: string,
    localPath: string,
    signal?: AbortSignal,
    connectionId?: string,
  ): Promise<PeerRuntimeUploadResult>;
  onChanged(listener: (runtimeIds: readonly string[]) => void): () => void;
}

export interface PeerRuntimeRegistry {
  list(): Promise<PeerRuntimeInfo[]>;
  /**
   * Lazily opens a MessagePort lease per runtimeId and caches the generated DesktopService client.
   * Concurrent opens for the same runtimeId coalesce to a single open call. On port loss, cache
   * is cleared and subsequent reopens back off exponentially (1 s -> 30 s max).
   */
  client(runtimeId: string, options?: PeerOpenOptions): Promise<DesktopServiceClient>;
  /**
   * Reads a fresh runtime list snapshot (connecting first if connectIfEnabled is requested and the
   * SSH host is enabled): throws PEER_RUNTIME_UNAVAILABLE when disconnected or missing, and
   * PEER_RUNTIME_OUTDATED when the required feature is not declared.
   */
  require(
    runtimeId: string,
    feature: typeof ASSIGNMENT_EXECUTOR_FEATURE,
    options?: PeerOpenOptions,
  ): Promise<PeerRuntimeInfo>;
  upload(
    runtimeId: string,
    localPath: string,
    signal?: AbortSignal,
    expectedClient?: DesktopServiceClient,
  ): Promise<PeerRuntimeUploadResult>;
  onChanged(listener: (runtimeIds: readonly string[]) => void): () => void;
  close(): void;
}

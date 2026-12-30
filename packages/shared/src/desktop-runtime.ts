/** Stable identity for the process-owned local Desktop Runtime. */
export const LOCAL_DESKTOP_RUNTIME_ID = 'local';

/** Namespace for runtimes owned by persisted SSH projects. */
export const SSH_PROJECT_RUNTIME_ID_PREFIX = 'ssh-project:';

const SESSION_WINDOW_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;

/**
 * Session id an independent Desktop Session window may be opened for. Main
 * validates the IPC request and the window's renderer re-reads it from its URL
 * with this same check, so both sides always agree on which ids are valid.
 */
export function isSessionWindowSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_WINDOW_SESSION_ID_PATTERN.test(value);
}

const PROJECT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type DesktopRuntimeId = typeof LOCAL_DESKTOP_RUNTIME_ID | `ssh-project:${string}`;

/**
 * Remote Runtime business feature declared in the SSH app-server initialize
 * result. A transport handshake alone never implies this feature.
 */
export const RUNTIME_FEATURE_PROJECT_ICON_UPDATE = 'project.icon.update' as const;

/**
 * Remote Runtime serves the per-Session advisor selection (DesktopService
 * `SelectAdvisorModel`, `ListModelsResp.advisor`, `SessionInfoView.advisor`).
 * Runtimes without it hide the advisor entry.
 */
export const RUNTIME_FEATURE_SESSION_ADVISOR = 'session.advisor' as const;

/**
 * Remote Computer Use on the SSH host. Declared only when the remote app-server
 * owns a Computer Use client; permissions are granted on that host only.
 */
export const RUNTIME_FEATURE_COMPUTER_USE = 'computer.use' as const;

/**
 * Chunked workspace file saves (DesktopService `BeginWorkspaceFileUpload` and friends). Without
 * it an SSH Runtime only accepts whole-file `SaveWorkspaceFile`, bounded by one request.
 */
export const RUNTIME_FEATURE_WORKSPACE_FILE_CHUNKED_UPLOAD =
  'workspace.file.chunked-upload' as const;

/**
 * AskUser v2 sync/async questionnaires on the SSH host. Older hosts end the Turn on `ask_user`;
 * Desktop renders whichever protocol the request carries.
 */
export const RUNTIME_FEATURE_QUESTIONNAIRE_RESPONSE_MODE = 'questionnaire.response-mode' as const;

/** LLM Context Inspector served by the SSH host; captured context stays there. */
export const RUNTIME_FEATURE_LLM_CONTEXT_INSPECTOR = 'llm-context.inspector' as const;

/** In-conversation plugin recommendation cards whose actions run on the SSH host. */
export const RUNTIME_FEATURE_PLUGIN_RECOMMENDATION = 'plugin.recommendation' as const;

/** Agent-written model access extensions and their consent cards on the SSH host. */
export const RUNTIME_FEATURE_MODEL_ACCESS_AUTHORING = 'model-access.authoring' as const;

/**
 * Memory V2 served by the SSH host (store under its dataDir, recall, capture, memory tools); the
 * per-Session `/memory` policy controls it. Older hosts do not assemble Memory V2.
 */
export const RUNTIME_FEATURE_MEMORY_V2 = 'memory.v2' as const;

/**
 * Sub-Agent Follow model tier (`agent.md` `modelMode: follow`) on the SSH host. An older host
 * stores the tier nowhere: the save succeeds and the Agent still runs Auto. Desktop reads the
 * same value as `APP_SERVER_FEATURE_AGENT_MODEL_FOLLOW` and does not offer Follow without it.
 */
export const RUNTIME_FEATURE_AGENT_MODEL_FOLLOW = 'agent.model.follow' as const;

/** Lists live heads and checks out remote refs as local tracking branches. */
export const RUNTIME_FEATURE_GIT_REMOTE_BRANCHES = 'workspace.git.remote-branches' as const;

/**
 * Remote Bunny assignment executor served by the SSH host (external tasks + outbox).
 * Desktop checks this feature before dispatching Bunny assignments over the peer channel.
 */
export const RUNTIME_FEATURE_ASSIGNMENT_EXECUTOR = 'assignment.executor.v1' as const;

/** Earlier executors count only the task session, even though their events include child asks. */
export const RUNTIME_FEATURE_ASSIGNMENT_TASK_QUESTIONS =
  'assignment.executor.task-questions' as const;

/** This executor understands a Bunny mode resolved on the dispatching Desktop. */
export const RUNTIME_FEATURE_ASSIGNMENT_PERMISSION_SNAPSHOT =
  'assignment.executor.permission-snapshot' as const;

/** Public remote account projection. OAuth credentials remain on the SSH host. */
export interface DesktopSshAccount {
  state:
    | 'login_required'
    | 'authorizing'
    | 'authenticated'
    | 'reauthentication_required'
    | 'temporarily_unavailable';
  generation: number;
  pendingLogin?: {
    loginId: string;
    verificationUri: string;
    verificationUriComplete?: string;
    userCode: string;
    expiresAtMs: number;
  };
  failure?: { code: string; message: string; retryable: boolean };
}

export type DesktopSshAccountAction =
  | { action: 'read' | 'login' | 'logout' }
  | { action: 'cancel'; loginId: string };

export type DesktopSshAccountResult =
  | { success: true; account: DesktopSshAccount }
  | { success: false; error: { code: string; message: string } };

export type DesktopSshConnectionEndpoint =
  | {
      kind: 'ssh_config';
      /** Concrete Host entry from the user's OpenSSH config. */
      hostAlias: string;
      /** Product-local overrides; other OpenSSH Host options remain in effect. */
      hostname?: string;
      port?: number;
      identityFile?: string;
    }
  | {
      kind: 'manual';
      hostname: string;
      user?: string;
      port?: number;
      /** Local private-key path. Key contents never leave Electron Main/OpenSSH. */
      identityFile?: string;
      /** Main-generated reference to a password held by the profile credential store. */
      credentialId?: string;
    };

/** User-approved SSH endpoint persisted and resolved by Electron Main. */
export interface DesktopSshConnection {
  /** Stable product identifier. SSH-config connections use their Host alias. */
  alias: string;
  displayName: string;
  endpoint: DesktopSshConnectionEndpoint;
  enabled: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  /** Verified remote launcher; retained across Desktop restarts, cleared on endpoint edits. */
  mcodePath?: string;
}

export type CreateDesktopSshConnectionInput =
  | {
      kind: 'ssh_config';
      alias: string;
      displayName?: string;
    }
  | {
      kind: 'manual';
      displayName: string;
      /** Accepts hostname or user@hostname, matching the Desktop form. */
      hostname: string;
      port?: number;
      identityFile?: string;
      /** Write-only input; never returned in connection metadata or saved as plaintext. */
      password?: string;
      rememberPassword?: boolean;
    };

export interface UpdateDesktopSshConnectionInput {
  alias: string;
  displayName: string;
  /** Omitted values keep the current setting; null removes an optional override. */
  hostname?: string | null;
  port?: number | null;
  identityFile?: string | null;
}

export type SshHostProbeStatus =
  | 'credential_unavailable'
  | 'credential_storage_unavailable'
  | 'ready'
  | 'cli_missing'
  | 'cli_incompatible'
  | 'ssh_not_found'
  | 'auth_failed'
  | 'host_key_untrusted'
  | 'unreachable'
  | 'probe_failed'
  | 'command_timeout'
  | 'channel_invalid'
  | 'cancelled';

export interface SshHostProbeResult {
  alias: string;
  status: SshHostProbeStatus;
  hostname?: string;
  remoteUser?: string;
  homeDir?: string;
  mcodePath?: string;
  mcodeVersion?: string;
  /** Release channel recorded by the dedicated app-server package install.json, if present. */
  remoteInstallChannel?: 'official' | 'preview' | 'test';
  cliFailureReason?: 'cli_start_failed';
  failureDetails?: DesktopSshFailureDetails;
}

/** Main/profile-owned transient state; revisions order snapshots and notifications. */
export interface DesktopSshOperationState {
  alias: string;
  revision: number;
  /** Transport facts are independent of an installation or verification in progress. */
  hostConnection?: DesktopSshHostSnapshot;
  phase: 'idle' | 'probing' | 'installing' | 'verifying' | 'disabled';
  /** Setup progress when Main can quantify the active operation. */
  progressPercent?: number;
  probe?: SshHostProbeResult;
  setupResult?: DesktopSshCliSetupResult;
}

export type DesktopSshConnectionChange = {
  kind: 'added' | 'updated' | 'enabled' | 'auth' | 'removed' | 'installed';
  alias: string;
  connection?: DesktopSshConnection;
  probe?: SshHostProbeResult;
};

export type DesktopSshConnectionErrorCode =
  | 'credential_unavailable'
  | 'credential_storage_unavailable'
  | 'invalid_input'
  | 'host_not_configured'
  | 'connection_exists'
  | 'connection_not_found'
  | 'ssh_not_found'
  | 'auth_failed'
  | 'host_key_untrusted'
  | 'host_unreachable'
  | 'operation_in_progress'
  | 'identity_file_not_found'
  | 'probe_failed'
  | 'command_timeout'
  | 'channel_invalid'
  | 'cancelled';

export type DesktopSshConnectionResult =
  | { success: true; connection: DesktopSshConnection; probe?: SshHostProbeResult }
  | { success: false; error: DesktopSshConnectionErrorCode };

export type RemoveDesktopSshConnectionResult =
  | { success: true; removedProjectIds?: string[] }
  | {
      success: false;
      error:
        | 'invalid_input'
        | 'connection_not_found'
        | 'connection_in_use'
        | 'operation_in_progress'
        | 'credential_storage_unavailable'
        | 'remove_failed';
    };

export type DesktopSshCliSetupStage = 'configuration' | 'install' | 'verify';

export type DesktopSshCliSetupErrorCode =
  | 'existing_install_unsupported'
  | 'credential_unavailable'
  | 'credential_storage_unavailable'
  | 'installer_unavailable'
  | 'cli_version_mismatch'
  | 'cli_start_failed'
  | 'profile_mismatch'
  | 'protocol_mismatch'
  | 'remote_protocol_newer'
  | 'service_version_pending'
  | 'invalid_input'
  | 'connection_not_found'
  | 'connection_disabled'
  | 'ssh_not_found'
  | 'auth_failed'
  | 'host_key_untrusted'
  | 'host_unreachable'
  | 'cli_missing'
  | 'cli_incompatible'
  | 'install_failed'
  | 'command_timeout'
  | 'channel_invalid'
  | 'cancelled';

export type DesktopSshCliSetupResult =
  | { success: true; probe?: SshHostProbeResult }
  | {
      success: false;
      error: DesktopSshCliSetupErrorCode;
      stage?: DesktopSshCliSetupStage;
      probe?: SshHostProbeResult;
      details?: DesktopSshFailureDetails;
    };

/**
 * Main-owned SSH project descriptor exposed to the renderer.
 *
 * Credentials and OpenSSH options are deliberately absent. `host` is an alias
 * from the user's OpenSSH config and Electron Main remains the only owner that
 * resolves it into a process invocation.
 */
export interface DesktopSshProject {
  id: string;
  runtimeId: DesktopRuntimeId;
  name: string;
  /** User-facing connection name resolved by Main; falls back to `host`. */
  hostDisplayName?: string;
  host: string;
  workspaceDir: string;
  /**
   * The physical path of `workspaceDir` on the host (`pwd -P`), present only when it differs (the
   * folder is reached through a symbolic link) and no other project on this host is registered at
   * that path. A session the host files under the physical path — a fork worktree, for example —
   * then still belongs to this project. Main resolves it once the host is connected.
   */
  canonicalWorkspaceDir?: string;
  createdAtMs: number;
  updatedAtMs: number;
  /**
   * When the user pinned this project in the sidebar (Unix ms). Absent when it is not pinned, and
   * from Main processes that predate SSH project pins.
   */
  pinnedAtMs?: number;
}

/**
 * Stop the remote app-server of this Desktop profile, then reconnect. Needs only SSH, so it is
 * the way out when the running service is stuck, mismatched or fails its handshake.
 *
 * A service that answers drains first and refuses while tasks run (`tasks_running`). One that
 * cannot answer returns `force_required`: only the user can accept stopping it blind.
 */
export type DesktopSshServiceRestartResult =
  | {
      success: true;
      /** False when no service was running; the reconnect still started a fresh one. */
      stopped: boolean;
      probe?: SshHostProbeResult;
    }
  | {
      success: false;
      error: 'tasks_running';
      activeTurnCount: number;
      activeBackgroundTaskCount?: number;
    }
  | {
      success: false;
      error:
        | 'force_required'
        | 'invalid_input'
        | 'connection_not_found'
        | 'connection_disabled'
        | 'cli_missing'
        | 'stop_failed'
        | 'auth_failed'
        | 'host_unreachable'
        | 'command_timeout'
        | 'channel_invalid'
        | 'cancelled'
        | 'credential_unavailable'
        | 'credential_storage_unavailable';
    };

/**
 * Read the rest of a workspace file over the SSH data channel, after the Runtime has already
 * authorized the path and returned its size, type and revision with the first range.
 * Bytes arrive in order through the chunk callback; the Runtime stays the source of truth for
 * revisions, so callers verify the assembled bytes against it.
 */
export interface DesktopSshDataReadInput {
  projectId: string;
  /** Absolute remote workspace; must be the project's workspace or inside it. */
  workspace: string;
  /** Absolute remote path; the host confines it to `workspace` by real path. */
  path: string;
  offset: number;
  /**
   * Size the Runtime reported; any other size on the host is a change. With `allowAppend` it is
   * the fixed end offset of the read instead, and only a shorter file is a change.
   */
  expectedSize: number;
  /** Optional: read a snapshot of a file that may grow (logs). Older Main ignores it. */
  allowAppend?: boolean;
  /**
   * Optional: transfer nothing and report the host's SHA-256 of the file's first `expectedSize`
   * bytes (`prefixSha256`), which tells an append from a rewrite. Costs a read of that prefix on
   * the host, so it is only for a file whose revision changed. Older Main ignores it.
   */
  digestPrefix?: boolean;
  priority?: 'foreground' | 'edit' | 'background';
  /**
   * Revision the Runtime reported for the first range. A `sha256:` revision names the content,
   * so Main may serve an identical earlier read from memory instead of the host.
   */
  revision?: string;
}

export type DesktopSshDataReadErrorCode =
  | 'invalid_input'
  | 'project_not_found'
  | 'connection_disabled'
  | 'outside_workspace'
  | 'not_found'
  | 'denied'
  | 'changed'
  | 'cancelled'
  | 'unavailable';

export type DesktopSshDataReadResult =
  | {
      success: true;
      bytesRead: number;
      chunks: number;
      elapsedMs: number;
      /** Served from Main's memory cache; nothing crossed the SSH link. */
      cached?: true;
      /** Hex digest answering `digestPrefix`. */
      prefixSha256?: string;
    }
  | { success: false; error: DesktopSshDataReadErrorCode };

/** Developer Tools self-test of one SSH project's data channel (Main measures; Renderer shows). */
export type DesktopSshDataChannelSelfTestResult =
  | {
      success: true;
      host: string;
      /** Time until the resident channel printed its ready marker; null when it was already open. */
      channelStartMs: number | null;
      os: string;
      arch: string;
      /** Implementation chosen per operation, e.g. { stat: 'gnu', resolve: 'realpath' }. */
      tiers: Record<string, string>;
      tools: string[];
      rttMs: number;
      bandwidthBytesPerSecond: number;
      chunkBytes: number;
      /** One batched stat of 50 paths inside the workspace. */
      statBatchMs: number;
      lanes: 'single' | 'interactive+bulk';
      bulkPacing: number | null;
      /** ssh compression on the bulk lane; null when no bulk lane was opened. */
      bulkCompression?: boolean | null;
    }
  | {
      success: false;
      error: 'project_not_found' | 'connection_disabled' | 'failed';
      message?: string;
    };

export interface CreateDesktopSshProjectInput {
  name?: string;
  host: string;
  workspaceDir: string;
}

export interface UpdateDesktopSshProjectInput {
  id: string;
  /** New display name; omitted keeps the current one. At least one change is required. */
  name?: string;
  /** Pin (true) or unpin (false) the project in the sidebar; omitted keeps the current state. */
  pinned?: boolean;
}

export type DesktopSshProjectErrorCode =
  | 'credential_unavailable'
  | 'credential_storage_unavailable'
  | 'account_login_required'
  | 'account_unavailable'
  | 'invalid_input'
  | 'host_not_configured'
  | 'ssh_not_found'
  | 'auth_failed'
  | 'host_key_untrusted'
  | 'host_unreachable'
  | 'cli_missing'
  | 'cli_incompatible'
  | 'workspace_not_found'
  | 'probe_failed'
  | 'command_timeout'
  | 'channel_invalid'
  | 'cancelled'
  | 'duplicate_project'
  | 'project_not_found';

export type DesktopSshProjectResult =
  | { success: true; project: DesktopSshProject }
  | { success: false; error: DesktopSshProjectErrorCode };

export type RemoveDesktopSshProjectResult =
  | { success: true }
  | { success: false; error: 'invalid_input' | 'project_not_found' };

export type DesktopSshAttachmentSource =
  | { kind: 'local_path'; path: string }
  | { kind: 'data_url'; dataUrl: string }
  /**
   * A folder on this Desktop, copied with its levels, empty folders and hidden entries. Links
   * are not followed: one into the folder stays a link, one out of it is left out.
   */
  | { kind: 'local_directory'; path: string };

export interface UploadDesktopSshAttachmentInput {
  runtimeId: DesktopRuntimeId;
  fileName: string;
  mimeType?: string;
  declaredSizeBytes?: number;
  source: DesktopSshAttachmentSource;
  /** Renderer-chosen id used to report progress for, and cancel, this transfer. */
  transferId?: string;
}

export type UploadDesktopSshAttachmentErrorCode =
  | 'invalid_input'
  | 'project_not_found'
  | 'file_not_found'
  | 'file_too_large'
  | 'unsupported_source'
  | 'ssh_not_found'
  | 'auth_failed'
  | 'host_key_untrusted'
  | 'host_unreachable'
  | 'upload_failed'
  /** The local file changed size while it was being sent. */
  | 'file_changed'
  /** A file or folder in the selected folder cannot be read on this Desktop. */
  | 'permission_denied'
  /** The destination of a folder already exists on the host; nothing was replaced. */
  | 'target_exists'
  | 'cancelled';

export type UploadDesktopSshAttachmentResult =
  | {
      success: true;
      remotePath: string;
      /** File bytes; for a folder, the sum of its files. */
      sizeBytes: number;
      /** For a folder: the digest of the archive that was sent. */
      sha256: string;
      /** Folder only: links that lead out of the folder (or nowhere), not copied. */
      skippedLinks?: number;
    }
  | { success: false; error: UploadDesktopSshAttachmentErrorCode };

export interface DownloadDesktopSshFileInput {
  runtimeId: DesktopRuntimeId;
  /** Workspace root of an SSH project on the same host: the project this request belongs to. */
  workspaceDir: string;
  /** File path relative to `workspaceDir`, or an absolute path on the same host. */
  path: string;
  /** Renderer-chosen id used to report progress for, and cancel, this transfer. */
  transferId?: string;
}

export type DownloadDesktopSshFileErrorCode =
  | 'invalid_input'
  | 'project_not_found'
  | 'file_not_found'
  | 'permission_denied'
  | 'ssh_not_found'
  | 'auth_failed'
  | 'host_key_untrusted'
  | 'host_unreachable'
  | 'download_failed'
  /** The remote file changed while it was being sent. */
  | 'file_changed'
  /** The chosen location on this Desktop could not be written. */
  | 'write_failed'
  /** The user closed the save dialog or cancelled the transfer. */
  | 'cancelled';

export type DownloadDesktopSshFileResult =
  | { success: true; localPath: string; sizeBytes: number; sha256: string }
  | { success: false; error: DownloadDesktopSshFileErrorCode };

/** Open an SSH workspace file in an app on this Desktop, through a read-only local copy. */
export type OpenDesktopSshFileInput = DownloadDesktopSshFileInput;

export type OpenDesktopSshFileErrorCode =
  | 'invalid_input'
  | 'project_not_found'
  /** Scripts, app bundles, installers and shortcuts are never handed to a local app. */
  | 'blocked_type'
  /** Keys and credentials are never written to this Desktop's disk. */
  | 'sensitive'
  /** Larger than the local copy budget; download the file instead. */
  | 'too_large'
  /** A link whose real target is outside the workspace; retrying cannot help. */
  | 'outside_workspace'
  /** A link that leads nowhere (a loop or a missing target); retrying cannot help. */
  | 'invalid_path'
  | 'unavailable'
  | 'cancelled'
  /** The copy is ready but the system has no app for it, or refused to open it. */
  | 'open_failed';

/** Forward a port that a dev server on the SSH host listens on, for this machine's browsers. */
export interface DesktopSshPortForwardInput {
  runtimeId: DesktopRuntimeId;
  /** Port on the host's own loopback interface. */
  remotePort: number;
  /**
   * Listen on exactly this port of this machine's loopback instead of any free one. An OAuth
   * redirect names its callback port, so the browser here must reach the host on the same number.
   * Older Main processes ignore it and pick a free port; callers check the returned `localPort`.
   */
  localPort?: number;
  /** Close a previously opened forward (for example when an OAuth flow ends). */
  close?: boolean;
}

export type DesktopSshPortForwardResult =
  | { success: true; localPort: number; host: string }
  | {
      success: false;
      error:
        | 'invalid_input'
        | 'project_not_found'
        | 'connection_disabled'
        | 'limit_reached'
        /** The requested `localPort` is taken by another program on this machine. */
        | 'local_port_in_use'
        /** The host's sshd refuses TCP forwarding (`administratively prohibited`). */
        | 'forward_denied'
        /** Nothing listens on the remote port (`Connection refused` through the tunnel). */
        | 'remote_port_not_listening'
        | 'forward_failed';
    };

/** Serve a project Runtime's HTML preview sessions on this machine's loopback. */
export interface DesktopSshPreviewRelayInput {
  runtimeId: DesktopRuntimeId;
}

export type DesktopSshPreviewRelayResult =
  | { success: true; origin: string }
  | { success: false; error: 'invalid_input' | 'project_not_found' | 'relay_failed' };

/** The data directory of a project's host Runtime (memory, model access state live there). */
export interface DesktopSshRuntimeDataDirInput {
  runtimeId: DesktopRuntimeId;
}

export type DesktopSshRuntimeDataDirResult =
  | { success: true; dataDir: string }
  | {
      success: false;
      /** `unavailable`: not connected, or the host's MCode predates reporting it. */
      error: 'invalid_input' | 'project_not_found' | 'unavailable';
    };

export type OpenDesktopSshFileResult =
  | { success: true }
  | { success: false; error: OpenDesktopSshFileErrorCode };

/**
 * Put SSH files on this Desktop's system clipboard. Main makes a private read-only local copy of
 * each file (as for opening it) and writes those copies as a native file list. Program types are
 * copied too: nothing runs them.
 */
export interface CopyDesktopSshFilesToClipboardInput {
  runtimeId: DesktopRuntimeId;
  /** Workspace root of an SSH project on the same host, as in `DownloadDesktopSshFileInput`. */
  workspaceDir: string;
  /** Paths relative to `workspaceDir`, or absolute paths on the same host. */
  paths: string[];
  transferId?: string;
}

export type CopyDesktopSshFilesToClipboardResult =
  /** `localPaths`: the read-only copies now on the clipboard, in request order. */
  | { success: true; localPaths: string[] }
  | { success: false; error: OpenDesktopSshFileErrorCode | 'clipboard_failed' };

/**
 * Whether a directory exists on an SSH project's host. `unknown` whenever the host could not be
 * asked (offline, disabled, a changed connection): it never means missing.
 */
export type DesktopSshWorkspaceAvailability = 'present' | 'missing' | 'unknown';

export interface CheckDesktopSshWorkspacesInput {
  runtimeId: DesktopRuntimeId;
  /** Absolute directories on that project's host. */
  paths: string[];
}

export type CheckDesktopSshWorkspacesResult =
  | { success: true; workspaces: Record<string, DesktopSshWorkspaceAvailability> }
  | { success: false; error: 'invalid_input' | 'project_not_found' };

/** Progress of one renderer-started SSH transfer, pushed by Main. */
export interface DesktopSshTransferProgress {
  transferId: string;
  transferredBytes: number;
  totalBytes: number;
}

export interface DesktopProjectRuntimeStatus {
  /** Authoritative Main-owned host lifecycle; project data may still be syncing. */
  hostConnection?: DesktopSshHostSnapshot;
  /** Main-owned consent/auth gate for recovering a previously live transport. */
  reconnectAllowed?: boolean;
  runtimeId: DesktopRuntimeId;
  state: 'disconnected' | 'connecting' | 'connected' | 'failed';
  error?: {
    code: string;
    message: string;
  };
}

export type DesktopSshHostState =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'retry_wait'
  | 'action_required'
  | 'disabled';

export type DesktopSshHostPhase =
  | 'idle'
  | 'queued'
  | 'preparing'
  | 'probing'
  | 'starting'
  | 'initializing'
  | 'ready'
  | 'retry_wait'
  | 'stopped';

export interface DesktopSshHostError {
  code: string;
  message: string;
  disposition: 'retry' | 'action_required' | 'stopped';
  details?: DesktopSshFailureDetails;
}

/** Bounded, redacted evidence from Main, available independently of diagnostic logging. */
export interface DesktopSshFailureDetails {
  sshVerified: boolean;
  stage: 'ssh' | 'bootstrap' | 'initialize' | 'install';
  reason: 'incompatible' | 'profile_mismatch' | 'permission' | 'dependency' | 'timeout' | 'unknown';
  occurredAtMs: number;
  mcodePath?: string;
  version?: string;
  exitCode?: number | null;
  summary?: string;
}

export type DesktopSshRemoteBuildEnv = 'dev' | 'test' | 'staging' | 'prod';

export function isDesktopSshRemoteBuildEnv(value: unknown): value is DesktopSshRemoteBuildEnv {
  return value === 'dev' || value === 'test' || value === 'staging' || value === 'prod';
}

/** Compare revision only within the same controllerEpoch and configRevision. */
export interface DesktopSshHostSnapshot {
  /** Remote command marker received during this attempt; not MCode readiness. */
  sshVerifiedAtMs?: number;
  hostId: string;
  controllerEpoch: string;
  configRevision: number;
  revision: number;
  /** Resource ownership fence; progress updates do not advance it. */
  generation: number;
  attemptId: string | null;
  /** Remote daemon identity validated for the ready transport; otherwise unknown. */
  daemonInstanceId: string | null;
  /** Build environment reported by the ready remote daemon; absent while not ready. */
  remoteBuildEnv?: DesktopSshRemoteBuildEnv;
  /**
   * Business features declared by the ready remote Runtime. Absent while not
   * ready or when an older Runtime declares none; absence means unsupported.
   */
  runtimeFeatures?: readonly string[];
  phase: DesktopSshHostPhase;
  phaseStartedAtMs: number;
  lastSuccessAtMs: number | null;
  attempt: number;
  nextRetryAtMs: number | null;
  demandCount: number;
  state: DesktopSshHostState;
  /**
   * Unix ms since a ready transport stopped answering heartbeats while it is
   * still within the silence budget. The link is kept; UI may say "responding
   * slowly". Absent when responsive or not ready.
   */
  slowSinceMs?: number;
  error: DesktopSshHostError | null;
}

export function sshProjectRuntimeId(projectId: string): DesktopRuntimeId {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error('invalid_ssh_project_id');
  }
  return `${SSH_PROJECT_RUNTIME_ID_PREFIX}${projectId}`;
}

export function sshProjectIdFromRuntimeId(runtimeId: string): string | null {
  if (!runtimeId.startsWith(SSH_PROJECT_RUNTIME_ID_PREFIX)) return null;
  const projectId = runtimeId.slice(SSH_PROJECT_RUNTIME_ID_PREFIX.length);
  return PROJECT_ID_PATTERN.test(projectId) ? projectId : null;
}

export function isDesktopRuntimeId(value: unknown): value is DesktopRuntimeId {
  return (
    value === LOCAL_DESKTOP_RUNTIME_ID ||
    (typeof value === 'string' && sshProjectIdFromRuntimeId(value) !== null)
  );
}

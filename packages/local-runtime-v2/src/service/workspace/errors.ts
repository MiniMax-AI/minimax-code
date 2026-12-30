/** Stable error raised when a host-local workspace effect has no adapter. */
export class WorkspaceLocalActionsUnavailableError extends Error {
  override readonly name = 'WorkspaceLocalActionsUnavailableError';
  readonly code = 'WORKSPACE_LOCAL_ACTIONS_UNAVAILABLE';
  readonly status = 501;

  constructor(readonly operation: string) {
    super(`${operation} is not available on this runtime host`);
  }
}

/** Error returned by the host adapter for a rejected local effect. */
export class WorkspaceLocalActionError extends Error {
  override readonly name = 'WorkspaceLocalActionError';

  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

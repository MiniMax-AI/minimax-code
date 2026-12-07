export type ProjectFailureReason =
  | 'invalid-project-icon'
  | 'invalid-project-miniapp'
  | 'invalid-project-name'
  | 'default-project-name'
  | 'default-project-miniapp'
  | 'default-project-hidden'
  | 'invalid-project-id'
  | 'project-required'
  | 'invalid-workspace-dir'
  | 'invalid-workspace-roots'
  | 'forbidden-workspace-root'
  | 'overlapping-workspace-roots'
  | 'project-conflict'
  | 'project-not-found'
  | 'duplicate-project'
  | 'invalid-project-move'
  | 'invalid-project-row'
  | 'session-cursor-missing';

export class ProjectServiceError extends Error {
  constructor(
    readonly reason: ProjectFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectServiceError';
  }
}

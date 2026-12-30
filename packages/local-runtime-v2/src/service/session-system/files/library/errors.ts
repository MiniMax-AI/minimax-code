export class ArtifactCatalogError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function codedCatalogError(
  message: string,
  status: 400 | 404 | 409,
  code: string,
  extra: Record<string, unknown> = {},
): ArtifactCatalogError {
  return Object.assign(new ArtifactCatalogError(message, status, code), extra);
}

const SPACE_CONTEXT_FS_READ_CODES = new Set([
  'EISDIR',
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'EBUSY',
  'EIO',
  'ELOOP',
  'ENAMETOOLONG',
  'EBADF',
  'EINVAL',
]);
const SPACE_CONTEXT_FS_READ_SYSCALLS = new Set([
  'open',
  'read',
  'stat',
  'fstat',
  'lstat',
  'access',
]);

/** Whether `error` is an anticipated OS filesystem read failure on an optional `context.md` file. */
export function isSpaceContextFileReadError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof ArtifactCatalogError) return false;
  const errno = error as NodeJS.ErrnoException;
  if (typeof errno.code === 'string' && SPACE_CONTEXT_FS_READ_CODES.has(errno.code)) return true;
  return (
    typeof errno.errno === 'number' &&
    typeof errno.syscall === 'string' &&
    SPACE_CONTEXT_FS_READ_SYSCALLS.has(errno.syscall)
  );
}

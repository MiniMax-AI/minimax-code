/**
 * A user-role message the Host wrote to report finished background tasks, not
 * the user. Canonical history marks it with `hostMetadata.backgroundTaskOrigin`.
 */
export function isBackgroundTaskUserMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const hostMetadata: unknown = Reflect.get(message, 'hostMetadata');
  return (
    typeof hostMetadata === 'object' &&
    hostMetadata !== null &&
    !Array.isArray(hostMetadata) &&
    Object.hasOwn(hostMetadata, 'backgroundTaskOrigin')
  );
}

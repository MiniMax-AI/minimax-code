// Runs inside the packaged QuickJS Worker, which is loaded from
// app.asar.unpacked: only node: builtins and type-only imports are allowed in
// this directory (see execution/ptc/contracts.ts).
import type { PtcScriptRoots } from '../../../execution/ptc/contracts.js';

/** How a refused load is counted; `rejected` covers every allowlist failure. */
export type PtcScriptLoadFailure = 'not_found' | 'rejected' | 'too_large';

/** Carries the metric status out of the Worker without parsing the message. */
export class PtcScriptLoadError extends Error {
  constructor(
    readonly status: PtcScriptLoadFailure,
    message: string,
  ) {
    super(message);
    this.name = 'PtcScriptLoadError';
  }
}

/** Every refusal names the directories, so a program can report where to look. */
export function ptcScriptError(reason: string, roots: PtcScriptRoots): PtcScriptLoadError {
  return new PtcScriptLoadError('rejected', withDirectories(reason, roots));
}

/** Every directory `import()` may read, in the order the error message lists them. */
export function allowedDirectories(roots: PtcScriptRoots): readonly string[] {
  return [...(roots.project ? [roots.project] : []), roots.user, ...roots.skills];
}

export function withDirectories(reason: string, roots: PtcScriptRoots): string {
  const directories = allowedDirectories(roots);
  return directories.length > 0
    ? `${reason} Allowed directories: ${directories.join(', ')}.`
    : reason;
}

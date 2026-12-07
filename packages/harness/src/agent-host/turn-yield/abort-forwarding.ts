/**
 * Abort forwarding the caller can take down again.
 *
 * `AbortSignal.any` is not used on purpose: Node keeps a composite signal that
 * has an `abort` listener in a process-wide set while any source can still
 * abort, so a listener nobody removes keeps the composite, and everything the
 * listener closes over, for as long as the sources live. When a source is
 * itself kept alive from inside that closure, nothing is ever collected. The
 * signal returned here is an ordinary controller signal: only the listeners on
 * the sources point at it, and `release` (or the first abort) removes them.
 */
export interface ForwardedAbortSignal {
  /** Aborts with the reason of the first source that aborts, in source order. */
  readonly signal: AbortSignal;
  /** Removes the listeners on the sources; idempotent. `signal` keeps its state and stops following them. */
  readonly release: () => void;
}

export function forwardAbortSignals(
  sources: readonly (AbortSignal | undefined)[],
): ForwardedAbortSignal {
  const controller = new AbortController();
  const detachers: (() => void)[] = [];
  const release = (): void => {
    for (const detach of detachers.splice(0)) detach();
  };
  for (const source of sources) {
    if (!source) continue;
    if (source.aborted) {
      // Same reason as `AbortSignal.any`: the first source that is already aborted.
      release();
      controller.abort(source.reason);
      break;
    }
    const onAbort = (): void => {
      release();
      controller.abort(source.reason);
    };
    source.addEventListener('abort', onAbort, { once: true });
    detachers.push(() => source.removeEventListener('abort', onAbort));
  }
  return { signal: controller.signal, release };
}

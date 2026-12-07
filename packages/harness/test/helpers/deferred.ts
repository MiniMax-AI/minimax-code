// Test fixture copied verbatim from local-runtime-v2 `test/helpers/session-stream-fixtures.ts`; Harness tests must not import the desktop Host.

export function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  return {
    promise: new Promise<T>((resolve) => {
      resolvePromise = resolve;
    }),
    resolve: (value) => resolvePromise?.(value),
  };
}

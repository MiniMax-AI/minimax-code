import * as acp from '@agentclientprotocol/sdk';

const MAX_DETACHED_LIFECYCLES_PER_SESSION = 2;
const MAX_DETACHED_LIFECYCLES_TOTAL = 256;
const MAX_ADMITTED_LIFECYCLES_PER_SESSION = 64;
const MAX_ADMITTED_LIFECYCLES_TOTAL = 256;

export interface KeyedSerialExecutor {
  <T>(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  reserved<T>(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  race<T>(key: string, task: () => Promise<T>, signal: AbortSignal): Promise<T>;
  abort(key: string, reason: Error): boolean;
  reset(key: string, reason: Error): boolean;
  has(key: string): boolean;
}

export function createKeyedSerialExecutor(): KeyedSerialExecutor {
  const tails = new Map<string, Promise<void>>();
  const controllers = new Map<string, Set<AbortController>>();
  const detachedGenerations = new Map<string, number>();
  let detachedGenerationCount = 0;
  const admittedByKey = new Map<string, number>();
  let admittedCount = 0;
  const canDetach = (key: string) =>
    (detachedGenerations.get(key) ?? 0) < MAX_DETACHED_LIFECYCLES_PER_SESSION &&
    detachedGenerationCount < MAX_DETACHED_LIFECYCLES_TOTAL;
  const releaseDetached = (key: string) => {
    const remaining = (detachedGenerations.get(key) ?? 1) - 1;
    if (remaining > 0) detachedGenerations.set(key, remaining);
    else detachedGenerations.delete(key);
    detachedGenerationCount -= 1;
  };
  const trackDetached = (key: string, operation: Promise<unknown>) => {
    detachedGenerations.set(key, (detachedGenerations.get(key) ?? 0) + 1);
    detachedGenerationCount += 1;
    void operation.then(
      () => releaseDetached(key),
      () => releaseDetached(key),
    );
  };
  const execute = async <T>(
    key: string,
    task: (signal: AbortSignal) => Promise<T>,
    reserved: boolean,
  ): Promise<T> => {
    if (!reserved) {
      if (
        (detachedGenerations.get(key) ?? 0) >= MAX_DETACHED_LIFECYCLES_PER_SESSION ||
        detachedGenerationCount >= MAX_DETACHED_LIFECYCLES_TOTAL
      ) {
        throw acp.RequestError.requestCancelled(
          undefined,
          'Too many cancelled ACP Session operations are still waiting for Runtime I/O.',
        );
      }
      if (
        (admittedByKey.get(key) ?? 0) >= MAX_ADMITTED_LIFECYCLES_PER_SESSION ||
        admittedCount >= MAX_ADMITTED_LIFECYCLES_TOTAL
      ) {
        throw acp.RequestError.requestCancelled(
          undefined,
          'Too many ACP Session operations are already waiting for admission.',
        );
      }
    }
    admittedByKey.set(key, (admittedByKey.get(key) ?? 0) + 1);
    admittedCount += 1;
    const previous = tails.get(key);
    const controller = new AbortController();
    const keyedControllers = controllers.get(key) ?? new Set<AbortController>();
    keyedControllers.add(controller);
    controllers.set(key, keyedControllers);
    let release!: () => void;
    const current = new Promise<void>((complete) => {
      release = complete;
    });
    tails.set(key, current);
    try {
      await previous;
      return await task(controller.signal);
    } finally {
      release();
      keyedControllers.delete(controller);
      if (keyedControllers.size === 0 && controllers.get(key) === keyedControllers) {
        controllers.delete(key);
      }
      if (tails.get(key) === current) tails.delete(key);
      const remainingAdmitted = (admittedByKey.get(key) ?? 1) - 1;
      if (remainingAdmitted > 0) admittedByKey.set(key, remainingAdmitted);
      else admittedByKey.delete(key);
      admittedCount -= 1;
    }
  };
  const run = (<T>(key: string, task: (signal: AbortSignal) => Promise<T>) =>
    execute(key, task, false)) as KeyedSerialExecutor;
  run.reserved = <T>(key: string, task: (signal: AbortSignal) => Promise<T>) =>
    execute(key, task, true);
  run.abort = (key: string, reason: Error) => {
    const keyedControllers = controllers.get(key);
    if (!keyedControllers) return false;
    for (const controller of keyedControllers) controller.abort(reason);
    return true;
  };
  run.race = async <T>(key: string, task: () => Promise<T>, signal: AbortSignal) => {
    assertLifecycleActive(signal);
    const operation = Promise.resolve().then(task);
    const settled = operation.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    let onAbort!: () => void;
    const aborted = new Promise<{ status: 'aborted' }>((resolveAbort) => {
      onAbort = () => resolveAbort({ status: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      const outcome = await Promise.race([settled, aborted]);
      if (outcome.status === 'fulfilled') return outcome.value;
      if (outcome.status === 'rejected') throw outcome.error;
      if (canDetach(key)) trackDetached(key, operation);
      else await settled;
      throw acp.RequestError.requestCancelled(
        undefined,
        'ACP Session operation was cancelled while waiting for Runtime I/O.',
      );
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };
  run.reset = (key: string, reason: Error) => {
    const detachedTail = tails.get(key);
    const hadWork = detachedTail !== undefined || controllers.has(key);
    run.abort(key, reason);
    tails.delete(key);
    controllers.delete(key);
    if (detachedTail && canDetach(key)) trackDetached(key, detachedTail);
    return hadWork;
  };
  run.has = (key: string) => tails.has(key) || controllers.has(key);
  return run;
}

export function assertLifecycleActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw acp.RequestError.requestCancelled(undefined, 'ACP Session operation was cancelled.');
  }
}

export async function raceRequestWithCancellation<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  message: string,
): Promise<T> {
  assertLifecycleActive(signal);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(acp.RequestError.requestCancelled(undefined, message));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

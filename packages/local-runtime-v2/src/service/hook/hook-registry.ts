/** Runs only product-owned handlers registered in code. No filesystem or command hooks. */
import { logger, getMetricsReporter } from './initialize.js';
import type { HookRegistration, HookChainResult, Gatable } from './engine-types.js';

const log = logger.child({ module: 'hook-registry' });

export class HookRegistry {
  private readonly builtinHooks: HookRegistration[] = [];

  registerBuiltin<TInput, TOutput extends Gatable>(
    registration: HookRegistration<TInput, TOutput>,
  ): void {
    const idx = this.builtinHooks.findIndex((r) => r.id === registration.id);
    const stored: HookRegistration = {
      ...registration,
      handler: (input, output) =>
        registration.handler(input as Readonly<TInput>, output as TOutput),
    };
    if (idx >= 0) {
      this.builtinHooks[idx] = stored;
    } else {
      this.builtinHooks.push(stored);
    }
  }

  async execute<TInput, TOutput extends Gatable>(
    hookEvent: string,
    input: TInput,
    output: TOutput,
    options: { matchValue?: string; agentName?: string } = {},
  ): Promise<HookChainResult<TOutput>> {
    const { matchValue, agentName } = options;
    const startMs = Date.now();
    const result: HookChainResult<TOutput> = {
      output,
      aborted: false,
      executedCount: 0,
      errors: [],
    };

    const all = this.builtinHooks;
    const registrations = all.filter((r) => r.hookEvent === hookEvent);
    if (registrations.length === 0) {
      return result;
    }

    let filtered = registrations.filter((r) => {
      if (!agentName) return true;
      if (!r.agentName || r.agentName === '*') return true;
      return r.agentName === agentName;
    });

    if (matchValue !== undefined) {
      const beforeCount = filtered.length;
      filtered = filtered.filter((r) => {
        if (!r.matcher || r.matcher === '*' || r.matcher === '') return true;
        try {
          const re = new RegExp(r.matcher);
          const matched = re.test(matchValue);
          if (!matched) {
            log.info(
              { hookId: r.id, matcher: r.matcher, matchValue },
              '[hook-registry] matcher did not match, hook filtered out',
            );
          }
          return matched;
        } catch {
          log.warn({ hookId: r.id, matcher: r.matcher }, 'Invalid matcher regex, skipping hook');
          return false;
        }
      });
      if (filtered.length < beforeCount) {
        log.info(
          { hookEvent, matchValue, beforeCount, afterCount: filtered.length },
          '[hook-registry] hooks filtered by matcher',
        );
      }
    }

    // Sort by priority ascending (lower = first)
    const sorted = [...filtered].sort((a, b) => a.priority - b.priority);

    // Execute hooks sequentially with error isolation
    for (const hook of sorted) {
      try {
        await this.executeWithTimeout(hook, input, output);
        result.executedCount++;

        if (output._abort) {
          result.aborted = true;
          result.abortReason = output._abort.reason;
          log.info(
            { hookEvent, hookId: hook.id, reason: output._abort.reason },
            'Hook chain aborted',
          );
          break;
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        result.errors.push({ hookId: hook.id, error });
        result.executedCount++;
        log.warn(
          { hookEvent, hookId: hook.id, err: error.message },
          'Hook execution failed, continuing chain',
        );
        // Error isolation: continue to next hook
      }
    }

    let hookResult = result.aborted ? 'skipped' : 'success';
    if (result.errors.length > 0) hookResult = 'failure';
    getMetricsReporter().incr('hook_execution_total', {
      hook_event: hookEvent,
      result: hookResult,
    });
    getMetricsReporter().latency('hook_execution_duration_ms', Date.now() - startMs, {
      hook_event: hookEvent,
    });

    return result;
  }

  private async executeWithTimeout<TInput, TOutput>(
    hook: HookRegistration<TInput, TOutput>,
    input: TInput,
    output: TOutput,
  ): Promise<void> {
    const { timeout, handler, id } = hook;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Hook '${id}' timed out after ${timeout}ms`));
      }, timeout);
    });
    try {
      await Promise.race([handler(input as Readonly<TInput>, output), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

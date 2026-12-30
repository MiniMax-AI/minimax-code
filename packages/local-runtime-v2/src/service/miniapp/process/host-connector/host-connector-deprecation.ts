import type { MiniAppDeprecationId } from '@mavis/shared/miniapp-surface';

/**
 * Reports each retired name a module can reach once per process, then the call behaves exactly
 * as its replacement. One reporter serves every retired name — the `agent.*` aliases over the
 * connector channel and `context.hostConnector` in the start context — so the rule for how often
 * a module hears about a name lives here and nowhere else.
 */
export interface MiniAppDeprecationReporter {
  /** `replacement`, reporting `id` the first time it is called. */
  once<T extends (...args: never[]) => unknown>(id: MiniAppDeprecationId, replacement: T): T;
}

export function createMiniAppDeprecationReporter(
  warn: ((id: MiniAppDeprecationId) => void) | undefined,
): MiniAppDeprecationReporter {
  const warned = new Set<MiniAppDeprecationId>();
  return {
    once(id, replacement) {
      return ((...args: Parameters<typeof replacement>) => {
        if (!warned.has(id)) {
          warned.add(id);
          warn?.(id);
        }
        return replacement(...args);
      }) as typeof replacement;
    },
  };
}

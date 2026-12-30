import type { PluginServiceLogger } from '../../service/plugin-system/index.js';
import type { BunnyWorklineService } from '../../service/bunny/index.js';

export function createBunnyLifecycle(input: {
  readonly hasData: () => boolean;
  readonly startStores?: () => Promise<void>;
  readonly closeStores?: () => Promise<void>;
  readonly worklines: Pick<BunnyWorklineService, 'list'>;
  readonly reconcileMirrors: () => Promise<void>;
  readonly closeAssignments: () => Promise<void>;
  readonly unsubscribeState?: () => void;
  readonly logger: PluginServiceLogger;
  readonly markClosed: () => void;
  readonly ready: () => Promise<void>;
  readonly close: () => Promise<void>;
}) {
  let readiness: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  return {
    ready: () => {
      if (closing) return Promise.resolve();
      // A failed attempt is not cached, so a later ready() retries the owners.
      readiness ??= (async () => {
        // Bunny's own startup steps never fail the runtime; Bunny reports its error and the
        // rest of the runtime gets ready, as memory's ready already does.
        await input.startStores?.();
        try {
          // A store that holds nothing has no space to list or mirror yet.
          if (input.hasData()) {
            await input.worklines.list();
            await input.reconcileMirrors();
          }
        } catch (error) {
          input.logger.error(
            { error: error instanceof Error ? error.message : String(error) },
            'Bunny spaces could not get ready; the rest of the runtime keeps starting',
          );
        }
        try {
          await input.ready();
        } catch (error) {
          readiness = undefined;
          throw error;
        }
      })();
      return readiness;
    },
    close: () => {
      input.markClosed();
      closing ??= (async () => {
        try {
          input.unsubscribeState?.();
          await input.closeStores?.();
          await input.closeAssignments();
        } finally {
          await input.close();
        }
      })();
      return closing;
    },
  };
}

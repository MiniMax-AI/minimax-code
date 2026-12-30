import type { LocalPluginHookPermissionCapability } from '@mavis/permission';
import { LocalPluginHookPermissionStore } from './plugin-hook-permissions.js';

/** Creates the single Plugin state owner before Turn admission and drains it after Turn shutdown. */
export function initializePluginHookPermissions(options: {
  readonly dataDir: string;
  bind(owner: LocalPluginHookPermissionCapability): () => void;
}): { close(): Promise<void> } {
  const store = new LocalPluginHookPermissionStore({ dataDir: options.dataDir });
  const unbind = options.bind(store);
  let closePromise: Promise<void> | undefined;
  return {
    close: () => {
      closePromise ??= (async () => {
        unbind();
        await store.close();
      })();
      return closePromise;
    },
  };
}

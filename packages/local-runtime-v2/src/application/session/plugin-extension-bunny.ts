import type { GlobalEvent } from '@mavis/shared/global-events';
import type { SessionSystemOwner } from '../../service/session-system/index.js';
import {
  createBunnyPluginExtensionNotifier,
  type BunnyPluginExtensionSink,
} from './plugin-extension-bunny-events.js';
import { createBunnyPort } from './plugin-extension-bunny-queries.js';

export type BunnyPluginExtensionNotifier = ReturnType<typeof createBunnyPluginExtensionNotifier>;

function attachBunnyPluginExtension(input: {
  readonly sessionSystem: SessionSystemOwner;
  readonly sink: BunnyPluginExtensionSink;
  readonly isClosed: () => boolean;
}) {
  const notifier = createBunnyPluginExtensionNotifier(input);
  return {
    notifier,
    connect(
      owners: Omit<Parameters<typeof createBunnyPort>[0], 'sessionSystem'> & {
        readonly eventBus: {
          subscribe(subscriber: { next(event: GlobalEvent): void }): () => void;
        };
      },
    ): () => void {
      const { eventBus, ...portOwners } = owners;
      input.sink.bindBunnyPort(
        createBunnyPort({
          ...portOwners,
          sessionSystem: input.sessionSystem,
        }),
      );
      const unsubscribeArtifacts = eventBus.subscribe({
        next(event) {
          if (
            event.type === 'session.finish' ||
            event.type === 'session.error' ||
            event.type === 'session.abort'
          ) {
            notifier.turnArtifacts(event.payload.sessionId, event.payload.turnId);
          }
        },
      });
      const { library } = input.sessionSystem.artifactCatalog;
      library.bindRuntimeHooks({
        onSpaceFileImported: notifier.artifactUpdated,
        onSpaceSnapshotChanged: notifier.matterUpdated,
      });
      return () => {
        unsubscribeArtifacts();
        library.bindRuntimeHooks({
          onSpaceFileImported: undefined,
          onSpaceSnapshotChanged: undefined,
        });
      };
    },
  };
}

export function createBunnyPluginExtensionOwner(sink: BunnyPluginExtensionSink) {
  return {
    attachBunny: (input: {
      readonly sessionSystem: SessionSystemOwner;
      readonly isClosed: () => boolean;
    }) => attachBunnyPluginExtension({ ...input, sink }),
  };
}

export type BunnyPluginExtensionOwner = ReturnType<typeof createBunnyPluginExtensionOwner>;

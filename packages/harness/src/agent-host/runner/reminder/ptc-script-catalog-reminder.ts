import type {
  PtcScriptCatalogBlock,
  PtcScriptCatalogInjection,
  PtcScriptCatalogLoader,
  PtcScriptCatalogReminder,
} from '../../execution/contracts.js';
import type { ContextUsageAnchorState } from '../../../compaction/execution/usage-anchor.js';
import {
  carriesInWindow,
  prepareWindowFrozenReminder,
  type WindowReminderContent,
} from './window-frozen-reminder.js';

/** @internal Exported only for focused tests. */
export const PTC_SCRIPT_CATALOG_REMINDER_CUSTOM_TYPE = 'ptc_script_catalog';

/**
 * Places the saved-PTC-script catalog as one hidden message, the same way the
 * Memory summary is placed: frozen for one context window, so a script saved
 * mid-window does not change the prefix, and regenerated after compaction.
 *
 * A Turn without PTC and a lightweight Turn withdraw every copy, so nothing
 * reaches the model without access. A Session with no saved script places
 * nothing while its window carries no copy; a window that already carries one
 * keeps that copy frozen until the next compaction, even when every script has
 * been deleted since.
 *
 * A window that already carries a copy places nothing, so the script
 * directories are not read on such a Turn: no readdir, no stat, no header
 * read. Only a compaction that drops the copy mid-Turn makes the restore hook
 * read them. The Session's tool call mode is what `disabled` reports, and it
 * is read on every Turn precisely because it is cheap: a Session that lost PTC
 * has its copies withdrawn from the request right away rather than at the next
 * compaction, and deciding that never touches the directories.
 */
type PtcScriptCatalogContext = Awaited<ReturnType<PtcScriptCatalogLoader>>;

export function createPtcScriptCatalogReminder(
  loadCatalog: PtcScriptCatalogLoader,
  usageAnchor: ContextUsageAnchorState,
  onInjected?: PtcScriptCatalogInjection,
): PtcScriptCatalogReminder {
  return {
    async prepare({ hookInput }) {
      let lastRead: PtcScriptCatalogBlock | undefined;
      // Reads the mode and, only when a copy really has to be written, the
      // directories. Re-read at restore time, because both the mode and the
      // catalog can change between placing a copy and restoring it: a script
      // saved later in the same Turn belongs in the window a compaction
      // rebuilds, and a deleted one must not stay listed.
      const load = async (): Promise<WindowReminderContent> => {
        const catalog = await loadCatalog(hookInput.sessionId);
        if (catalog.status === 'disabled') return { status: 'withdrawn' };
        const block = await catalog.load();
        lastRead = block;
        return block ? { status: 'ready', content: block.content } : { status: 'none' };
      };
      const carried = carriesInWindow(
        PTC_SCRIPT_CATALOG_REMINDER_CUSTOM_TYPE,
        hookInput.canonicalMessages,
      );
      // A window that already carries a copy keeps it frozen without reading
      // the directories, but a Session that lost PTC still has every copy
      // withdrawn; the mode alone decides that.
      const content = carried ? statusOnly(await loadCatalog(hookInput.sessionId)) : await load();
      return prepareWindowFrozenReminder({
        customType: PTC_SCRIPT_CATALOG_REMINDER_CUSTOM_TYPE,
        content,
        loadContentWhenRestoring: load,
        hookInput,
        usageAnchor,
        // Reported only when a copy is placed: a Turn whose window already
        // carries one, or whose catalog is empty, reports nothing.
        ...(onInjected
          ? {
              onInjected: () => {
                if (!lastRead) return;
                onInjected({ entries: lastRead.entries, truncated: lastRead.truncated });
              },
            }
          : {}),
      });
    },
  };
}

/** What the mode alone says about a window that already carries a copy. */
function statusOnly(catalog: PtcScriptCatalogContext): WindowReminderContent {
  return catalog.status === 'disabled' ? { status: 'withdrawn' } : { status: 'none' };
}

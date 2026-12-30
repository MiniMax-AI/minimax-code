import type { PinItem } from './contracts.js';

interface SessionSystemPinTarget {
  addImportedSession(sessionId: string): Promise<void>;
  getOrder(): Promise<readonly PinItem[]>;
}

interface SessionSystemPinBridge {
  readonly onImported: (sessionId: string) => Promise<void>;
  /** Project ids in the pinned order, as the sidebar excludes them. */
  readonly pinnedProjectIds: () => Promise<readonly number[]>;
  /** Session ids in the pinned order, so startup sweeps keep pinned conversations. */
  readonly pinnedSessionIds: () => Promise<readonly string[]>;
  readonly bind: (target: SessionSystemPinTarget) => void;
}

/**
 * Breaks the Session-system/Pin construction cycle: the Session system is
 * built first and reaches the Pin service only after it is bound. Calls before
 * binding fail closed, so a recovered Pin is never dropped and pinned projects
 * are never mistaken for unpinned ones.
 */
export function createSessionSystemPinBridge(): SessionSystemPinBridge {
  let target: SessionSystemPinTarget | undefined;
  const requireTarget = () => {
    if (!target) throw new Error('Session system Pin bridge is not bound');
    return target;
  };
  return {
    onImported: async (sessionId) => {
      await requireTarget().addImportedSession(sessionId);
    },
    pinnedProjectIds: async () =>
      (await requireTarget().getOrder()).flatMap((item) =>
        item.ref.type === 'project' && item.project ? [item.project.projectId] : [],
      ),
    pinnedSessionIds: async () =>
      (await requireTarget().getOrder()).flatMap((item) =>
        item.ref.type === 'session' ? [item.ref.id] : [],
      ),
    bind: (next) => {
      if (target) throw new Error('Session system Pin bridge is already bound');
      target = next;
    },
  };
}

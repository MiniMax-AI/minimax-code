import { MINIMAX_CODE_MAX_TOTAL_ATTACHMENT_BYTES } from '../application/attachment-policy.js';
import { createTuiAcpSessionBusyError } from './extensions.js';

const DEFAULT_MAX_QUEUED_PROMPTS_PER_SESSION = 32;
const DEFAULT_MAX_QUEUED_IMAGE_BYTES_PER_SESSION = MINIMAX_CODE_MAX_TOTAL_ATTACHMENT_BYTES;
const DEFAULT_MAX_QUEUED_IMAGE_BYTES_TOTAL = 256 * 1024 * 1024;

export type PromptSlotAcquisition =
  | { readonly acquired: true; readonly release: () => void }
  | { readonly acquired: false; readonly reason: 'cancelled' | 'detached' };

interface PendingPromptWaiter {
  grant(): boolean;
  settle(reason: 'cancelled' | 'detached'): void;
}

export interface SessionPromptQueue {
  isActive(sessionId: string): boolean;
  cancelWaiting(sessionId: string): number;
  detach(sessionId: string): void;
  acquire(
    sessionId: string,
    requestSignal: AbortSignal,
    getAttachmentSignal: () => AbortSignal | undefined,
    estimatedImageBytes?: number,
  ): Promise<PromptSlotAcquisition>;
}

/**
 * Per-Session FIFO admission queue for overlapping `session/prompt` RPCs (#574).
 *
 * Kept in ACP adapter memory instead of Runtime's durable queue so `session/cancel` (`user_stop`)
 * never pauses the Session queue behind an unresumable gate, and each queued `session/prompt`
 * streams its own updates and answers its own RPC response.
 */
export function createSessionPromptQueue(
  maxQueuedPerSession = DEFAULT_MAX_QUEUED_PROMPTS_PER_SESSION,
  maxQueuedImageBytesPerSession = DEFAULT_MAX_QUEUED_IMAGE_BYTES_PER_SESSION,
  maxQueuedImageBytesTotal = DEFAULT_MAX_QUEUED_IMAGE_BYTES_TOTAL,
): SessionPromptQueue {
  const activeHolders = new Map<string, { invalidate: () => void }>();
  const waitersBySession = new Map<string, PendingPromptWaiter[]>();
  const queuedBytesBySession = new Map<string, number>();
  let totalQueuedBytes = 0;

  const refundBytes = (sessionId: string, bytes: number) => {
    if (bytes <= 0) return;
    const remaining = (queuedBytesBySession.get(sessionId) ?? bytes) - bytes;
    if (remaining > 0) queuedBytesBySession.set(sessionId, remaining);
    else queuedBytesBySession.delete(sessionId);
    totalQueuedBytes = Math.max(0, totalQueuedBytes - bytes);
  };

  const activateHolder = (sessionId: string): (() => void) => {
    let released = false;
    const holder = {
      invalidate: () => {
        released = true;
      },
    };
    activeHolders.set(sessionId, holder);
    return () => {
      if (released) return;
      released = true;
      if (activeHolders.get(sessionId) === holder) {
        activeHolders.delete(sessionId);
      }
      const waiters = waitersBySession.get(sessionId);
      while (waiters && waiters.length > 0) {
        const next = waiters.shift();
        if (waiters.length === 0) waitersBySession.delete(sessionId);
        if (next?.grant()) return;
      }
    };
  };

  return {
    isActive(sessionId: string): boolean {
      return activeHolders.has(sessionId);
    },
    cancelWaiting(sessionId: string): number {
      const waiters = waitersBySession.get(sessionId);
      if (!waiters || waiters.length === 0) return 0;
      waitersBySession.delete(sessionId);
      const snapshot = [...waiters];
      for (const waiter of snapshot) waiter.settle('cancelled');
      return snapshot.length;
    },
    detach(sessionId: string): void {
      const holder = activeHolders.get(sessionId);
      if (holder) {
        holder.invalidate();
        activeHolders.delete(sessionId);
      }
      const waiters = waitersBySession.get(sessionId);
      if (!waiters || waiters.length === 0) return;
      waitersBySession.delete(sessionId);
      for (const waiter of [...waiters]) waiter.settle('detached');
    },
    acquire(
      sessionId,
      requestSignal,
      getAttachmentSignal,
      estimatedImageBytes = 0,
    ): Promise<PromptSlotAcquisition> {
      if (requestSignal.aborted) {
        return Promise.resolve({ acquired: false, reason: 'cancelled' });
      }
      if (!activeHolders.has(sessionId)) {
        return Promise.resolve({ acquired: true, release: activateHolder(sessionId) });
      }
      const attachmentSignal = getAttachmentSignal();
      if (attachmentSignal?.aborted) {
        return Promise.resolve({ acquired: false, reason: 'detached' });
      }
      const waiters = waitersBySession.get(sessionId) ?? [];
      if (waiters.length >= maxQueuedPerSession) {
        return Promise.reject(
          createTuiAcpSessionBusyError(
            'runtime-busy',
            'Too many prompts are already queued for this session.',
          ),
        );
      }
      const sessionBytes = queuedBytesBySession.get(sessionId) ?? 0;
      if (
        estimatedImageBytes > 0 &&
        (sessionBytes + estimatedImageBytes > maxQueuedImageBytesPerSession ||
          totalQueuedBytes + estimatedImageBytes > maxQueuedImageBytesTotal)
      ) {
        return Promise.reject(
          createTuiAcpSessionBusyError(
            'runtime-busy',
            'Too many image attachment bytes are already queued.',
          ),
        );
      }
      if (estimatedImageBytes > 0) {
        queuedBytesBySession.set(sessionId, sessionBytes + estimatedImageBytes);
        totalQueuedBytes += estimatedImageBytes;
      }
      return new Promise<PromptSlotAcquisition>((resolve) => {
        let settled = false;
        let bytesRefunded = false;
        const releaseQueuedBytes = () => {
          if (bytesRefunded) return;
          bytesRefunded = true;
          refundBytes(sessionId, estimatedImageBytes);
        };
        const cleanup = () => {
          requestSignal.removeEventListener('abort', onRequestAbort);
          attachmentSignal?.removeEventListener('abort', onAttachmentAbort);
        };
        const removeWaiter = () => {
          const list = waitersBySession.get(sessionId);
          if (!list) return;
          const idx = list.indexOf(waiter);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) waitersBySession.delete(sessionId);
        };
        const settleWaiter = (reason: 'cancelled' | 'detached') => {
          if (settled) return;
          settled = true;
          cleanup();
          removeWaiter();
          releaseQueuedBytes();
          resolve({ acquired: false, reason });
        };
        const onRequestAbort = () => settleWaiter('cancelled');
        const onAttachmentAbort = () => settleWaiter('detached');
        const waiter: PendingPromptWaiter = {
          settle: settleWaiter,
          grant(): boolean {
            if (settled || requestSignal.aborted) {
              settleWaiter('cancelled');
              return false;
            }
            const latestAttachment = getAttachmentSignal();
            if (latestAttachment?.aborted) {
              settleWaiter('detached');
              return false;
            }
            settled = true;
            cleanup();
            releaseQueuedBytes();
            resolve({ acquired: true, release: activateHolder(sessionId) });
            return true;
          },
        };
        requestSignal.addEventListener('abort', onRequestAbort, { once: true });
        attachmentSignal?.addEventListener('abort', onAttachmentAbort, { once: true });
        waiters.push(waiter);
        waitersBySession.set(sessionId, waiters);
      });
    },
  };
}

import type { PtcGuestOutboundMessage } from '../../../execution/ptc/contracts.js';

/** The guest messages that only report a module load; both share one handler. */
export type ScriptGuestMessage = Extract<
  PtcGuestOutboundMessage,
  { readonly type: 'script_loaded' | 'script_rejected' }
>;

/** A Worker teardown diagnostic: it carries no state and never changes a result. */
export type DiagnosticGuestMessage = Extract<
  PtcGuestOutboundMessage,
  { readonly type: 'diagnostic' }
>;

/**
 * Module loads are the one message family that only writes records, so they
 * are dispatched before the state machine switch instead of adding cases to
 * it. A failed `import()` may report twice (see the guest loader), which is
 * why both members share one handler.
 */
export function isScriptMessage(message: PtcGuestOutboundMessage): message is ScriptGuestMessage {
  return message.type === 'script_loaded' || message.type === 'script_rejected';
}

/**
 * Provenance of a message a SideChat handed back to its own main Session
 * through `mavis session send`.
 *
 * The user started a SideChat from the main Session's side panel, so its
 * hand-back shows in the main Session as a labelled "from SideChat" bubble. The
 * runtime stamps this origin only when the caller is the active SideChat of the
 * target Session; every other send carries the peer Session origin instead.
 */
export interface SideChatSendOrigin {
  readonly kind: 'sidechat-send';
  /** SideChat Session that sent the message. */
  readonly sideChatSessionId: string;
}

export function sideChatSendOrigin(sideChatSessionId: string): SideChatSendOrigin {
  return { kind: 'sidechat-send', sideChatSessionId };
}

/** Lenient on extra fields so a newer writer never makes an older reader drop the label. */
export function isSideChatSendOrigin(value: unknown): value is SideChatSendOrigin {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const origin = value as Readonly<Record<string, unknown>>;
  return (
    origin.kind === 'sidechat-send' &&
    typeof origin.sideChatSessionId === 'string' &&
    origin.sideChatSessionId.length > 0
  );
}

/**
 * Provenance of a message a Mini App sent into one of the user's visible sessions through
 * `session.run`.
 *
 * The Host stamps it on every turn `session.run` submits (direct, queued, steered or requeued) so
 * the chat can label the bubble as coming from that Mini App, and so cold-start `@` mentions and
 * Mini App attention never treat the text as something the user typed.
 */
export interface MiniAppSendOrigin {
  readonly kind: 'miniapp-send';
  readonly pluginId: string;
}

export function miniAppSendOrigin(pluginId: string): MiniAppSendOrigin {
  return { kind: 'miniapp-send', pluginId };
}

/** Lenient on extra fields so a newer writer never makes an older reader drop the label. */
export function isMiniAppSendOrigin(value: unknown): value is MiniAppSendOrigin {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const origin = value as Readonly<Record<string, unknown>>;
  return (
    origin.kind === 'miniapp-send' &&
    typeof origin.pluginId === 'string' &&
    origin.pluginId.length > 0
  );
}

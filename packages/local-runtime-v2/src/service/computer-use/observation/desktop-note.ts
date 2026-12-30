/** Observations of the Windows background desktop, which the user cannot see without taking over. */
const SHADOW_OBSERVATIONS: Readonly<Partial<Record<string, true>>> = {
  computer_app_state: true,
  computer_desktop_state: true,
};

/**
 * Every read-only observation plus app launch: whichever runs first in a conversation tells the
 * model why Computer Use fell back to the user's own desktop before or as an app opens. Action
 * tools stay excluded so single-step action receipts and computer_batch item lines stay clean.
 */
const HOST_FALLBACK_TOOLS: Readonly<Partial<Record<string, true>>> = {
  computer_app_list: true,
  computer_window_list: true,
  computer_display_list: true,
  computer_app_launch: true,
  computer_app_state: true,
  computer_desktop_state: true,
  computer_verify_state: true,
};

/** Sign-in and verification belong to the user: tell the model how to hand the desktop over. */
const SHADOW_DESKTOP_HANDOFF =
  'Background desktop, not visible to the user. On a sign-in, QR code, verification code, password or other human check: stop, do not work around it (no other app, CLI, API or account), tell the user briefly why, end your reply with <genui-computer-takeover reason="short reason in the user\'s language" /> on its own line and wait. Observe again after the user hands it back.';

/**
 * Many apps allow one running copy per user: one on the background desktop can block the user's own.
 * @internal Exported only for focused tests.
 */
export const SHADOW_DESKTOP_LAUNCHED =
  'This app is now running on the background desktop. Until it closes there (the background desktop closes after it sits idle for a while), the user may be unable to open the same app on their own desktop. When you report back, mention this to the user in plain words.';

/**
 * The note a successful result leads with: working on the background desktop, or why this runs
 * on the user's own desktop instead.
 */
export function resultNote(
  name: string,
  record: Record<string, unknown> | undefined,
  failed: boolean,
): (Readonly<Record<string, unknown>> & { readonly note: string }) | undefined {
  const shadowNote = shadowDesktopNote(name, record, failed);
  if (shadowNote) return { shadowDesktop: true, note: shadowNote };
  const fallback = hostDesktopFallbackReason(name, record, failed);
  return fallback
    ? {
        hostDesktopFallback: fallback,
        note: hostDesktopFallbackNote(fallback, hostDesktopFallbackWords(record)),
      }
    : undefined;
}

/** The note a successful background desktop result leads with, in its text and its PTC data. */
function shadowDesktopNote(
  name: string,
  record: Record<string, unknown> | undefined,
  failed: boolean,
): string | undefined {
  // A failed observation (including an unresolved window) gives no reason to ask for a takeover.
  if (record?.shadowDesktop !== true || record.isError === true || failed) return undefined;
  if (name === 'computer_app_launch') return SHADOW_DESKTOP_LAUNCHED;
  return SHADOW_OBSERVATIONS[name] ? SHADOW_DESKTOP_HANDOFF : undefined;
}

/**
 * Computer Use flags, once per reason in each conversation, the first successful observation or
 * app launch that runs on the user's own desktop although the background desktop was meant to be used.
 */
function hostDesktopFallbackReason(
  name: string,
  record: Record<string, unknown> | undefined,
  failed: boolean,
): string | undefined {
  const reason = record?.hostDesktopFallback;
  if (!HOST_FALLBACK_TOOLS[name] || record?.isError === true || failed) return undefined;
  return typeof reason === 'string' && /^shadow_[a-z0-9_]+$/.test(reason) ? reason : undefined;
}

/**
 * Computer Use's own plain words for the reason; it owns the reasons, so a new one needs no words
 * here. Only one short plain line is passed on: never markup or a second instruction.
 */
function hostDesktopFallbackWords(record: Record<string, unknown> | undefined): string | undefined {
  const words = record?.hostDesktopFallbackWords;
  return typeof words === 'string' &&
    words.length > 0 &&
    words.length <= 200 &&
    !/[<>\r\n]/.test(words)
    ? words
    : undefined;
}

/**
 * Tells the model once why this runs on the user's own desktop, and offers the user to turn the
 * background desktop on when that is what is missing.
 * @internal Exported only for focused tests.
 */
export function hostDesktopFallbackNote(reason: string, words?: string): string {
  const why = words ?? 'the background desktop could not start this time';
  const note = `This runs on the user's own desktop because ${why} (code ${reason}), so Computer Use moves their mouse and windows. Tell the user this once, briefly and in plain words, then go on with the task.`;
  if (reason === 'shadow_not_enabled')
    return `${note} End your final reply with <genui-computer-desktop-setup mode="notice" /> on its own line: it lets the user turn the background desktop on for later tasks.`;
  if (reason === 'shadow_credentials_required' || reason === 'shadow_credentials_rejected') {
    const tagReason =
      reason === 'shadow_credentials_rejected' ? 'credentials_rejected' : 'credentials_required';
    return `${note} End your final reply with <genui-computer-desktop-setup mode="notice" reason="${tagReason}" /> on its own line: it lets the user save their Windows account password for the background desktop for later tasks.`;
  }
  return note;
}

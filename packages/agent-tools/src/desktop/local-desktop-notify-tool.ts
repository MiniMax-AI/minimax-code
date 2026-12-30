import { Type } from '@sinclair/typebox';

import { callerSessionId, uiRequestTool } from './desktop-tool-factory.js';
import type { LocalRuntimeTool, LocalUiRequestAdapter } from './types.js';

/**
 * `sendDesktopNotification`: ask the desktop UI to raise one system notification.
 *
 * Deliberately not namespaced, and on demand like `listIMBots` / `sendIMMsg`: the
 * Agent reaches for it only while a round is still running and only the user can
 * unblock it, so `tool_search` loads its parameters instead of every turn paying
 * for its description. The `ui.request` seam is the same one the panel tools use,
 * so the Runtime stays out of the renderer and the Electron main process.
 *
 * Registered only where a `uiRequestAdapter` exists, which is the "this host has
 * a desktop window" signal — cloud and UI-less CLI hosts never see the tool.
 */
export const SendDesktopNotificationToolDef = {
  name: 'sendDesktopNotification' as const,
  loading: 'on_demand' as const,
  description:
    'Show a system notification on this computer (macOS Notification Center, Windows Action Center) ' +
    'to bring the user back to this conversation. ' +
    'When a round ends the app already raises its own notification for that conversation, so never call this ' +
    'tool on the way out of a round: it would only duplicate what the user is about to see. ' +
    'Use it while the round is still running and only the user can unblock it — background work that cannot ' +
    'continue on its own, or a decision only they can make. ' +
    'Do not use it while the user is in this conversation waiting for the result: the answer is already in ' +
    'front of them. For a question the user has to answer, use ask_user instead — this tool only shows text ' +
    'and brings back no answer. ' +
    'title is the notification headline and body is the notification text. body is plain text and Markdown ' +
    'is not rendered, so write it as prose. Around 64 characters for title and around 240 for body read ' +
    'best. Clicking the notification opens the conversation that sent it. ' +
    'Returns { shown: true } once the notification has been handed to the system, which does not mean the ' +
    'user has seen it; { shown: false, reason: "disabled" } when desktop notifications are turned off in ' +
    'settings; { shown: false, reason: "viewing" } when the user is already looking at that conversation. ' +
    'When the call returns UI_UNAVAILABLE (the desktop window did not confirm in time, or the round was ' +
    'stopped), the notification may already be on screen, so calling again can show it twice. ' +
    'Write the notification in the language of the request it answers.',
  schema: Type.Object({
    title: Type.String({
      description:
        'Notification headline. Around 64 characters reads best; longer text is not truncated for you.',
    }),
    body: Type.String({
      description:
        'Notification text, plain text with no Markdown rendering. Around 240 characters reads best.',
    }),
  }),
} as const;

interface SendDesktopNotificationInput {
  title: string;
  body: string;
}

export function buildLocalDesktopNotifyTool(
  adapter: LocalUiRequestAdapter,
): LocalRuntimeTool {
  return uiRequestTool<SendDesktopNotificationInput>(
    SendDesktopNotificationToolDef,
    adapter,
    (input, ctx) => ({
      sessionId: callerSessionId(ctx),
      operation: 'notification.show',
      target: { title: input.title, body: input.body },
    }),
  );
}

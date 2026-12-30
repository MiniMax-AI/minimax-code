export const SIDECHAT_MODE_CUSTOM_TYPE = 'sidechat_mode';
export const SIDECHAT_PROMOTED_CUSTOM_TYPE = 'sidechat_promoted';

/** Hidden canonical control record, separate from the inherited-context boundary. */
export function createSideChatModeMessage(timestamp: number) {
  return {
    role: 'custom' as const,
    customType: SIDECHAT_MODE_CUSTOM_TYPE,
    display: false as const,
    content:
      '<system-reminder>You are in a SideChat. Prefer answering and discussing with minimal file changes. When the user explicitly asks for changes or tool use, follow the current session permissions and normal tool and subagent behavior.</system-reminder>',
    timestamp,
  };
}

export function isSideChatModeMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    Reflect.get(message, 'role') === 'custom' &&
    Reflect.get(message, 'customType') === SIDECHAT_MODE_CUSTOM_TYPE &&
    Reflect.get(message, 'display') === false
  );
}

/** Hidden tail reminder appended once on the first model request after SideChat promotion. */
export function createSideChatPromotedMessage(timestamp: number) {
  return {
    role: 'custom' as const,
    customType: SIDECHAT_PROMOTED_CUSTOM_TYPE,
    display: false as const,
    content:
      '<system-reminder>This conversation is no longer a SideChat. Follow the current session permissions and normal file editing, tool, and subagent behavior.</system-reminder>',
    timestamp,
  };
}

export function isSideChatPromotedMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    Reflect.get(message, 'role') === 'custom' &&
    Reflect.get(message, 'customType') === SIDECHAT_PROMOTED_CUSTOM_TYPE &&
    Reflect.get(message, 'display') === false
  );
}

export function isSideChatControlMessage(message: unknown): boolean {
  return isSideChatModeMessage(message) || isSideChatPromotedMessage(message);
}

export function hasUnclosedSideChatModeInWindow(messages: readonly unknown[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      typeof message === 'object' &&
      message !== null &&
      (Reflect.get(message, 'role') === 'compactionSummary' ||
        Object.hasOwn(message, 'archonCompaction'))
    ) {
      return false;
    }
    if (isSideChatPromotedMessage(message)) return false;
    if (isSideChatModeMessage(message)) return true;
  }
  return false;
}

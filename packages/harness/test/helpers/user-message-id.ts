// Test fixture copied verbatim from local-runtime-v2 `src/service/session-system/shared/user-message-id.ts`; Harness tests must not import the desktop Host.
import { createHash } from 'node:crypto';

import type { UserMessageId } from '../../src/contracts/session.js';

const USER_MESSAGE_ID_PREFIX = 'msg-user-v1-';

export function createUserMessageId(input: {
  readonly sessionId: string;
  readonly messageKey: string;
}): UserMessageId {
  if (!input.sessionId) throw new Error('sessionId is required');
  if (!input.messageKey) throw new Error('messageKey is required');
  const digest = createHash('sha256')
    .update(input.sessionId)
    .update('\0')
    .update(input.messageKey)
    .digest('base64url');
  return `${USER_MESSAGE_ID_PREFIX}${digest}` as UserMessageId;
}

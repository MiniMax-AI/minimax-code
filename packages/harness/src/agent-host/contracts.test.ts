import { describe, expect, it } from 'vitest';

import {
  parseBackgroundTaskDeliveryOrigin,
  parseBackgroundTaskOriginMetadata,
} from './contracts.js';

const ORIGIN = { kind: 'background-task-terminal', taskIds: ['task-1'], observedTerminalCount: 2 };
const REPLY_CHANNEL = {
  platform: 'feishu',
  clientName: 'feishu-main',
  chatId: 'oc_1',
  chatType: 'p2p',
  senderId: 'ou_1',
};

describe('background task delivery origin', () => {
  it('keeps a wake that carries display tasks and an IM reply address a background-task wake', () => {
    expect(
      parseBackgroundTaskDeliveryOrigin({
        ...ORIGIN,
        tasks: [{ taskId: 'task-1', name: 'build', status: 'succeeded' }],
        replyChannel: REPLY_CHANNEL,
      }),
    ).toEqual(ORIGIN);
  });

  it('still refuses unknown fields and the raw metadata parser stays exact', () => {
    expect(parseBackgroundTaskDeliveryOrigin({ ...ORIGIN, extra: true })).toBeUndefined();
    expect(
      parseBackgroundTaskOriginMetadata({ ...ORIGIN, replyChannel: REPLY_CHANNEL }),
    ).toBeUndefined();
  });
});

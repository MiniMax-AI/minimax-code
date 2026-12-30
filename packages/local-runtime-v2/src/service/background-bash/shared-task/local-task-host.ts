import type { RuntimeConversation } from '@mavis/conversation-contract';
import type { LocalTaskRunnerHost } from '../task-host-contracts.js';

export function requireTaskConversation(host: LocalTaskRunnerHost): RuntimeConversation {
  if (!host.runtimeConversation) {
    throw new Error('Local task execution requires the Session V2 RuntimeConversation');
  }
  return host.runtimeConversation;
}

import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import {
  ConversationTurnRejectedError,
  type ConversationIngress,
  type RuntimeConversation,
} from '@mavis/conversation-contract';

const BUNNY_DISABLED_REJECTION = 'policy:bunny-disabled';

/**
 * Pauses the automatic messages Bunny's own owners send into a Bunny session
 * (task reports) while the Bunny beta switch is off. The
 * sender sees an ordinary turn rejection: reports stay held and are delivered
 * after the switch is back on, nothing is dropped from storage. Messages to a
 * task session and user-authored submissions are never gated here.
 */
export function gateBunnyCommunication(
  conversation: RuntimeConversation,
  enabled: () => boolean,
): RuntimeConversation {
  const ingress = conversation.ingress;
  const rejectIfBunnyDisabled = async (input: {
    readonly source?: string;
    readonly sessionId: string;
  }): Promise<void> => {
    if (input.source !== 'communication' || enabled()) return;
    const target = await conversation.query.getSession(input.sessionId);
    if (target && isBunnyAgentName(target.agentName)) {
      throw new ConversationTurnRejectedError(input.sessionId, BUNNY_DISABLED_REJECTION);
    }
  };
  const submit: ConversationIngress['submit'] = async (input) => {
    await rejectIfBunnyDisabled(input);
    return ingress.submit(input);
  };
  const steer: ConversationIngress['steer'] = async (input) => {
    await rejectIfBunnyDisabled(input);
    return ingress.steer(input);
  };
  // Forward every other ingress method untouched, including ones on a class prototype.
  const gated = new Proxy(ingress, {
    get(target, property) {
      if (property === 'submit') return submit;
      if (property === 'steer') return steer;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    query: conversation.query,
    lifecycle: conversation.lifecycle,
    maintenance: conversation.maintenance,
    ...(conversation.taskConcurrency ? { taskConcurrency: conversation.taskConcurrency } : {}),
    ingress: gated,
  };
}

import type { AgentHostTurnOutcome } from '../../runner/contracts.js';

type CommittedReply = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly replyMessageId: string;
};

/** Keep reply identity private until the Host has durably committed the outcome. */
export class CommittedReplyRelay {
  private readonly replies = new WeakMap<AgentHostTurnOutcome, CommittedReply>();
  constructor(private readonly observer: () => ((input: CommittedReply) => void) | undefined) {}

  remember(
    outcome: AgentHostTurnOutcome,
    scope: { readonly sessionId: string; readonly turnId: string },
    replyMessageId: string | undefined,
  ): void {
    if (!this.observer() || outcome.status !== 'completed' || !replyMessageId) return;
    this.replies.set(outcome, { sessionId: scope.sessionId, turnId: scope.turnId, replyMessageId });
  }

  committed(outcome: AgentHostTurnOutcome): void {
    const reply = this.replies.get(outcome);
    this.replies.delete(outcome);
    if (!reply) return;
    try {
      this.observer()?.(reply);
    } catch {
      /* Optional observers cannot fail a committed Turn. */
    }
  }
}

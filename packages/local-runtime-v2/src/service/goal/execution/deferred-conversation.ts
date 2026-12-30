import type { RuntimeConversation } from '@mavis/conversation-contract';

type ConversationPort = Pick<RuntimeConversation, 'query' | 'ingress'>;
type ConversationPart = keyof ConversationPort;

/**
 * The runtime conversation the Goal owner submits through.
 *
 * It exists only once Session Applications are built, but Goal work can start
 * earlier: TurnSystem readiness resumes pending Session deletions, which delete
 * the Session's Goal and cancel its staged kickoff. A call made before binding
 * waits for the binding instead of failing, so that cancellation still reaches
 * the Queue.
 */
export class DeferredGoalConversation {
  private bound: ConversationPort | undefined;
  private closedError: Error | undefined;
  private waiters: Array<{
    readonly resolve: (conversation: ConversationPort) => void;
    readonly reject: (error: Error) => void;
  }> = [];

  readonly port: ConversationPort = {
    query: this.defer('query'),
    ingress: this.defer('ingress'),
  };

  bind(conversation: ConversationPort): void {
    if (this.closedError) return;
    this.bound = conversation;
    for (const waiter of this.takeWaiters()) waiter.resolve(conversation);
  }

  /**
   * The runtime is shutting down, possibly before startup ever bound the
   * conversation: waiting calls fail instead of hanging, and so do later ones.
   */
  close(): void {
    if (this.bound || this.closedError) return;
    const error = new Error('Runtime conversation closed before it was bound');
    this.closedError = error;
    for (const waiter of this.takeWaiters()) waiter.reject(error);
  }

  private takeWaiters() {
    const waiters = this.waiters;
    this.waiters = [];
    return waiters;
  }

  private waitForBinding(): Promise<ConversationPort> {
    if (this.bound) return Promise.resolve(this.bound);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  private defer<K extends ConversationPart>(part: K): ConversationPort[K] {
    const handler: ProxyHandler<object> = {
      get: (_target, member) => {
        if (this.bound) return readMember(this.bound[part], member);
        return async (...args: unknown[]) => {
          const conversation = await this.waitForBinding();
          const method = readMember(conversation[part], member);
          if (typeof method !== 'function') {
            throw new Error(`Runtime conversation ${part}.${String(member)} is unavailable`);
          }
          return method(...args);
        };
      },
    };
    return new Proxy({}, handler) as ConversationPort[K];
  }
}

function readMember(target: object, member: string | symbol): unknown {
  const value: unknown = Reflect.get(target, member);
  return typeof value === 'function' ? value.bind(target) : value;
}

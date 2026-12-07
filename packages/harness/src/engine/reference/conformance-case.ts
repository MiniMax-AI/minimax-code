import type { AgentHostCloseResult, AgentHostSteeringMessage } from '../../agent-host/index.js';

/**
 * One framework-free conformance check. A Host test runner creates a fresh
 * subject per case and reports a rejection as the case failure.
 */
export interface ConformanceCase<TSubject> {
  readonly name: string;
  /**
   * Whether the subject provides the optional capability the case checks;
   * absent means every subject. A runner skips, rather than fails, a case
   * that does not apply.
   */
  readonly appliesTo?: (subject: TSubject) => boolean;
  readonly run: (subject: TSubject) => Promise<void>;
}

export class HarnessConformanceError extends Error {
  override readonly name = 'HarnessConformanceError';
}

/** JSON text of `value` with object keys sorted, so key order never affects equality. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, sortedKeys);
}

/** Structural equality of JSON data; object key order is not part of the contract. */
export function expectSame(actual: unknown, expected: unknown, what: string): void {
  const received = canonicalJson(actual);
  const wanted = canonicalJson(expected);
  if (received !== wanted) {
    throw new HarnessConformanceError(`${what}: expected ${wanted}, received ${received}`);
  }
}

function sortedKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

export function expectTrue(condition: boolean, what: string): void {
  if (!condition) throw new HarnessConformanceError(what);
}

export async function expectRejects(
  operation: () => Promise<unknown>,
  what: string,
): Promise<void> {
  let rejected = false;
  try {
    await operation();
  } catch {
    rejected = true;
  }
  if (!rejected) throw new HarnessConformanceError(`${what}: expected a rejection`);
}

/** Close answers compared by outcome only; `abortReason` is optional diagnostics. */
export function closeOutcome(result: AgentHostCloseResult): {
  readonly closed: boolean;
  readonly reason?: string;
} {
  return result.closed ? { closed: true } : { closed: false, reason: result.reason };
}

export function steeringKeys(messages: readonly AgentHostSteeringMessage[]): readonly string[] {
  return messages.map((message) => message.idempotencyKey);
}

/** Producers whose close semantics differ: user input, terminal input, machine delivery. */
export const CONFORMANCE_PRODUCERS = Object.freeze({
  user: 'composer-steer',
  terminal: 'mcode',
  machine: 'conformance-machine',
});

export function conformanceSteering(
  producer: keyof typeof CONFORMANCE_PRODUCERS,
  key: string,
): AgentHostSteeringMessage {
  return {
    producerId: CONFORMANCE_PRODUCERS[producer],
    idempotencyKey: key,
    message: { text: key },
    genuineUserQueryText: key,
    provenance: { source: 'api', routingFingerprint: `conformance:${key}` },
  };
}

import { describe, expect, it, vi } from 'vitest';

import type { AgentHost } from '@mavis/harness';
import type { TurnFailureProjection, TurnPreparationProjection } from '../contracts.js';
import type { AcceptedAgentTurn, AcceptedCompactionTurn, TurnController } from './contracts.js';
import type { TurnRepository } from '../persistence/contracts.js';
import { THREAD_GOAL_PAUSED_ABORT_REASON } from './queue-pause-on-abort.js';
import {
  createExecutionCoordinator,
  type ExecutionCoordinatorOptions,
} from './execution.coordinator.js';
import { waitFor } from '../../../../test/helpers/time-budget.js';

describe('ExecutionCoordinator cancellation before Host entry', () => {
  it('keeps the accepted Turn in preparation until the pending work finishes', async () => {
    const harness = fixture();
    let release!: () => void;
    let entered!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      beforeHost: async () => {
        entered();
        await barrier;
      },
      request: {
        input: { text: 'handoff' },
        genuineUserQueryText: 'handoff',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
    });
    try {
      await preparing;
      expect(harness.preparation.projectStarted).toHaveBeenCalledOnce();
      expect(harness.host.run).not.toHaveBeenCalled();
      expect(harness.repository.settle).not.toHaveBeenCalled();
    } finally {
      release();
      await started.completion;
    }
    expect(harness.host.run).toHaveBeenCalledOnce();
  });

  it.each(['failure', 'abort'] as const)(
    'does not start preparation when the started projection encounters %s',
    async (outcome) => {
      const harness = fixture();
      const abort = new AbortController();
      harness.preparation.projectStarted.mockImplementation(async () => {
        if (outcome === 'abort') abort.abort('user-stop');
        else throw new Error('state write failed');
      });
      const beforeHost = vi.fn(async () => undefined);
      const started = await harness.coordinator.startTurn({
        turn: { ...agentTurn(), signal: abort.signal },
        beforeHost,
        request: {
          input: { text: 'handoff' },
          genuineUserQueryText: 'handoff',
          provenance: { source: 'api', routingFingerprint: 'api:1' },
        },
      });
      await expect(started.completion).resolves.toMatchObject({
        status: outcome === 'abort' ? 'aborted' : 'failed',
      });
      expect(beforeHost).not.toHaveBeenCalled();
      expect(harness.host.run).not.toHaveBeenCalled();
      expect(harness.failures.project).toHaveBeenCalledOnce();
    },
  );

  it('leaves ordinary Turn start projection to AgentHost', async () => {
    const harness = fixture();
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
    });
    await started.completion;
    expect(harness.preparation.projectStarted).not.toHaveBeenCalled();
    expect(harness.host.run).toHaveBeenCalledOnce();
  });

  it('returns acceptance without waiting for the display barrier, then prepares before Host entry', async () => {
    const harness = fixture();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeHost = vi.fn(async () => undefined);
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      executionStart: barrier,
      beforeHost,
      request: {
        input: { text: 'handoff' },
        genuineUserQueryText: 'handoff',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
    });
    expect(beforeHost).not.toHaveBeenCalled();
    expect(harness.preparation.projectStarted).not.toHaveBeenCalled();
    expect(harness.host.run).not.toHaveBeenCalled();
    release();
    await started.completion;
    expect(beforeHost).toHaveBeenCalledOnce();
    expect(harness.preparation.projectStarted).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      turnSequence: 1,
      eventId: 'turn-1:pre-host-started',
      provenance: { source: 'api' },
    });
    expect(harness.preparation.projectStarted.mock.invocationCallOrder[0]).toBeLessThan(
      beforeHost.mock.invocationCallOrder[0]!,
    );
    expect(beforeHost.mock.invocationCallOrder[0]).toBeLessThan(
      harness.host.run.mock.invocationCallOrder[0]!,
    );
  });

  it.each([false, true])(
    'compensates a prepared failure or cancellation (aborted=%s) and never enters Host',
    async (aborted) => {
      const harness = fixture();
      const controller = new AbortController();
      const failure = new Error('preparation failed');
      const compensate = vi.fn(async () => undefined);
      const started = await harness.coordinator.startTurn({
        turn: { ...agentTurn(), signal: controller.signal },
        compensate,
        beforeHost: async () => {
          if (aborted) controller.abort('user-stop');
          throw failure;
        },
        request: {
          input: { text: 'handoff' },
          genuineUserQueryText: 'handoff',
          provenance: { source: 'api', routingFingerprint: 'api:1' },
        },
      });
      await expect(started.completion).resolves.toMatchObject({
        status: aborted ? 'aborted' : 'failed',
      });
      expect(compensate).toHaveBeenCalledOnce();
      expect(harness.preparation.projectStarted).toHaveBeenCalledOnce();
      expect(harness.preparation.projectStarted.mock.invocationCallOrder[0]).toBeLessThan(
        harness.failures.project.mock.invocationCallOrder[0]!,
      );
      expect(harness.host.run).not.toHaveBeenCalled();
      expect(harness.controller.complete).toHaveBeenCalledOnce();
      expect(harness.repository.settle).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: aborted ? 'aborted' : 'failed' }),
      );
    },
  );
});

describe('ExecutionCoordinator combined preparation', () => {
  it('prepares handoff before accepted input and forwards the capability guard to Host', async () => {
    const guard = vi.fn();
    const beforeStart = vi.fn(async () => guard);
    const harness = fixture({ beforeStart });
    const beforeHost = vi.fn(async () => undefined);
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      beforeHost,
      request: {
        input: { text: 'handoff' },
        genuineUserQueryText: 'handoff',
        provenance: { source: 'api', routingFingerprint: 'api:combined' },
      },
    });
    await expect(started.completion).resolves.toEqual({ status: 'completed' });
    expect(harness.preparation.projectStarted.mock.invocationCallOrder[0]).toBeLessThan(
      beforeHost.mock.invocationCallOrder[0]!,
    );
    expect(beforeHost.mock.invocationCallOrder[0]).toBeLessThan(
      beforeStart.mock.invocationCallOrder[0]!,
    );
    expect(harness.host.run).toHaveBeenCalledWith(
      expect.objectContaining({ beforeCapabilityCapture: guard }),
    );
    expect(beforeStart).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', input: { text: 'handoff' } }),
    );
  });

  it('compensates handoff when subsequent accepted input preparation fails', async () => {
    const failure = new Error('miniapp_mcp_unavailable');
    const harness = fixture({
      beforeStart: async () => {
        throw failure;
      },
    });
    const beforeHost = vi.fn(async () => undefined);
    const compensate = vi.fn(async () => undefined);
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      beforeHost,
      compensate,
      request: {
        input: { text: 'handoff' },
        genuineUserQueryText: 'handoff',
        provenance: { source: 'api', routingFingerprint: 'api:combined-failure' },
      },
    });
    await expect(started.completion).resolves.toEqual({ status: 'failed', error: failure });
    expect(beforeHost).toHaveBeenCalledOnce();
    expect(compensate).toHaveBeenCalledOnce();
    expect(harness.host.run).not.toHaveBeenCalled();
    expect(harness.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({ error: failure }),
    );
  });
});

describe('ExecutionCoordinator accepted input preparation', () => {
  it('prepares accepted input only after delivery and waits before Host capability capture', async () => {
    let deliver!: () => void;
    let finish!: () => void;
    const executionStart = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const beforeCapabilityCapture = vi.fn();
    const beforeStart = vi.fn(async () => {
      await ready;
      return beforeCapabilityCapture;
    });
    const harness = fixture({ beforeStart });
    const turn = agentTurn();
    const request = {
      input: { text: '@weather-board', queuedMessages: [{ text: 'use @calendar-board too' }] },
      genuineUserQueryText: '@weather-board',
      provenance: { source: 'api', routingFingerprint: 'api:prepare' },
    };
    const started = await harness.coordinator.startTurn({ turn, request, executionStart });
    expect(beforeStart).not.toHaveBeenCalled();
    expect(harness.host.run).not.toHaveBeenCalled();
    deliver();
    await waitFor(() => expect(beforeStart).toHaveBeenCalledOnce());
    expect(beforeStart).toHaveBeenCalledWith({
      input: request.input,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      turnSequence: turn.acceptedSequence,
      source: 'api',
      signal: turn.signal,
    });
    expect(harness.host.run).not.toHaveBeenCalled();
    finish();
    await expect(started.completion).resolves.toEqual({ status: 'completed' });
    expect(harness.host.run).toHaveBeenCalledWith({
      lease: turn,
      request,
      beforeCapabilityCapture,
    });
    expect(beforeCapabilityCapture).not.toHaveBeenCalled();
  });

  it('projects preparation failure and never starts the model', async () => {
    const failure = new Error('miniapp_mcp_unavailable');
    const harness = fixture({
      beforeStart: async () => {
        throw failure;
      },
    });
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: '@weather-board' },
        genuineUserQueryText: '@weather-board',
        provenance: { source: 'api', routingFingerprint: 'api:prepare-failure' },
      },
    });
    await expect(started.completion).resolves.toEqual({ status: 'failed', error: failure });
    expect(harness.host.run).not.toHaveBeenCalled();
    expect(harness.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({ error: failure }),
    );
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed' }),
    );
    expect(harness.controller.complete).toHaveBeenCalledOnce();
  });

  it('settles a cancelled waiter promptly without awaiting or accepting shared startup completion', async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const beforeStart = vi.fn(async () => {
      await ready;
    });
    const harness = fixture({ beforeStart });
    const abort = new AbortController();
    const started = await harness.coordinator.startTurn({
      turn: { ...agentTurn(), signal: abort.signal },
      request: {
        input: { text: '@weather-board' },
        genuineUserQueryText: '@weather-board',
        provenance: { source: 'api', routingFingerprint: 'api:prepare-cancel' },
      },
    });
    await waitFor(() => expect(beforeStart).toHaveBeenCalledOnce());
    abort.abort('user_stop');
    await expect(started.completion).resolves.toEqual({ status: 'aborted', reason: 'user_stop' });
    expect(harness.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'aborted' }),
    );
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'aborted' }),
    );
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    finish();
    await ready;
    expect(harness.host.run).not.toHaveBeenCalled();
  });
});

describe('ExecutionCoordinator cancellation settlement', () => {
  it('settles cancellation before Host entry without running any Agent work', async () => {
    const harness = fixture();
    const turn = agentTurn('lifecycle');
    const started = await harness.coordinator.startTurn({
      turn,
      request: {
        input: { text: 'cancelled while claimed' },
        genuineUserQueryText: '',
        provenance: { source: 'task', routingFingerprint: 'task:cancelled' },
      },
    });
    await expect(started.completion).resolves.toEqual({ status: 'aborted', reason: 'lifecycle' });
    expect(harness.host.run).not.toHaveBeenCalled();
    expect(harness.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'aborted', error: 'lifecycle' }),
    );
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'aborted' }),
    );
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    expect(harness.turnSettlement.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'aborted' }),
    );
  });
});

describe('ExecutionCoordinator agent interrupt settlement', () => {
  it('wakes the queue after an agent_interrupt stops the running turn', async () => {
    const harness = fixture();
    const started = await harness.coordinator.startTurn({
      turn: agentTurn('agent_interrupt'),
      request: {
        input: { text: 'stopped by another session' },
        genuineUserQueryText: '',
        provenance: { source: 'task', routingFingerprint: 'task:agent-interrupt' },
      },
    });

    await expect(started.completion).resolves.toEqual({
      status: 'aborted',
      reason: 'agent_interrupt',
    });
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });
});

describe('ExecutionCoordinator Turn ended by force (context reset spec 3.2)', () => {
  it.each([
    ['returns', async () => ({ status: 'completed' as const })],
    [
      'throws',
      async (): Promise<never> => {
        throw new Error('late failure');
      },
    ],
  ])(
    'leaves a force-released Turn that later %s unsettled and the queue asleep',
    async (_, run) => {
      const harness = fixture({
        controller: { complete: vi.fn(), isForceReleased: () => true },
      });
      harness.host.run.mockImplementation(run);
      const started = await harness.coordinator.startTurn({
        turn: agentTurn(),
        request: {
          input: { text: 'stuck' },
          genuineUserQueryText: 'stuck',
          provenance: { source: 'api', routingFingerprint: 'api:1' },
        },
      });

      await expect(started.completion).resolves.toEqual({
        status: 'aborted',
        reason: 'force-released',
      });
      expect(harness.repository.settle).not.toHaveBeenCalled();
      expect(harness.failures.project).not.toHaveBeenCalled();
      expect(harness.turnSettlement.settle).not.toHaveBeenCalled();
      expect(harness.released.publish).not.toHaveBeenCalled();
    },
  );
});

describe('ExecutionCoordinator context reset settlement (context reset spec 3.3, B2)', () => {
  it.each([
    {
      status: 'completed' as const,
      compactionId: 'reset-turn-1',
      messagesBefore: 9,
      messagesAfter: 1,
      tokensBefore: 900,
      tokensAfter: 90,
    },
    { status: 'failed' as const, error: new Error('ENOSPC') },
  ])(
    'wakes the queue once the reset settles, so a wake that waited runs next ($status)',
    async (outcome) => {
      const harness = fixture();
      const order: string[] = [];
      harness.host.compact.mockImplementationOnce(async () => {
        order.push('reset');
        return outcome;
      });
      harness.repository.settle.mockImplementationOnce(async ({ outcome: terminal }) => {
        order.push('settled');
        return { status: 'settled', completedAtMs: 100, outcome: terminal };
      });
      harness.released.publish.mockImplementationOnce(async () => {
        order.push('wake');
      });

      await harness.coordinator.compact({
        lease: compactionTurn(),
        reason: 'bunny_user_reset',
        contextReset: { hadRunningTurn: true, forcedStop: false, requestedAtMs: 1 },
      });

      expect(order).toEqual(['reset', 'settled', 'wake']);
      expect(harness.released.publish).toHaveBeenCalledWith('session-1');
      expect(harness.repository.settle.mock.calls[0]![0].queuePauseCause).toBeUndefined();
    },
  );
});

describe('ExecutionCoordinator admission failure settlement', () => {
  it.each(['projection', 'terminal-write'] as const)(
    'closes pending cancellation before pre-registration %s',
    async (stage) => {
      const harness = fixture();
      const order: string[] = [];
      let unblock: () => void = () => undefined;
      let entered: () => void = () => undefined;
      const blocked = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      harness.onBeginSettlement.mockImplementation(() => {
        order.push('close-admission');
      });
      harness.failures.project.mockImplementation(async () => {
        if (stage === 'projection') {
          order.push('projection');
          entered();
          await blocked;
        }
      });
      harness.repository.settle.mockImplementation(async ({ outcome }) => {
        order.push('terminal-write');
        entered();
        await blocked;
        return { status: 'settled', completedAtMs: 100, outcome };
      });
      const failure = new Error('preparation commit failed');
      try {
        const started = await harness.coordinator.failAdmission({
          admission: admission(),
          error: failure,
        });
        await writing;
        expect(order).toEqual(['close-admission', stage]);
        expect(harness.onBeginSettlement).toHaveBeenCalledOnce();
        expect(harness.onBeginSettlement).toHaveBeenCalledWith('session-1', 'turn-1');
        expect(harness.controller.complete).not.toHaveBeenCalled();
        unblock();
        await expect(started.completion).resolves.toEqual({ status: 'failed', error: failure });
      } finally {
        unblock();
      }
    },
  );
});

describe('ExecutionCoordinator settlement hook for per-turn holds', () => {
  const request = {
    input: { text: '@weather-board' },
    genuineUserQueryText: '@weather-board',
    provenance: { source: 'api', routingFingerprint: 'api:hold' },
  };

  it.each([
    ['completes', {}],
    [
      'is aborted by the user',
      { run: async () => ({ status: 'aborted' as const, reason: 'user_stop' }) },
    ],
    [
      'fails in the Host',
      {
        run: async (): Promise<never> => {
          throw new Error('provider failed');
        },
      },
    ],
  ])('signals settling once when the Turn %s', async (_label, host) => {
    const harness = fixture();
    if ('run' in host) harness.host.run.mockImplementation(host.run);
    const started = await harness.coordinator.startTurn({ turn: agentTurn(), request });
    await started.completion;
    expect(harness.onBeginSettlement).toHaveBeenCalledOnce();
    expect(harness.onBeginSettlement).toHaveBeenCalledWith('session-1', 'turn-1');
  });

  it('signals settling once when dependency preparation fails before the Host runs', async () => {
    const harness = fixture({
      beforeStart: async () => {
        throw new Error('miniapp_capacity_busy');
      },
    });
    const started = await harness.coordinator.startTurn({ turn: agentTurn(), request });
    await expect(started.completion).resolves.toMatchObject({ status: 'failed' });
    expect(harness.host.run).not.toHaveBeenCalled();
    expect(harness.onBeginSettlement).toHaveBeenCalledOnce();
    expect(harness.onBeginSettlement).toHaveBeenCalledWith('session-1', 'turn-1');
  });

  it('signals settling once when the Turn is aborted before its dependencies are ready', async () => {
    const harness = fixture({ beforeStart: async () => undefined });
    const started = await harness.coordinator.startTurn({
      turn: agentTurn('user_stop'),
      request,
    });
    await started.completion;
    expect(harness.host.run).not.toHaveBeenCalled();
    expect(harness.onBeginSettlement).toHaveBeenCalledOnce();
    expect(harness.onBeginSettlement).toHaveBeenCalledWith('session-1', 'turn-1');
  });
});
describe('ExecutionCoordinator ownership boundary', () => {
  it('leaves runtime Session and stream projection exclusively to AgentHost', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'completed' });
    const turn = agentTurn();
    const request = {
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      clientRequestId: 'request-1',
      provenance: { source: 'api', routingFingerprint: 'api:1' },
    };

    const started = await harness.coordinator.startTurn({ turn, request });
    await expect(started.completion).resolves.toEqual({ status: 'completed' });

    expect(harness.host.run).toHaveBeenCalledWith({ lease: turn, request });
    expect(harness.failures.project).not.toHaveBeenCalled();
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'completed' }),
    );
    expect(harness.controller.complete).toHaveBeenCalledOnce();
  });

  it('settles a regular wait-for-user Turn without publishing the Queue release wake', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'completed', waitingForUser: true });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'ask a question' },
        genuineUserQueryText: 'ask a question',
        provenance: { source: 'api', routingFingerprint: 'api:ask-user' },
      },
    });

    await expect(started.completion).resolves.toEqual({
      status: 'completed',
      waitingForUser: true,
    });
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'completed' }),
    );
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    expect(harness.released.publish).not.toHaveBeenCalled();
  });

  const coordinatorCheckFails = async (): Promise<boolean> => {
    throw new Error('agent catalog unavailable');
  };
  it.each([
    ['a coordinator main conversation', async (): Promise<boolean> => true, true],
    ['an ordinary Session', async (): Promise<boolean> => false, false],
    ['a Session whose coordinator check fails', coordinatorCheckFails, false],
  ] as const)(
    'wakes Queue after a wait-for-user Turn only for %s',
    async (_label, wakesQueueWhileWaitingForUser, wakes) => {
      const harness = fixture({ wakesQueueWhileWaitingForUser });
      harness.host.run.mockResolvedValueOnce({ status: 'completed', waitingForUser: true });

      const started = await harness.coordinator.startTurn({
        turn: agentTurn(),
        request: {
          input: { text: 'ask a question' },
          genuineUserQueryText: 'ask a question',
          provenance: { source: 'api', routingFingerprint: 'api:ask-user' },
        },
      });

      await expect(started.completion).resolves.toEqual({
        status: 'completed',
        waitingForUser: true,
      });
      if (wakes) expect(harness.released.publish).toHaveBeenCalledWith('session-1');
      else expect(harness.released.publish).not.toHaveBeenCalled();
    },
  );

  it('releases Queue after a Goal Turn waits for user so its continuation can classify', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'completed', waitingForUser: true });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'continue the active Goal' },
        genuineUserQueryText: '',
        provenance: { source: 'thread-goal', routingFingerprint: 'goal:continuation' },
      },
    });

    await expect(started.completion).resolves.toEqual({
      status: 'completed',
      waitingForUser: true,
    });
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });

  it('retries required product settlement after Turn ownership releases and before Queue wake', async () => {
    const harness = fixture();
    const order: string[] = [];
    harness.controller.complete.mockImplementationOnce(() => {
      order.push('controller-complete');
    });
    harness.turnSettlement.settle
      .mockImplementationOnce(async () => {
        order.push('product-settle-1');
        throw new Error('transient Goal Queue failure');
      })
      .mockImplementationOnce(async () => {
        order.push('product-settle-2');
      });
    harness.released.publish.mockImplementationOnce(async () => {
      order.push('queue-wake');
    });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'continue Goal' },
        genuineUserQueryText: '',
        provenance: { source: 'thread-goal', routingFingerprint: 'goal:required-settlement' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'completed' });
    expect(harness.turnSettlement.settle).toHaveBeenCalledTimes(2);
    expect(harness.turnSettlement.settle).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      status: 'completed',
    });
    expect(order).toEqual([
      'controller-complete',
      'product-settle-1',
      'product-settle-2',
      'queue-wake',
    ]);
    // The retry is still ahead of the first failure, so the product must keep
    // whatever it pinned for this Turn.
    expect(harness.turnSettlement.abandon).not.toHaveBeenCalled();
  });

  it('tells the product to let go of the Turn only once settle retries are exhausted', async () => {
    const harness = fixture();
    const order: string[] = [];
    harness.turnSettlement.settle.mockImplementation(async () => {
      order.push('product-settle');
      throw new Error('Goal Queue unavailable');
    });
    harness.turnSettlement.abandon.mockImplementation(async () => {
      order.push('product-abandon');
    });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'continue Goal' },
        genuineUserQueryText: '',
        provenance: { source: 'thread-goal', routingFingerprint: 'goal:settlement-abandoned' },
      },
    });

    await expect(started.completion).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ message: 'Goal Queue unavailable' }),
    });
    // Nothing will settle this Turn now, so its Turn-scoped state is released
    // instead of being left pinned until the next user Turn or a restart.
    expect(order).toEqual(['product-settle', 'product-settle', 'product-abandon']);
    expect(harness.turnSettlement.abandon).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
  });

  it('keeps the settle failure authoritative when the abandon hook also fails', async () => {
    const harness = fixture();
    harness.turnSettlement.settle.mockRejectedValue(new Error('Goal Queue unavailable'));
    harness.turnSettlement.abandon.mockRejectedValue(new Error('timing release failed'));

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'continue Goal' },
        genuineUserQueryText: '',
        provenance: { source: 'thread-goal', routingFingerprint: 'goal:abandon-failed' },
      },
    });

    await expect(started.completion).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ message: 'Goal Queue unavailable' }),
    });
    expect(harness.released.publish).not.toHaveBeenCalled();
  });

  it('does not wake Queue when required product settlement remains unavailable', async () => {
    const harness = fixture();
    harness.turnSettlement.settle.mockRejectedValue(new Error('Goal Queue unavailable'));

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'continue Goal' },
        genuineUserQueryText: '',
        provenance: { source: 'thread-goal', routingFingerprint: 'goal:settlement-failed' },
      },
    });

    await expect(started.completion).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ message: 'Goal Queue unavailable' }),
    });
    expect(harness.turnSettlement.settle).toHaveBeenCalledTimes(2);
    expect(harness.released.publish).not.toHaveBeenCalled();
  });
});

describe('ExecutionCoordinator Host rejection terminal projection', () => {
  it('projects a rejected Host failure once more before settling, while ownership is held', async () => {
    const harness = fixture();
    const hostError = new Error('host failed before its terminal write');
    harness.host.run.mockRejectedValueOnce(hostError);

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'failed', error: hostError });
    expect(harness.failures.project).toHaveBeenCalledOnce();
    expect(harness.failures.project).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      turnSequence: 1,
      eventId: 'turn-1:post-host-failed',
      error: hostError,
      provenance: { source: 'api' },
    });
    // Admission cancellation closes before this terminal write, and the write
    // lands while the durable lock is still held.
    const closedOrder = harness.onBeginSettlement.mock.invocationCallOrder[0];
    const projectedOrder = harness.failures.project.mock.invocationCallOrder[0];
    const settledOrder = harness.repository.settle.mock.invocationCallOrder[0];
    if (closedOrder === undefined || projectedOrder === undefined || settledOrder === undefined) {
      throw new Error('expected settlement calls');
    }
    expect(closedOrder).toBeLessThan(projectedOrder);
    expect(projectedOrder).toBeLessThan(settledOrder);
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed' }),
    );
    expect(harness.released.publish).not.toHaveBeenCalled();
  });

  it('keeps a resolved Host failure to the Host terminal it already projected', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'failed', error: new Error('model failed') });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:host-failed' },
      },
    });

    await expect(started.completion).resolves.toMatchObject({ status: 'failed' });
    expect(harness.failures.project).not.toHaveBeenCalled();
  });

  it('keeps the outcome when the post-Host projection is rejected by an existing terminal', async () => {
    const logger = { warn: vi.fn(), debug: vi.fn() };
    const harness = fixture({ logger });
    const hostError = new Error('host failed after terminal projection');
    harness.host.run.mockRejectedValueOnce(hostError);
    harness.failures.project.mockRejectedValueOnce(
      new Error('Session Agent state projection rejected: conflict'),
    );

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:host-terminal-exists' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'failed', error: hostError });
    expect(harness.failures.project).toHaveBeenCalledOnce();
    expect(harness.repository.settle).toHaveBeenCalledOnce();
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: 'session-1',
        turn_id: 'turn-1',
        error: 'Session Agent state projection rejected: conflict',
      }),
      expect.any(String),
    );
  });
});

describe('ExecutionCoordinator failure settlement boundary', () => {
  it('projects and settles an admitted failure that occurs before AgentHost starts', async () => {
    const harness = fixture();
    harness.failures.project.mockRejectedValueOnce(new Error('projection transient'));
    harness.repository.settle.mockRejectedValueOnce(new Error('settle transient'));
    const failed = await harness.coordinator.failTurn({
      turn: agentTurn(),
      error: new Error('ingress acceptance failed'),
    });

    await expect(failed.completion).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ message: 'ingress acceptance failed' }),
    });
    expect(harness.failures.project).toHaveBeenCalledTimes(2);
    expect(harness.repository.settle).toHaveBeenCalledTimes(2);
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });

  it('treats a rejected execution-start handoff as a pre-Host failure', async () => {
    const harness = fixture();
    const error = new Error('message acceptance failed');

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
      executionStart: Promise.reject(error),
    });

    await expect(started.completion).resolves.toMatchObject({
      status: 'failed',
      error,
    });
    expect(harness.host.run).not.toHaveBeenCalled();
    expect(harness.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        error,
      }),
    );
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed' }),
    );
    expect(harness.controller.complete).toHaveBeenCalledOnce();
  });

  it('projects a failed admission without inventing an in-process controller lease', async () => {
    const harness = fixture();

    const failed = await harness.coordinator.failAdmission({
      admission: admission(),
      error: new Error('registration failed'),
    });

    await expect(failed.completion).resolves.toMatchObject({ status: 'failed' });
    expect(harness.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        turnSequence: 1,
      }),
    );
    expect(harness.controller.complete).not.toHaveBeenCalled();
    expect(harness.turnSettlement.settle).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      status: 'failed',
    });
  });

  it('does not wake Queue after durable settlement loses ownership', async () => {
    const harness = fixture();
    harness.repository.settle.mockResolvedValue({ status: 'stale-owner' });
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
    });

    await expect(started.completion).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ message: expect.stringContaining('lost ownership') }),
    });
    expect(harness.released.publish).not.toHaveBeenCalled();
  });
});

describe('ExecutionCoordinator release sequencing', () => {
  it('releases controller ownership before publishing the Queue wake', async () => {
    const order: string[] = [];
    const harness = fixture();
    harness.repository.settle.mockImplementationOnce(async ({ outcome }) => {
      order.push('repository.settle');
      return { status: 'settled', completedAtMs: 123, outcome };
    });
    harness.controller.complete.mockImplementationOnce(() => {
      order.push('controller.complete');
    });
    harness.released.publish.mockImplementationOnce(async () => {
      order.push('queue.wake');
    });
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'completed' });
    expect(order).toEqual(['repository.settle', 'controller.complete', 'queue.wake']);
  });

  it('settles manual compaction without duplicating AgentHost lifecycle frames', async () => {
    const harness = fixture();
    const lease = compactionTurn();

    await expect(harness.coordinator.compact({ lease, reason: 'manual' })).resolves.toEqual({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    });

    expect(harness.host.compact).toHaveBeenCalledWith({ lease, reason: 'manual' });
    expect(harness.failures.project).not.toHaveBeenCalled();
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'completed' }),
    );
  });
});

describe('ExecutionCoordinator durable Queue pause terminal policy', () => {
  it('commits a final Foreground Turn failure and QueuePaused through one repository settlement', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'failed', error: new Error('model failed') });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:failure' },
      },
    });
    await expect(started.completion).resolves.toMatchObject({ status: 'failed' });

    expect(harness.repository.settle).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      leaseId: 'lease-1',
      outcome: 'failed',
      queuePauseCause: 'turn-final-failure',
    });
  });

  it('pauses both pre-Host and accepted-admission final failures', async () => {
    const harness = fixture();

    const preHost = await harness.coordinator.failTurn({
      turn: agentTurn(),
      error: new Error('pre-host failed'),
    });
    await preHost.completion;
    const failedAdmission = await harness.coordinator.failAdmission({
      admission: admission(),
      error: new Error('controller registration failed'),
    });
    await failedAdmission.completion;

    expect(harness.repository.settle).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ queuePauseCause: 'turn-final-failure' }),
    );
    expect(harness.repository.settle).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ queuePauseCause: 'turn-final-failure' }),
    );
  });

  // Leaving the conversation still stops the live Turn and must pause like Stop.
  it.each(['user_stop', 'session_leave'])(
    'pauses an aborted product Turn for a normalized %s controller signal',
    async (reason) => {
      const harness = fixture();
      harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'runner stopped' });

      const started = await harness.coordinator.startTurn({
        turn: agentTurn(reason),
        request: {
          input: { text: 'hello' },
          genuineUserQueryText: 'hello',
          provenance: { source: 'api', routingFingerprint: `api:${reason}` },
        },
      });
      await started.completion;

      expect(harness.repository.settle).toHaveBeenCalledWith(
        expect.objectContaining({ queuePauseCause: 'user-stop' }),
      );
    },
  );

  it('wakes the Queue without pausing it after a Goal pause stops the Goal Turn', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'runner stopped' });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(THREAD_GOAL_PAUSED_ABORT_REASON),
      request: {
        input: { text: 'continue the goal' },
        genuineUserQueryText: 'continue the goal',
        provenance: { source: 'thread-goal', routingFingerprint: 'thread-goal:paused' },
      },
    });
    await started.completion;

    // Ordinary messages queued behind the Goal Turn run as normal conversation.
    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.not.objectContaining({ queuePauseCause: expect.anything() }),
    );
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });

  it.each(['user_stop', 'immediate_send', 'lifecycle'])(
    'leaves the Queue wake to its owner after a %s abort',
    async (reason) => {
      const harness = fixture();
      harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'runner stopped' });

      const started = await harness.coordinator.startTurn({
        turn: agentTurn(reason),
        request: {
          input: { text: 'hello' },
          genuineUserQueryText: 'hello',
          provenance: { source: 'api', routingFingerprint: `api:${reason}:wake` },
        },
      });
      await started.completion;

      expect(harness.released.publish).not.toHaveBeenCalled();
    },
  );

  it('passes abortedAtMs as queuePauseCutoffAtMs and wakes the Queue when post-stop items arrived without pausing', async () => {
    const harness = fixture();
    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'user_stop' });
    harness.repository.settle.mockResolvedValueOnce({
      status: 'settled',
      completedAtMs: 120,
      outcome: 'aborted',
      wakeQueue: true,
    });

    const started = await harness.coordinator.startTurn({
      turn: { ...agentTurn('user_stop'), abortedAtMs: 85 },
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:user_stop:post-cutoff-wake' },
      },
    });
    await started.completion;

    expect(harness.repository.settle).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'aborted',
        queuePauseCause: 'user-stop',
        queuePauseCutoffAtMs: 85,
      }),
    );
    expect(harness.released.publish).toHaveBeenCalledWith('session-1');
  });

  it('does not pause natural completion, non-user abort, or failed compaction', async () => {
    const harness = fixture();

    const completed = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:completed' },
      },
    });
    await completed.completion;

    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'runner stopped' });
    const aborted = await harness.coordinator.startTurn({
      turn: agentTurn('immediate_send'),
      request: {
        input: { text: 'hello again' },
        genuineUserQueryText: 'hello again',
        provenance: { source: 'api', routingFingerprint: 'api:immediate-send' },
      },
    });
    await aborted.completion;

    harness.host.compact.mockResolvedValueOnce({ status: 'failed', error: new Error('compact') });
    await harness.coordinator.compact({ lease: compactionTurn(), reason: 'manual' });

    expect(harness.repository.settle.mock.calls.map(([input]) => input.queuePauseCause)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('ExecutionCoordinator settlement persistence failure', () => {
  it('releases in-process ownership without waking the Queue when terminal settlement cannot be persisted', async () => {
    const order: string[] = [];
    const logger = {
      warn: vi.fn(),
      error: vi.fn(() => {
        order.push('log');
      }),
    };
    const harness = fixture({ logger });
    const diskFull = new Error('database or disk is full');
    harness.host.run.mockResolvedValueOnce({ status: 'failed', error: new Error('model failed') });
    harness.repository.settle.mockRejectedValueOnce(diskFull).mockRejectedValueOnce(diskFull);
    harness.controller.complete.mockImplementationOnce(() => {
      order.push('controller.complete');
    });
    harness.turnSettlement.abandon.mockImplementationOnce(async () => {
      order.push('product-abandon');
    });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:pause-failure' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'failed', error: diskFull });
    expect(harness.repository.settle).toHaveBeenCalledTimes(2);
    // The next admission recovers the durable lock; only the in-process owner
    // is released here, and the product Turn is abandoned instead of settled.
    expect(order).toEqual(['controller.complete', 'log', 'product-abandon']);
    expect(harness.turnSettlement.abandon).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    expect(harness.turnSettlement.settle).not.toHaveBeenCalled();
    expect(harness.released.publish).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: 'session-1',
        turn_id: 'turn-1',
        owner_released: true,
        error: 'database or disk is full',
      }),
      expect.any(String),
    );
  });

  it('keeps the outcome and still releases when the failure log throws', async () => {
    const logger = {
      warn: vi.fn(() => {
        throw new Error('log sink down');
      }),
    };
    const harness = fixture({ logger });
    const diskFull = new Error('database or disk is full');
    harness.repository.settle.mockRejectedValue(diskFull);

    const compacted = await harness.coordinator.compact({
      lease: compactionTurn(),
      reason: 'manual',
    });

    expect(compacted).toEqual({ status: 'failed', error: diskFull });
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    // Compaction owns no product Turn state.
    expect(harness.turnSettlement.abandon).not.toHaveBeenCalled();
  });

  it.each([
    ['reports unpersisted steering', () => true],
    [
      'cannot tell',
      () => {
        throw new Error('steering probe failed');
      },
    ],
  ])('keeps the in-process owner when the steering probe %s', async (_case, hasPendingForTurn) => {
    const steeringTeardown = {
      commitDiscardedBeforeRelease: vi.fn(async () => undefined),
      hasPendingForTurn: vi.fn(hasPendingForTurn),
    };
    const harness = fixture({ steeringTeardown });
    const diskFull = new Error('database or disk is full');
    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'user_stop' });
    harness.repository.settle.mockRejectedValue(diskFull);

    const started = await harness.coordinator.startTurn({
      turn: agentTurn('user_stop'),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:steering-pending' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'failed', error: diskFull });
    expect(steeringTeardown.hasPendingForTurn).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    expect(harness.controller.complete).not.toHaveBeenCalled();
    expect(harness.turnSettlement.abandon).not.toHaveBeenCalled();
    expect(harness.released.publish).not.toHaveBeenCalled();
  });

  it('releases the owner when the steering probe reports nothing pending', async () => {
    const steeringTeardown = {
      commitDiscardedBeforeRelease: vi.fn(async () => undefined),
      hasPendingForTurn: vi.fn(() => false),
    };
    const harness = fixture({ steeringTeardown });
    harness.repository.settle.mockRejectedValue(new Error('database or disk is full'));

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:steering-durable' },
      },
    });

    await expect(started.completion).resolves.toMatchObject({ status: 'failed' });
    expect(harness.controller.complete).toHaveBeenCalledOnce();
    expect(harness.turnSettlement.abandon).toHaveBeenCalledOnce();
  });
});

describe('ExecutionCoordinator steering teardown pre-release commit', () => {
  it('commits fallen steering after the Host outcome and before the terminal settlement', async () => {
    const order: string[] = [];
    const steeringTeardown = {
      commitDiscardedBeforeRelease: vi.fn(async (_input: { sessionId: string; turnId: string }) => {
        order.push('steering-teardown');
      }),
    };
    const harness = fixture({ steeringTeardown });
    harness.repository.settle.mockImplementationOnce(async ({ outcome }) => {
      order.push('repository.settle');
      return { status: 'settled' as const, completedAtMs: 100, outcome };
    });
    harness.controller.complete.mockImplementationOnce(() => {
      order.push('controller.complete');
    });
    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'user_stop' });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:steer-teardown' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'aborted', reason: 'user_stop' });
    expect(steeringTeardown.commitDiscardedBeforeRelease).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
    });
    // The commit lands after the Host outcome (assistant tail reconciled) and
    // before the terminal settlement, keeping settle→complete adjacent so no
    // concurrent admission can slip between the repository gate and the
    // controller registration while still preceding the release.
    expect(order).toEqual(['steering-teardown', 'repository.settle', 'controller.complete']);
  });

  it('still releases the Turn when the pre-release commit misbehaves', async () => {
    const steeringTeardown = {
      commitDiscardedBeforeRelease: vi.fn(async () => {
        throw new Error('sink exploded');
      }),
    };
    const harness = fixture({ steeringTeardown });
    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'user_stop' });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:steer-teardown-throw' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'aborted', reason: 'user_stop' });
    expect(harness.controller.complete).toHaveBeenCalledOnce();
  });
});

describe('ExecutionCoordinator durable settlement observer', () => {
  it('observes an aborted Turn after exact settlement even when normal queue release is skipped', async () => {
    const afterSettlement = vi.fn(async () => undefined);
    const harness = fixture({ afterSettlement });
    harness.host.run.mockResolvedValueOnce({ status: 'aborted', reason: 'user_stop' });

    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'stop' },
        genuineUserQueryText: 'stop',
        provenance: { source: 'api', routingFingerprint: 'api:aborted-settlement-observer' },
      },
    });

    await expect(started.completion).resolves.toEqual({ status: 'aborted', reason: 'user_stop' });
    expect(afterSettlement).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      outcome: 'aborted',
    });
    expect(harness.released.publish).not.toHaveBeenCalled();
    const settledOrder = harness.repository.settle.mock.invocationCallOrder[0];
    const observedOrder = afterSettlement.mock.invocationCallOrder[0];
    if (settledOrder === undefined || observedOrder === undefined) {
      throw new Error('expected settlement observer calls');
    }
    expect(settledOrder).toBeLessThan(observedOrder);
  });
});

describe('ExecutionCoordinator force-released Turn settlement', () => {
  it('notifies onBeginSettlement when a force-released Turn unwinds from Host execution', async () => {
    const isForceReleased = vi.fn(() => true);
    const harness = fixture({
      controller: {
        complete: vi.fn(),
        isForceReleased,
      },
    });
    const started = await harness.coordinator.startTurn({
      turn: agentTurn(),
      request: {
        input: { text: 'stuck' },
        genuineUserQueryText: 'stuck',
        provenance: { source: 'api', routingFingerprint: 'api:force-released' },
      },
    });

    await expect(started.completion).resolves.toEqual({
      status: 'aborted',
      reason: 'force-released',
    });
    expect(harness.onBeginSettlement).toHaveBeenCalledWith('session-1', 'turn-1');
    expect(harness.repository.settle).not.toHaveBeenCalled();
  });
});

function fixture(overrides: Partial<ExecutionCoordinatorOptions> = {}) {
  const host = {
    run: vi.fn<AgentHost['run']>(async () => ({ status: 'completed' })),
    compact: vi.fn<AgentHost['compact']>(async () => ({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    })),
  };
  const repository = {
    settle: vi.fn<TurnRepository['settle']>(async ({ outcome }) => ({
      status: 'settled' as const,
      completedAtMs: 100,
      outcome,
    })),
  };
  const controller = {
    complete: vi.fn<TurnController['complete']>(),
  };
  const failures = {
    project: vi.fn<TurnFailureProjection['project']>(async () => undefined),
  };
  const preparation = {
    projectStarted: vi.fn<TurnPreparationProjection['projectStarted']>(async () => undefined),
  };
  const released = { publish: vi.fn(async () => undefined) };
  const turnSettlement = {
    settle: vi.fn(async () => undefined),
    abandon: vi.fn(async () => undefined),
  };
  const onBeginSettlement = vi.fn();
  const options: ExecutionCoordinatorOptions = {
    onBeginSettlement,
    host,
    repository,
    controller,
    preparation,
    failures,
    released,
    turnSettlement,
    ...overrides,
  };
  return {
    onBeginSettlement,
    host,
    repository,
    controller,
    failures,
    released,
    turnSettlement,
    coordinator: createExecutionCoordinator(options),
    preparation,
  };
}

function admission() {
  return {
    sessionId: 'session-1',
    turnId: 'turn-1',
    leaseId: 'lease-1',
    acceptedSequence: 1,
    acceptedAtMs: 50,
    busyReason: 'turn' as const,
    foreground: true as const,
  };
}

function agentTurn(abortReason?: string): AcceptedAgentTurn {
  const controller = new AbortController();
  if (abortReason) controller.abort(abortReason);
  return {
    ...admission(),
    signal: controller.signal,
  };
}

function compactionTurn(): AcceptedCompactionTurn {
  const turn = agentTurn();
  return {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    leaseId: turn.leaseId,
    acceptedSequence: turn.acceptedSequence,
    acceptedAtMs: turn.acceptedAtMs,
    busyReason: 'compaction',
    signal: turn.signal,
  };
}

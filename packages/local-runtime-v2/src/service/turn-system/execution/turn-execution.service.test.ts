import { describe, expect, it, vi } from 'vitest';

import type { AgentHostTurnOutcome } from '@mavis/harness';
import type { TurnSubmissionPreparation, UserStopCascadeRun } from '../contracts.js';
import { createSessionOperationGate } from '../lifecycle/session-operation-gate.js';
import { digestTurnInput } from './turn-input-identity.js';
import type { TurnRepository } from '../persistence/contracts.js';
import type { ExecutionCoordinator, TurnController } from './contracts.js';
import { createTurnController } from './turn-controller/turn.controller.js';
import { CONTEXT_RESET_ABORT_REASON } from './context-reset/forced-stop.js';
import { BUNNY_CONTEXT_RESET_REASON } from './context-reset/requests.js';
import {
  createTurnExecutionService,
  type TurnExecutionServiceOptions,
} from './turn-execution.service.js';
import { waitFor } from '../../../../test/helpers/time-budget.js';

describe('TurnExecutionService', () => {
  it('defers new Turn work after process draining closes admission', async () => {
    const fixture = harness();
    fixture.controller.tryEnterAdmission.mockReturnValueOnce(undefined);

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:draining' },
      }),
    ).resolves.toEqual({
      accepted: false,
      reason: 'policy:runtime:draining',
      queueDisposition: 'defer',
    });
    expect(fixture.repository.admit).not.toHaveBeenCalled();
  });

  const handoff = {
    sessionId: 'session-1',
    requestedTurnId: 'handoff-turn',
    input: { text: 'continue in cloud' },
    genuineUserQueryText: 'continue in cloud',
    provenance: { source: 'api' as const, routingFingerprint: 'api:handoff' },
    clientIntent: 'cloud-handoff',
  };

  it('stops before handoff preparation, fences competitors and preserves queue pause', async () => {
    const fixture = harness();
    const abortStarted = deferred();
    const release = deferred();
    fixture.controller.activeTurnId.mockReturnValue('old-turn');
    fixture.controller.abort.mockImplementationOnce(async () => {
      abortStarted.resolve();
      await release.promise;
      fixture.controller.activeTurnId.mockReturnValue(undefined);
      return { status: 'aborted', turnId: 'old-turn' };
    });
    const result = fixture.service.submit(handoff);
    await abortStarted.promise;
    expect(fixture.preparation.prepare).not.toHaveBeenCalled();
    expect(fixture.controller.abort).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'old-turn',
      reason: 'immediate_send',
    });
    await expect(
      fixture.service.submit({ ...handoff, clientIntent: undefined }),
    ).resolves.toMatchObject({ accepted: false });
    await expect(fixture.service.submit(handoff)).resolves.toMatchObject({
      accepted: false,
      reason: 'session-mutating',
    });
    release.resolve();
    await expect(result).resolves.toMatchObject({ accepted: true });
    expect(fixture.preparation.prepare).toHaveBeenCalledOnce();
    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({ bypassPriorityFence: true }),
    );
    expect(fixture.repository.admit.mock.calls[0]![0]).not.toHaveProperty('consumeQueuePause');
    expect(fixture.repository.admit.mock.calls[0]![0]).not.toHaveProperty('bypassSessionMutation');
    expect(fixture.operations.isExclusiveActive('session-1')).toBe(false);
    expect(fixture.onInterruptSendReleased).toHaveBeenCalledWith('session-1');
  });

  it('does not prepare or admit after an abort timeout and releases the gate', async () => {
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue('old-turn');
    fixture.controller.abort.mockResolvedValue({ status: 'abort-timeout', turnId: 'old-turn' });
    await expect(fixture.service.submit(handoff)).resolves.toMatchObject({
      accepted: false,
      reason: 'policy:cloud-handoff:interrupt-timeout',
    });
    expect(fixture.preparation.prepare).not.toHaveBeenCalled();
    expect(fixture.repository.admit).not.toHaveBeenCalled();
    expect(fixture.operations.isExclusiveActive('session-1')).toBe(false);
  });

  it('bounds the wait for an already entered submission without starting handoff late', async () => {
    vi.useFakeTimers();
    const fixture = harness();
    const entered = fixture.operations.tryEnter('session-1')!;
    try {
      const sending = fixture.service.submit(handoff);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(sending).resolves.toMatchObject({
        accepted: false,
        reason: 'policy:cloud-handoff:interrupt-timeout',
      });
      expect(fixture.operations.isExclusiveActive('session-1')).toBe(false);
      entered.release();
      await Promise.resolve();
      expect(fixture.preparation.prepare).not.toHaveBeenCalled();
      expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      entered.release();
      vi.useRealTimers();
    }
  });

  it('recognizes a replay before aborting an already running Turn', async () => {
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue('handoff-turn');
    fixture.repository.findReceipt.mockResolvedValue({
      sessionId: 'session-1',
      turnId: 'handoff-turn',
      acceptedSequence: 1,
      inputDigest: digestTurnInput(handoff.input, handoff.clientIntent),
    });
    await expect(fixture.service.submit(handoff)).resolves.toEqual({
      accepted: false,
      reason: 'duplicate',
      turnId: 'handoff-turn',
    });
    expect(fixture.controller.abort).not.toHaveBeenCalled();
    expect(fixture.preparation.prepare).not.toHaveBeenCalled();
  });

  it('drains already entered work before observing which Turn to stop', async () => {
    const fixture = harness();
    const entered = fixture.operations.tryEnter('session-1')!;
    const result = fixture.service.submit(handoff);
    await waitFor(() => expect(fixture.operations.isExclusiveActive('session-1')).toBe(true));
    expect(fixture.controller.abort).not.toHaveBeenCalled();
    fixture.controller.activeTurnId.mockReturnValue('late-registration');
    fixture.controller.abort.mockImplementationOnce(async () => {
      fixture.controller.activeTurnId.mockReturnValue(undefined);
      return { status: 'aborted', turnId: 'late-registration' };
    });
    entered.release();
    await expect(result).resolves.toMatchObject({ accepted: true });
    expect(fixture.controller.abort).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'late-registration' }),
    );
  });

  it('releases and wakes the queue after handoff preparation fails', async () => {
    const fixture = harness();
    fixture.preparation.prepare.mockRejectedValueOnce(new Error('preflight failed'));
    await expect(fixture.service.submit(handoff)).rejects.toThrow('preflight failed');
    expect(fixture.operations.isExclusiveActive('session-1')).toBe(false);
    expect(fixture.onInterruptSendReleased).toHaveBeenCalledOnce();
    await expect(
      fixture.service.submit({ ...handoff, clientIntent: undefined }),
    ).resolves.toMatchObject({ accepted: true });
  });
});

describe('TurnExecutionService ordinary admission', () => {
  it('marks user-authored main-conversation work as Foreground Turn admission', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      provenance: { source: 'api', routingFingerprint: 'api:foreground' },
    });

    expect(fixture.repository.admit).toHaveBeenLastCalledWith(
      expect.objectContaining({ foreground: true, consumeQueuePause: true }),
    );
  });

  it('keeps an ordinary retry message on FIFO while consuming QueuePaused as new Foreground work', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'retry the failed message' },
      genuineUserQueryText: 'retry the failed message',
      provenance: { source: 'api', routingFingerprint: 'api:retry-message' },
      clientIntent: 'retry-message',
    });

    expect(fixture.repository.admit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientIntent: 'retry-message',
        foreground: true,
        consumeQueuePause: true,
        priority: { kind: 'fifo', candidateCreatedAtMs: 1 },
      }),
    );
  });

  it('keeps a retry continuation Foreground without consuming QueuePaused', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'continue the current logical Turn' },
      genuineUserQueryText: '',
      provenance: { source: 'api', routingFingerprint: 'api:retry-continuation' },
      clientIntent: 'retry-continuation',
      admissionPriority: { kind: 'retry-continuation' },
    });

    const admission = fixture.repository.admit.mock.calls.at(-1)?.[0];
    expect(admission).toMatchObject({
      clientIntent: 'retry-continuation',
      foreground: true,
      priority: { kind: 'retry-continuation' },
    });
    expect(admission).not.toHaveProperty('consumeQueuePause');
  });

  it('treats native Turn continuation as Foreground and consumes QueuePaused', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '' },
      genuineUserQueryText: '',
      provenance: {
        source: 'turn-continuation',
        routingFingerprint: 'turn-continuation:session-1',
      },
      clientIntent: 'turn-continuation',
      admissionPriority: { kind: 'turn-continuation' },
      executionMode: 'continuation',
    });

    expect(fixture.repository.admit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientIntent: 'turn-continuation',
        foreground: true,
        consumeQueuePause: true,
        priority: { kind: 'turn-continuation' },
      }),
    );
  });

  it.each(['paused-queue-keep', 'paused-queue-clear'] as const)(
    'admits %s ahead of older Queue work instead of blocking the foreground send',
    async (clientIntent) => {
      const fixture = harness();
      fixture.repository.admit.mockImplementation(async (input) =>
        input.priority.kind === 'fifo'
          ? { status: 'rejected', reason: 'priority-blocked' }
          : {
              status: 'accepted',
              leaseId: 'lease-1',
              acceptedSequence: 1,
              acceptedAtMs: 100,
            },
      );

      await expect(
        fixture.service.submit({
          sessionId: 'session-1',
          input: { text: 'new foreground message' },
          genuineUserQueryText: 'new foreground message',
          provenance: { source: 'api', routingFingerprint: `api:${clientIntent}` },
          clientIntent,
        }),
      ).resolves.toMatchObject({ accepted: true });
      expect(fixture.repository.admit).toHaveBeenCalledWith(
        expect.objectContaining({
          clientIntent,
          foreground: true,
          consumeQueuePause: true,
          priority: { kind: 'paused-queue-send' },
        }),
      );
    },
  );

  it('excludes Questionnaire and autonomous Queue work from Foreground Turn admission', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '<questionnaire-response />' },
      genuineUserQueryText: '',
      provenance: { source: 'questionnaire', routingFingerprint: 'questionnaire:excluded' },
      admissionPriority: { kind: 'user-input-resume' },
      resume: { kind: 'questionnaire', requestId: 'request-1' },
    });
    expect(fixture.repository.admit.mock.calls.at(-1)?.[0]).not.toHaveProperty('foreground');

    for (const source of ['thread-goal', 'background-task', 'task'] as const) {
      await fixture.service.submit({
        sessionId: 'session-1',
        input: { text: `automatic ${source}` },
        genuineUserQueryText: '',
        clientIntent: 'paused-queue-keep',
        ingress: {
          claimId: `claim-${source}`,
          itemId: `item-${source}`,
          provenance: { source, routingFingerprint: `${source}:excluded` },
        },
        queueSelection: 'fifo',
        candidateCreatedAtMs: 1,
      });
      expect(fixture.repository.admit.mock.calls.at(-1)?.[0]).not.toHaveProperty('foreground');
    }
  });

  it('marks only genuine user messages for first-turn Memory locking', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      provenance: { source: 'api', routingFingerprint: 'api:text' },
    });
    expect(fixture.repository.admit).toHaveBeenLastCalledWith(
      expect.objectContaining({ genuineUserMessage: true }),
    );

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '', attachments: [{ assetId: 'attachment-1' }] },
      genuineUserQueryText: '',
      provenance: { source: 'api', routingFingerprint: 'api:attachment' },
    });
    expect(fixture.repository.admit).toHaveBeenLastCalledWith(
      expect.objectContaining({ genuineUserMessage: true }),
    );

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'scheduled' },
      genuineUserQueryText: '',
      provenance: { source: 'cron', routingFingerprint: 'cron:1' },
    });
    expect(fixture.repository.admit.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      'genuineUserMessage',
    );
  });
});

describe('TurnExecutionService durable activation', () => {
  it('owns only durable admission, register, and AgentHost coordination', async () => {
    const fixture = harness();
    const inputSafetyDecision = {
      inputDigest: `sha256:${'c'.repeat(64)}`,
      outcome: 'approved' as const,
    };
    const outputContract = { type: 'json_schema' as const, schema: { type: 'object' } };

    const result = await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'hello' },
      outputContract,
      executionDeadlineAtMs: 10_000,
      genuineUserQueryText: 'hello',
      inputSafetyDecision,
      requiresInputReview: true,
      provenance: { source: 'api', routingFingerprint: 'api:1' },
      requestedTurnId: 'turn-1',
      clientIntent: 'plan-entry',
    });

    expect(result).toMatchObject({ accepted: true, turnId: 'turn-1', acceptedAtMs: 100 });
    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        busyReason: 'turn',
        inputDigest: expect.stringMatching(/^sha256:/),
        clientIntent: 'plan-entry',
      }),
    );
    expect(fixture.controller.register).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        acceptedAtMs: 100,
      }),
    );
    expect(fixture.coordinator.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          input: { text: 'hello' },
          outputContract,
          executionDeadlineAtMs: 10_000,
          genuineUserQueryText: 'hello',
          inputSafetyDecision,
          requiresInputReview: true,
          provenance: { source: 'api', routingFingerprint: 'api:1' },
          clientIntent: 'plan-entry',
        },
      }),
    );
  });

  it('passes an application start fence to the coordinator', async () => {
    const fixture = harness();
    const release = deferred();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      provenance: { source: 'api', routingFingerprint: 'api:1' },
      executionStart: release.promise,
    });

    expect(fixture.coordinator.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({ executionStart: release.promise }),
    );
    release.resolve();
  });

  it('passes explicit user-input resume priority into durable admission', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '<questionnaire-response />' },
      genuineUserQueryText: '',
      provenance: { source: 'questionnaire', routingFingerprint: 'questionnaire:1' },
      clientRequestId: 'user-input-resume:questionnaire:request-1',
      admissionPriority: { kind: 'user-input-resume' },
      resume: {
        kind: 'questionnaire',
        requestId: 'request-1',
        owner: { kind: 'thread-goal', goalId: 'goal-1' },
      },
    });

    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        clientRequestId: 'user-input-resume:questionnaire:request-1',
        priority: { kind: 'user-input-resume' },
        userInputResume: {
          kind: 'questionnaire',
          requestId: 'request-1',
          owner: { kind: 'thread-goal', goalId: 'goal-1' },
        },
      }),
    );
    expect(fixture.preparation.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        userInputResume: {
          kind: 'questionnaire',
          requestId: 'request-1',
          owner: { kind: 'thread-goal', goalId: 'goal-1' },
        },
      }),
    );
  });

  it('returns durable admission rejections without registering or starting a Host', async () => {
    const fixture = harness();
    fixture.repository.admit.mockResolvedValue({ status: 'rejected', reason: 'active-turn' });

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'cron' },
        genuineUserQueryText: '',
        provenance: { source: 'cron', routingFingerprint: 'cron:1' },
      }),
    ).resolves.toEqual({ accepted: false, reason: 'active-turn' });
    expect(fixture.controller.register).not.toHaveBeenCalled();
    expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
  });
});

describe('TurnExecutionService pre-delivery activation', () => {
  it('runs preDelivery after admission, then revokes a failed admission before controller execution', async () => {
    const fixture = harness();
    const events: string[] = [];
    const snapshotFailure = new Error('initial snapshot failed');
    fixture.sessionPreparation.projectStarted.mockImplementation(async () => {
      events.push('started');
    });
    fixture.failures.project.mockImplementation(async () => {
      events.push('failed');
    });
    fixture.repository.admit.mockImplementation(async () => {
      events.push('admit');
      return { status: 'accepted', leaseId: 'lease-1', acceptedSequence: 1, acceptedAtMs: 100 };
    });

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
        preDelivery: {
          accept: async () => {
            events.push('snapshot');
            throw snapshotFailure;
          },
        },
      }),
    ).rejects.toBe(snapshotFailure);

    expect(events).toEqual(['admit', 'started', 'snapshot', 'failed']);
    expect(fixture.failures.project.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.repository.revokeAdmission.mock.invocationCallOrder[0]!,
    );
    expect(fixture.repository.revokeAdmission).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      leaseId: 'lease-1',
    });
    expect(fixture.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'turn-1:pre-host-failed', error: snapshotFailure }),
    );
    expect(fixture.failures.project).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: expect.anything() }),
    );
    expect(fixture.controller.register).not.toHaveBeenCalled();
    expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
  });

  it('rolls a withdrawn pre-delivery back as aborted and rethrows the withdrawal', async () => {
    const fixture = harness();
    const withdrawal = Object.assign(new Error('user stop withdrew delivery'), {
      name: 'AbortError',
    });

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'background notice' },
        genuineUserQueryText: '',
        provenance: { source: 'background-task', routingFingerprint: 'background-task:withdraw' },
        preDelivery: {
          accept: () => {
            throw withdrawal;
          },
        },
      }),
    ).rejects.toBe(withdrawal);

    expect(fixture.failures.project).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      turnSequence: 1,
      eventId: 'turn-1:pre-host-aborted',
      error: withdrawal,
      status: 'aborted',
      provenance: { source: 'background-task' },
      skipGlobalTerminalEvent: true,
    });
    expect(fixture.repository.revokeAdmission).toHaveBeenCalledOnce();
    expect(fixture.controller.register).not.toHaveBeenCalled();
  });

  it('registers in the same synchronous step as a synchronous pre-delivery hook', async () => {
    const fixture = harness();
    let registrationsAtHookMicrotask = -1;

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'background notice' },
      genuineUserQueryText: '',
      provenance: { source: 'background-task', routingFingerprint: 'background-task:sync' },
      preDelivery: {
        accept: () => {
          queueMicrotask(() => {
            registrationsAtHookMicrotask = fixture.controller.register.mock.calls.length;
          });
        },
      },
    });

    expect(registrationsAtHookMicrotask).toBe(1);
  });

  it('fails an accepted Foreground Turn closed when preDelivery compensation loses ownership', async () => {
    const fixture = harness();
    const snapshotFailure = new Error('initial snapshot failed');
    fixture.repository.admit.mockResolvedValue({
      status: 'accepted',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
      foreground: true,
      queuePauseRevokeToken: {
        cause: 'user-stop',
        triggerTurnId: 'turn-stopped',
        pausedAtMs: 50,
      },
    });
    fixture.repository.revokeAdmission.mockResolvedValue(false);

    const result = await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      provenance: { source: 'api', routingFingerprint: 'api:pre-delivery-fail-closed' },
      preDelivery: { accept: () => Promise.reject(snapshotFailure) },
    });

    expect(result).toMatchObject({ accepted: true, turnId: 'turn-1' });
    expect(fixture.coordinator.failAdmission).toHaveBeenCalledWith({
      admission: expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        foreground: true,
      }),
      error: snapshotFailure,
      provenance: { source: 'api' },
    });
    expect(fixture.controller.register).not.toHaveBeenCalled();
  });
});

describe('TurnExecutionService product preparation', () => {
  it('commits or rolls back product preparation around durable admission', async () => {
    const accepted = harness();
    const acceptedResult = await accepted.service.submit({
      sessionId: 'session-1',
      input: { text: 'plan this' },
      genuineUserQueryText: 'plan this',
      provenance: { source: 'api', routingFingerprint: 'api:1' },
      clientIntent: 'plan-entry',
    });
    expect(acceptedResult).toMatchObject({ accepted: true });
    expect(accepted.preparation.prepare).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      provenance: { source: 'api', routingFingerprint: 'api:1' },
      clientIntent: 'plan-entry',
      genuineUserQueryText: 'plan this',
    });
    expect(accepted.preparation.commit).toHaveBeenCalledOnce();
    expect(accepted.preparation.rollback).not.toHaveBeenCalled();

    const rejected = harness();
    rejected.repository.admit.mockResolvedValue({
      status: 'rejected',
      reason: 'policy:test:mode-conflict',
    });
    await expect(
      rejected.service.submit({
        sessionId: 'session-1',
        input: { text: 'plan this' },
        genuineUserQueryText: 'plan this',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
        clientIntent: 'plan-entry',
      }),
    ).resolves.toEqual({ accepted: false, reason: 'policy:test:mode-conflict' });
    expect(rejected.preparation.rollback).toHaveBeenCalledOnce();
    expect(rejected.preparation.commit).not.toHaveBeenCalled();
  });

  it('rolls back product preparation when durable admission throws', async () => {
    const fixture = harness();
    const failure = new Error('admission failed');
    fixture.repository.admit.mockRejectedValue(failure);

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'plan this' },
        genuineUserQueryText: 'plan this',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
        clientIntent: 'plan-entry',
      }),
    ).rejects.toBe(failure);

    expect(fixture.preparation.rollback).toHaveBeenCalledOnce();
    expect(fixture.preparation.commit).not.toHaveBeenCalled();
    expect(fixture.controller.register).not.toHaveBeenCalled();
  });

  it('returns a product Queue disposition before durable admission or Host start', async () => {
    const fixture = harness();
    fixture.preparation.prepare.mockResolvedValue({
      status: 'rejected',
      reason: 'policy:goal-final-recheck:stale(goal_epoch)',
      queueDisposition: 'cancel',
    });

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'goal continuation' },
        genuineUserQueryText: '',
        ingress: {
          claimId: 'claim-1',
          itemId: 'item-goal',
          provenance: {
            source: 'thread-goal',
            routingFingerprint: 'goal:1',
            sourceContext: { origin: { type: 'thread-goal-continuation' } },
          },
        },
        candidateCreatedAtMs: 1,
      }),
    ).resolves.toEqual({
      accepted: false,
      reason: 'policy:goal-final-recheck:stale(goal_epoch)',
      queueDisposition: 'cancel',
    });
    expect(fixture.preparation.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        turnId: 'turn-1',
        queueItemId: 'item-goal',
        provenance: expect.objectContaining({ source: 'thread-goal' }),
      }),
    );
    expect(fixture.repository.admit).not.toHaveBeenCalled();
    expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
  });
});

describe('TurnExecutionService stopped submissions', () => {
  it('does not admit a submission the user stopped while product preparation was still running', async () => {
    const fixture = harness();
    const preparing = deferred();
    const release = deferred();
    fixture.preparation.prepare.mockImplementation(async () => {
      preparing.resolve();
      await release.promise;
      return {
        status: 'ready',
        commit: fixture.preparation.commit,
        rollback: fixture.preparation.rollback,
        compensate: fixture.preparation.compensate,
      };
    });

    const stopped = fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '把任务同步到云端' },
      genuineUserQueryText: '把任务同步到云端',
      provenance: { source: 'api', routingFingerprint: 'cloud_handoff:session-1' },
      requestedTurnId: 'turn-1',
      clientIntent: 'cloud-handoff',
    });
    await preparing.promise;
    await fixture.service.abort({ sessionId: 'session-1', turnId: 'turn-1', reason: 'user_stop' });
    release.resolve();

    await expect(stopped).resolves.toEqual({
      accepted: false,
      reason: 'policy:turn-abort:pre-admission',
      queueDisposition: 'cancel',
    });
    expect(fixture.repository.admit).not.toHaveBeenCalled();
    expect(fixture.controller.register).not.toHaveBeenCalled();
    expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
    expect(fixture.preparation.commit).not.toHaveBeenCalled();
    expect(fixture.preparation.rollback).toHaveBeenCalledOnce();
  });

  it('cancels a stopped Queue submission even when preflight later denies it', async () => {
    const fixture = harness();
    const preparing = deferred();
    const release = deferred();
    fixture.preparation.prepare.mockImplementationOnce(async () => {
      preparing.resolve();
      await release.promise;
      return {
        status: 'rejected',
        reason: 'policy:cloud-handoff:denied:proposal-pending',
        queueDisposition: 'cancel',
      };
    });

    const stopped = fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '把任务同步到云端' },
      genuineUserQueryText: '把任务同步到云端',
      ingress: {
        claimId: 'claim-stopped',
        itemId: 'item-stopped',
        provenance: { source: 'api', routingFingerprint: 'cloud_handoff:session-1' },
      },
      candidateCreatedAtMs: 20,
      clientIntent: 'cloud-handoff',
    });
    await preparing.promise;
    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });
    release.resolve();

    await expect(stopped).resolves.toEqual({
      accepted: false,
      reason: 'policy:turn-abort:pre-admission',
      queueDisposition: 'cancel',
    });
    expect(fixture.repository.admit).not.toHaveBeenCalled();
  });

  it('admits the next request while stopped preparation is still pending', async () => {
    const fixture = harness();
    const preparing = deferred();
    const release = deferred();
    fixture.preparation.prepare.mockImplementationOnce(async () => {
      preparing.resolve();
      await release.promise;
      return {
        status: 'ready',
        commit: fixture.preparation.commit,
        rollback: fixture.preparation.rollback,
        compensate: fixture.preparation.compensate,
      };
    });

    const stopped = fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '把任务同步到云端' },
      genuineUserQueryText: '把任务同步到云端',
      provenance: { source: 'api', routingFingerprint: 'cloud_handoff:session-1' },
      requestedTurnId: 'turn-stopped',
      clientIntent: 'cloud-handoff',
    });
    await preparing.promise;
    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: '换个方式继续' },
        genuineUserQueryText: '换个方式继续',
        provenance: { source: 'api', routingFingerprint: 'api:after-stop' },
        requestedTurnId: 'turn-after-stop',
      }),
    ).resolves.toMatchObject({ accepted: true, turnId: 'turn-after-stop' });
    release.resolve();
    await expect(stopped).resolves.toMatchObject({ accepted: false });
    expect(fixture.coordinator.startTurn).toHaveBeenCalledOnce();
  });

  it.each(['availability check', 'preparation commit', 'pre-delivery acceptance'] as const)(
    'does not start a stopped submission after %s completes',
    async (boundary) => {
      const fixture = harness();
      const entered = deferred();
      const release = deferred();
      const pause = async () => {
        entered.resolve();
        await release.promise;
      };
      if (boundary === 'availability check') {
        fixture.repository.isSessionDeleting.mockImplementation(async () => {
          await pause();
          return false;
        });
      } else if (boundary === 'preparation commit') {
        fixture.preparation.commit.mockImplementation(async () => {
          await pause();
          return undefined;
        });
      }

      const stopped = fixture.service.submit({
        sessionId: 'session-1',
        input: { text: '把任务同步到云端' },
        genuineUserQueryText: '把任务同步到云端',
        provenance: { source: 'api', routingFingerprint: 'cloud_handoff:session-1' },
        requestedTurnId: 'turn-1',
        clientIntent: 'cloud-handoff',
        ...(boundary === 'pre-delivery acceptance' ? { preDelivery: { accept: pause } } : {}),
      });
      await entered.promise;
      await fixture.service.abort({
        sessionId: 'session-1',
        turnId: 'turn-1',
        reason: 'user_stop',
      });
      release.resolve();

      await expect(stopped).resolves.toMatchObject({ accepted: false, queueDisposition: 'cancel' });
      expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
      if (boundary !== 'availability check') {
        expect(fixture.sessionPreparation.projectStarted).toHaveBeenCalledOnce();
        expect(fixture.failures.project).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'aborted', error: 'user_stop' }),
        );
      }
    },
  );

  it('keeps who stopped a submission before registration when rolling it back', async () => {
    const fixture = harness();
    const entered = deferred();
    const release = deferred();
    fixture.preparation.commit.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return undefined;
    });

    const stopped = fixture.service.submit({
      sessionId: 'session-1',
      input: { text: '整理周报' },
      genuineUserQueryText: '整理周报',
      provenance: { source: 'api', routingFingerprint: 'api:session-1' },
      requestedTurnId: 'turn-1',
    });
    await entered.promise;
    await fixture.service.abort({
      sessionId: 'session-1',
      turnId: 'turn-1',
      reason: 'user_stop',
      initiator: 'assignment_stop',
    });
    // A later stop of the same submission does not replace the first one.
    await fixture.service.abort({ sessionId: 'session-1', turnId: 'turn-1', reason: 'other' });
    release.resolve();

    await expect(stopped).resolves.toMatchObject({ accepted: false });
    expect(fixture.coordinator.startTurn).not.toHaveBeenCalled();
    expect(fixture.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'aborted',
        error: 'user_stop',
        abortInitiator: 'assignment_stop',
      }),
    );
  });
});
describe('TurnExecutionService stop error boundaries', () => {
  it('does not cancel pending work when an exact abort is rejected for another active Turn', async () => {
    const fixture = harness();
    const entered = deferred();
    const release = deferred();
    fixture.controller.activeTurnId.mockReturnValue('turn-active');
    fixture.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });
    fixture.preparation.prepare.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return {
        status: 'ready',
        commit: fixture.preparation.commit,
        rollback: fixture.preparation.rollback,
        compensate: fixture.preparation.compensate,
      };
    });
    const pending = fixture.service.submit({
      sessionId: 'session-1',
      requestedTurnId: 'turn-pending',
      input: { text: 'continue after the current Turn' },
      genuineUserQueryText: 'continue after the current Turn',
      provenance: { source: 'api', routingFingerprint: 'api:pending' },
      // Direct handoff now stops the active Turn before reaching preparation;
      // retain this exact-abort invariant for ordinary submissions.
    });
    await entered.promise;
    await expect(
      fixture.service.abort({
        sessionId: 'session-1',
        turnId: 'turn-pending',
        reason: 'user_stop',
      }),
    ).resolves.toEqual({ status: 'turn-mismatch' });
    fixture.controller.activeTurnId.mockReturnValue(undefined);
    release.resolve();
    await expect(pending).resolves.toMatchObject({ accepted: true, turnId: 'turn-pending' });
  });

  it('preserves a real delivery failure that races with a user stop', async () => {
    const fixture = harness();
    const entered = deferred();
    const release = deferred();
    const failure = new Error('workspace snapshot unavailable');
    const pending = fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'send this' },
      genuineUserQueryText: 'send this',
      provenance: { source: 'api', routingFingerprint: 'api:failed-delivery' },
      preDelivery: {
        accept: async () => {
          entered.resolve();
          await release.promise;
          throw failure;
        },
      },
    });
    await entered.promise;
    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });
    release.resolve();
    await expect(pending).rejects.toBe(failure);
  });
});

describe('TurnExecutionService registration failure', () => {
  it('settles an accepted durable admission when controller register fails', async () => {
    const fixture = harness();
    fixture.controller.register.mockImplementation(() => {
      throw new Error('register failed');
    });

    const result = await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'hello' },
      genuineUserQueryText: 'hello',
      provenance: { source: 'api', routingFingerprint: 'api:1' },
    });

    expect(result).toMatchObject({ accepted: true, turnId: 'turn-1' });
    expect(fixture.coordinator.failAdmission).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ message: 'register failed' }) }),
    );
  });
});

describe('TurnExecutionService selected Queue admission', () => {
  it('consumes QueuePaused for a background explicit Continue without marking it foreground', async () => {
    const fixture = harness();
    fixture.repository.admit.mockImplementationOnce(async (input) => ({
      status: 'accepted',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
      ...(input.foreground ? { foreground: true as const } : {}),
    }));

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'continued queued work' },
      genuineUserQueryText: '',
      ingress: {
        claimId: 'claim-continued',
        itemId: 'item-continued',
        provenance: { source: 'thread-goal', routingFingerprint: 'queue:continued' },
      },
      queueSelection: 'continued-fifo',
      candidateCreatedAtMs: 20,
    });

    const admission = fixture.repository.admit.mock.calls.at(-1)?.[0];
    expect(admission).toMatchObject({
      consumeQueuePause: true,
      priority: { kind: 'continued-queue-head', queueClaimId: 'claim-continued' },
    });
    expect(admission).not.toHaveProperty('foreground');
    expect(fixture.controller.register).toHaveBeenCalledWith(
      expect.not.objectContaining({ foreground: true }),
    );
  });

  it('keeps a user-authored explicit Continue foreground while consuming QueuePaused', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'continued queued question' },
      genuineUserQueryText: 'continued queued question',
      ingress: {
        claimId: 'claim-user-continued',
        itemId: 'item-user-continued',
        provenance: { source: 'api', routingFingerprint: 'queue:user-continued' },
      },
      queueSelection: 'continued-fifo',
      candidateCreatedAtMs: 20,
    });

    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        foreground: true,
        consumeQueuePause: true,
        priority: { kind: 'continued-queue-head', queueClaimId: 'claim-user-continued' },
      }),
    );
  });

  it('does not classify an exact background Queue item as foreground by selection alone', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'selected background work' },
      genuineUserQueryText: '',
      ingress: {
        claimId: 'claim-background-exact',
        itemId: 'item-background-exact',
        provenance: { source: 'thread-goal', routingFingerprint: 'queue:background-exact' },
      },
      queueSelection: 'exact',
      candidateCreatedAtMs: 20,
    });

    const admission = fixture.repository.admit.mock.calls.at(-1)?.[0];
    expect(admission).toMatchObject({
      priority: { kind: 'selected-queue-item', queueClaimId: 'claim-background-exact' },
    });
    expect(admission).not.toHaveProperty('foreground');
    expect(admission).not.toHaveProperty('consumeQueuePause');
  });

  it('admits an explicitly selected Queue item ahead of ordinary FIFO work', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'selected queued question' },
      genuineUserQueryText: 'selected queued question',
      ingress: {
        claimId: 'claim-selected',
        itemId: 'item-selected',
        provenance: { source: 'api', routingFingerprint: 'queue:selected' },
      },
      queueSelection: 'exact',
      candidateCreatedAtMs: 20,
    });

    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: { kind: 'selected-queue-item', queueClaimId: 'claim-selected' },
      }),
    );
  });
});

describe('TurnExecutionService product preparation', () => {
  it('compensates product preparation when commit fails after durable admission', async () => {
    const fixture = harness();
    const failure = new Error('commit failed');
    fixture.preparation.commit.mockRejectedValue(failure);

    const result = await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'plan this' },
      genuineUserQueryText: 'plan this',
      provenance: { source: 'api', routingFingerprint: 'api:1' },
      clientIntent: 'plan-entry',
    });

    expect(result).toMatchObject({ accepted: true, turnId: 'turn-1' });
    expect(fixture.preparation.compensate).toHaveBeenCalledOnce();
    expect(fixture.coordinator.failAdmission).toHaveBeenCalledWith(
      expect.objectContaining({ error: failure }),
    );
    expect(fixture.controller.register).not.toHaveBeenCalled();
  });

  it('passes exact queued query authorship into the Host request', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'Implement the approved plan below.\n\n# Internal plan' },
      genuineUserQueryText: '开始实施已批准计划',
      ingress: {
        claimId: 'claim-1',
        itemId: 'item-1',
        provenance: { source: 'questionnaire', routingFingerprint: 'queue:1' },
      },
      candidateCreatedAtMs: 1,
    });

    expect(fixture.coordinator.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          genuineUserQueryText: '开始实施已批准计划',
          queueItemIds: ['item-1'],
        }),
      }),
    );
  });
});

describe('TurnExecutionService operation coordination', () => {
  it('releases the operation gate before awaiting compaction acknowledgement or Host outcome', async () => {
    const fixture = harness();
    const acknowledgement = deferred();
    const compaction = deferredValue({
      status: 'unchanged' as const,
      reason: 'nothing-to-compact' as const,
    });
    fixture.coordinator.compact.mockReturnValue(compaction.promise);

    const pending = fixture.service.requestCompaction({
      sessionId: 'session-1',
      onStarted: () => acknowledgement.promise,
    });
    await waitFor(() => expect(fixture.controller.register).toHaveBeenCalledOnce());

    await expect(fixture.operations.block('session-1')).resolves.toBeUndefined();
    fixture.operations.release('session-1');
    acknowledgement.resolve();
    compaction.resolve();
    await expect(pending).resolves.toMatchObject({ accepted: true });
  });

  it('fails closed when Session deletion has blocked new operations', async () => {
    const fixture = harness();
    fixture.operations.block('session-1');

    await expect(
      fixture.service.submit({
        sessionId: 'session-1',
        input: { text: 'hello' },
        genuineUserQueryText: 'hello',
        provenance: { source: 'api', routingFingerprint: 'api:1' },
      }),
    ).resolves.toEqual({ accepted: false, reason: 'session-deleting' });
    expect(fixture.repository.admit).not.toHaveBeenCalled();
  });

  it('carries Queue provenance into the immutable Host request', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'queued' },
      genuineUserQueryText: 'queued',
      ingress: {
        claimId: 'claim-1',
        itemId: 'item-1',
        clientRequestId: 'request-1',
        provenance: { source: 'cron', routingFingerprint: 'cron:1' },
      },
      candidateCreatedAtMs: 1,
    });

    expect(fixture.coordinator.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          input: { text: 'queued' },
          genuineUserQueryText: 'queued',
          provenance: { source: 'cron', routingFingerprint: 'cron:1' },
          queueItemIds: ['item-1'],
          clientRequestId: 'request-1',
        }),
      }),
    );
  });
});

describe('TurnExecutionService mutation identities', () => {
  it('admits only the trusted Edit path while an exclusive mutation lease is held', async () => {
    const fixture = harness();
    const mutation = fixture.operations.tryAcquireExclusive('session-1');
    await mutation?.drained;
    const input = {
      sessionId: 'session-1',
      input: { text: 'edited question' },
      genuineUserQueryText: 'edited question',
      provenance: { source: 'api' as const, routingFingerprint: 'edit:operation-1' },
      requestedTurnId: 'turn-edit-1',
      clientRequestId: 'operation-1',
      userMessageId: 'msg-user-v1-edit-operation-1' as const,
    };

    await expect(fixture.service.submit(input)).resolves.toEqual({
      accepted: false,
      reason: 'session-deleting',
    });
    await expect(fixture.service.submitTrusted(input)).resolves.toMatchObject({
      accepted: true,
      turnId: 'turn-edit-1',
    });
    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({ bypassPriorityFence: true, bypassSessionMutation: true }),
    );
    expect(fixture.coordinator.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          userMessageId: 'msg-user-v1-edit-operation-1',
        }),
      }),
    );

    mutation?.release();
  });

  it('preserves the Queue-owned user message identity across the AgentHost boundary', async () => {
    const fixture = harness();

    await fixture.service.submit({
      sessionId: 'session-1',
      input: { text: 'queued question' },
      genuineUserQueryText: 'queued question',
      userMessageId: 'msg-user-v1-queue-operation-1',
      ingress: {
        claimId: 'claim-1',
        itemId: 'item-1',
        userMessageId: 'msg-user-v1-queue-operation-1',
        provenance: { source: 'api', routingFingerprint: 'queue:operation-1' },
      },
      candidateCreatedAtMs: 1,
    });

    expect(fixture.coordinator.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          userMessageId: 'msg-user-v1-queue-operation-1',
          queueItemIds: ['item-1'],
        }),
      }),
    );
  });
});

describe('user stop cascade trigger', () => {
  it('hands the stop to the controller in the same synchronous step as the identity read', async () => {
    const fixture = harness();
    const order: string[] = [];
    fixture.controller.activeTurnId.mockImplementation(() => {
      order.push('identity');
      return 'turn-live';
    });
    fixture.cascadeBegin.mockImplementation(() => {
      order.push('cascade');
      return {
        accept: fixture.cascadeAccept,
        markBoundary: fixture.cascadeMarkBoundary,
        complete: fixture.cascadeComplete,
        cancel: fixture.cascadeCancel,
      };
    });
    fixture.controller.abort.mockImplementation(async (input) => {
      order.push('abort');
      expect(input.turnId).toBe('turn-live');
      return { status: 'aborted', turnId: 'turn-live' };
    });

    const stopping = fixture.service.abort({
      sessionId: 'session-1',
      turnId: 'turn-live',
      reason: 'user_stop',
    });

    expect(order).toEqual(['identity', 'cascade', 'abort']);
    await expect(stopping).resolves.toEqual({ status: 'aborted', turnId: 'turn-live' });
  });

  it('cascades an explicit user stop and hands the abort result to the follow-up', async () => {
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeBegin).toHaveBeenCalledWith('session-1');
    expect(fixture.cascadeComplete).toHaveBeenCalledWith({
      status: 'aborted',
      turnId: 'turn-1',
    });
  });

  it('opens the cascade before aborting, so a task driven terminal cannot slip a delivery through', async () => {
    const fixture = harness();
    const order: string[] = [];
    fixture.cascadeBegin.mockImplementation(() => {
      order.push('cascade-begin');
      return {
        accept: vi.fn(async () => undefined),
        markBoundary: vi.fn(),
        complete: vi.fn(() => {
          order.push('cascade-complete');
        }),
        cancel: vi.fn(),
      };
    });
    fixture.controller.abort.mockImplementation(async () => {
      order.push('abort');
      return { status: 'aborted', turnId: 'turn-1' };
    });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(order).toEqual(['cascade-begin', 'abort', 'cascade-complete']);
  });

  it.each(['session_leave', 'agent_interrupt', 'immediate_send', 'lifecycle', 'unknown', 'user'])(
    'does not cascade a %s abort',
    async (reason) => {
      const fixture = harness();
      fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

      await fixture.service.abort({ sessionId: 'session-1', reason });

      expect(fixture.cascadeBegin).not.toHaveBeenCalled();
    },
  );

  it('still cascades when the Turn is already gone (not-running)', async () => {
    // The Turn finished but background work can still be running.
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeComplete).toHaveBeenCalledWith({ status: 'not-running' });
  });

  it('does not open a window or cascade for a stop naming an older Turn', async () => {
    // A phone still showing the previous Turn stops it while a newer Turn runs.
    // The controller rejects that as turn-mismatch (409) before any side effect;
    // cascading would kill the background work of the Turn the user now sees.
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue('turn-new');
    fixture.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', turnId: 'turn-old', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'turn-mismatch' });

    expect(fixture.cascadeBegin).not.toHaveBeenCalled();
    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    expect(fixture.controller.abort).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-old', reason: 'user_stop' }),
    );
    expect(fixture.loggerInfo).toHaveBeenCalledWith(
      {
        event: 'user_stop_cascade_skipped',
        session_id: 'session-1',
        requested_turn_id: 'turn-old',
        active_turn_id: 'turn-new',
        reason: 'stale_turn_id',
      },
      expect.any(String),
    );
  });

  it.each([
    ['no turn id', undefined, 'turn-live'],
    ['the running turn id', 'turn-live', 'turn-live'],
    ['a turn id while nothing runs', 'turn-old', undefined],
  ] as const)('opens the cascade for a stop naming %s', async (_label, turnId, activeTurnId) => {
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue(activeTurnId);
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({
      sessionId: 'session-1',
      ...(turnId ? { turnId } : {}),
      reason: 'user_stop',
    });

    expect(fixture.cascadeBegin).toHaveBeenCalledWith('session-1');
    expect(fixture.loggerInfo).not.toHaveBeenCalled();
  });

  it('accepts once, after the caller onAccepted, when the controller accepts the stop', async () => {
    const fixture = harness();
    const order: string[] = [];
    const callerOnAccepted = vi.fn(async () => {
      order.push('caller-onAccepted');
    });
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('cascade-accept');
    });
    fixture.controller.abort.mockImplementation(async (input) => {
      // The controller runs `onAccepted` only after its identity check passed.
      await input.onAccepted?.();
      return { status: 'aborted', turnId: 'turn-1' };
    });

    await fixture.service.abort({
      sessionId: 'session-1',
      reason: 'user_stop',
      onAccepted: callerOnAccepted,
    });

    expect(callerOnAccepted).toHaveBeenCalledTimes(1);
    expect(fixture.cascadeAccept).toHaveBeenCalledTimes(1);
    expect(fixture.cascadeAccept).toHaveBeenCalledWith('controller_accepted');
    expect(order).toEqual(['caller-onAccepted', 'cascade-accept']);
    expect(fixture.cascadeComplete).toHaveBeenCalled();
  });

  it('accepts before cascading when nothing was running', async () => {
    // The controller never runs `onAccepted` for not-running, yet the Goal must be
    // paused before the cascade stops tasks, or it restarts on their wake-ups.
    const fixture = harness();
    const order: string[] = [];
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('accept');
    });
    fixture.cascadeComplete.mockImplementation(() => {
      order.push('complete');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeAccept).toHaveBeenCalledWith('not_running');
    expect(order).toEqual(['accept', 'complete']);
  });

  it('releases the window without cascading when a newer Turn wins the race', async () => {
    // Nothing was running at the identity check, so `begin` ran; a new Turn then
    // registered before the abort landed and the controller rejected the stop.
    const fixture = harness();
    fixture.controller.activeTurnId.mockReturnValue(undefined);
    fixture.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', turnId: 'turn-old', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'turn-mismatch' });

    expect(fixture.cascadeBegin).toHaveBeenCalled();
    // A rejected stop must not touch the Goal: nothing may run `accept`.
    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeCancel).toHaveBeenCalledWith('turn_mismatch');
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
  });

  it('releases the cascade window and rethrows unchanged when the abort itself fails', async () => {
    // `begin` opened the delivery window before the abort. If the abort rejects,
    // `complete` never runs, so without an explicit release the window would pin
    // every later completion notice of this Session as `busy` forever.
    const fixture = harness();
    const failure = new Error('onAccepted blew up');
    fixture.controller.abort.mockRejectedValue(failure);

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toBe(failure);

    expect(fixture.cascadeCancel).toHaveBeenCalledWith('abort_failed');
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
  });

  it('still rethrows the original abort error when releasing the cascade throws', async () => {
    const fixture = harness();
    const failure = new Error('abort failed');
    fixture.controller.abort.mockRejectedValue(failure);
    fixture.cascadeCancel.mockImplementation(() => {
      throw new Error('cancel contract violated');
    });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toBe(failure);
  });

  it('still aborts when the cascade hook itself fails', async () => {
    const fixture = harness();
    fixture.cascadeBegin.mockImplementation(() => {
      throw new Error('cascade unavailable');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'aborted', turnId: 'turn-1' });
    expect(fixture.controller.abort).toHaveBeenCalled();
  });
});

describe('user stop cascade boundary', () => {
  // The abort path holds no Session lock and still awaits the Goal pause after the
  // stopped Turn released, so the next Turn can start meanwhile. The cascade's
  // boundary is therefore fixed at the release (or `not-running`), never later.

  it('fixes the boundary when the stopped Turn releases, while the Goal pause still runs', async () => {
    const fixture = harness();
    const order: string[] = [];
    const acceptStarted = deferred();
    const goalPause = deferred();
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('accept-started');
      acceptStarted.resolve();
      await goalPause.promise;
      order.push('accept-resolved');
    });
    fixture.cascadeMarkBoundary.mockImplementation((source) => {
      order.push(`mark:${source}`);
    });
    fixture.cascadeComplete.mockImplementation(() => {
      order.push('complete');
    });
    fixture.controller.abort.mockImplementation(async (input) => {
      // As the controller does: `onAccepted` runs, and the stopped Turn releases
      // (firing `onReleased`) while the Goal pause is still pending.
      const accepted = input.onAccepted?.();
      await acceptStarted.promise;
      input.onReleased?.();
      goalPause.resolve();
      await accepted;
      return { status: 'aborted', turnId: 'turn-1' };
    });
    const callerOnReleased = vi.fn(() => {
      order.push('caller-onReleased');
    });

    await fixture.service.abort({
      sessionId: 'session-1',
      reason: 'user_stop',
      onReleased: callerOnReleased,
    });

    expect(fixture.cascadeMarkBoundary).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'accept-started',
      'mark:released',
      'caller-onReleased',
      'accept-resolved',
      'complete',
    ]);
  });

  it('fixes the boundary at the not-running report, before pausing the Goal', async () => {
    const fixture = harness();
    const order: string[] = [];
    fixture.cascadeMarkBoundary.mockImplementation((source) => {
      order.push(`mark:${source}`);
    });
    fixture.cascadeAccept.mockImplementation(async () => {
      order.push('accept');
    });
    fixture.cascadeComplete.mockImplementation(() => {
      order.push('complete');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

    expect(fixture.cascadeMarkBoundary).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['mark:not_running', 'accept', 'complete']);
  });

  it('never fixes a boundary for a stop that was rejected or failed', async () => {
    const rejected = harness();
    rejected.controller.abort.mockResolvedValue({ status: 'turn-mismatch' });
    await rejected.service.abort({
      sessionId: 'session-1',
      turnId: 'turn-old',
      reason: 'user_stop',
    });

    const failed = harness();
    failed.controller.abort.mockRejectedValue(new Error('abort failed'));
    await expect(
      failed.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).rejects.toThrow('abort failed');

    for (const fixture of [rejected, failed]) {
      expect(fixture.cascadeMarkBoundary).not.toHaveBeenCalled();
      expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    }
  });

  it('logs a failing boundary mark and still completes the stop', async () => {
    const fixture = harness();
    fixture.cascadeMarkBoundary.mockImplementation(() => {
      throw new Error('mark broke');
    });
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'not-running' });

    expect(fixture.cascadeAccept).toHaveBeenCalledWith('not_running');
    expect(fixture.cascadeComplete).toHaveBeenCalledWith({ status: 'not-running' });
    expect(fixture.loggerInfo).toHaveBeenCalledWith(
      {
        event: 'user_stop_cascade_mark_boundary_failed',
        session_id: 'session-1',
        boundary_source: 'not_running',
        error: 'mark broke',
      },
      expect.any(String),
    );
  });

  it('adds no release hook to an abort that does not cascade', async () => {
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'aborted', turnId: 'turn-1' });

    await fixture.service.abort({ sessionId: 'session-1', reason: 'session_leave' });

    expect(fixture.controller.abort).toHaveBeenCalledWith(
      expect.not.objectContaining({ onReleased: expect.anything() }),
    );
  });
});

describe('user stop of a Turn owned by another Runtime', () => {
  it('neither pauses the Goal nor sweeps background work it never reached', async () => {
    // IM `/stop` reaches TurnExecution directly. Here the controller has nothing,
    // because another live Runtime sharing the dataDir runs the Turn.
    const fixture = harness();
    fixture.controller.abort.mockResolvedValue({ status: 'not-running' });
    fixture.repository.findActiveTurn.mockResolvedValue({
      turnId: 'turn-foreign',
      busyReason: 'turn',
      ownedByOtherRuntime: true,
    });

    await expect(
      fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' }),
    ).resolves.toEqual({ status: 'not-running' });

    expect(fixture.cascadeAccept).not.toHaveBeenCalled();
    expect(fixture.cascadeComplete).not.toHaveBeenCalled();
    expect(fixture.cascadeCancel).toHaveBeenCalledWith('owned_by_other_runtime');
  });

  it('keeps stopping leftover work when the active Turn is local or unreadable', async () => {
    for (const findActiveTurn of [
      async () => ({ turnId: 'turn-local', busyReason: 'turn' as const }),
      async () => {
        throw new Error('database busy');
      },
    ]) {
      const fixture = harness();
      fixture.controller.abort.mockResolvedValue({ status: 'not-running' });
      fixture.repository.findActiveTurn.mockImplementation(findActiveTurn);

      await fixture.service.abort({ sessionId: 'session-1', reason: 'user_stop' });

      expect(fixture.cascadeAccept).toHaveBeenCalledWith('not_running');
      expect(fixture.cascadeComplete).toHaveBeenCalledWith({ status: 'not-running' });
      expect(fixture.cascadeCancel).not.toHaveBeenCalled();
    }
  });
});

describe('TurnExecutionService Bunny context reset (context reset spec 3)', () => {
  const reset = { sessionId: 'session-1', reason: BUNNY_CONTEXT_RESET_REASON };

  function resetHarness(eligible = true) {
    const policy = { eligible: vi.fn(async () => eligible) };
    const fixture = harness({ contextReset: policy });
    return { ...fixture, policy };
  }

  it('takes an idle Session ahead of the queue and leaves the queue unpaused', async () => {
    const fixture = resetHarness();

    await expect(fixture.service.requestCompaction(reset)).resolves.toMatchObject({
      accepted: true,
      turnId: 'turn-1',
    });

    expect(fixture.controller.abort).not.toHaveBeenCalled();
    expect(fixture.repository.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        busyReason: 'compaction',
        bypassPriorityFence: true,
        consumeQueuePause: true,
      }),
    );
    expect(fixture.coordinator.compact).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: BUNNY_CONTEXT_RESET_REASON,
        contextReset: { hadRunningTurn: false, forcedStop: false, requestedAtMs: 1 },
      }),
    );
  });

  it('tells the policy each reset that released the Session, completed or failed (event-driven 3.7)', async () => {
    const ended = vi.fn();
    const fixture = harness({ contextReset: { eligible: async () => true, ended } });
    const order: string[] = [];
    fixture.coordinator.compact
      .mockImplementationOnce(async () => {
        order.push('compacted');
        return { status: 'completed', compactionId: 'reset-turn-1' } as never;
      })
      .mockImplementationOnce(
        async () => ({ status: 'failed', error: new Error('disk') }) as never,
      );
    ended.mockImplementation(() => order.push('ended'));

    await fixture.service.requestCompaction(reset);
    await fixture.service.requestCompaction(reset);

    expect(order.slice(0, 2)).toEqual(['compacted', 'ended']);
    expect(ended.mock.calls.map(([end]) => end)).toEqual([
      { sessionId: 'session-1', turnId: expect.any(String), compactionId: 'reset-turn-1' },
      { sessionId: 'session-1', turnId: expect.any(String) },
    ]);
  });

  it('stops the running Turn without the user stop cascade before it resets (3.1, 3.3)', async () => {
    const fixture = resetHarness();
    fixture.controller.activeTurnId.mockReturnValueOnce('turn-running');
    fixture.controller.abort.mockResolvedValueOnce({ status: 'aborted', turnId: 'turn-running' });

    await expect(fixture.service.requestCompaction(reset)).resolves.toMatchObject({
      accepted: true,
    });

    expect(fixture.controller.abort).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-running',
      reason: CONTEXT_RESET_ABORT_REASON,
    });
    expect(fixture.cascadeBegin).not.toHaveBeenCalled();
    expect(fixture.repository.settle).not.toHaveBeenCalled();
    expect(fixture.coordinator.compact).toHaveBeenCalledWith(
      expect.objectContaining({
        contextReset: expect.objectContaining({ hadRunningTurn: true, forcedStop: false }),
      }),
    );
  });

  it('ends a Turn that ignores the stop by force, fires onBeginSettlement, settles it as stopped, and abandons product tracking (3.2)', async () => {
    const onBeginSettlement = vi.fn();
    const abandon = vi.fn(async () => undefined);
    const fixture = harness({
      contextReset: { eligible: vi.fn(async () => true) },
      onBeginSettlement,
      turnSettlement: { settle: vi.fn(async () => undefined), abandon },
    });
    const stuck = {
      sessionId: 'session-1',
      turnId: 'turn-stuck',
      leaseId: 'lease-stuck',
      acceptedSequence: 7,
      acceptedAtMs: 50,
      busyReason: 'turn' as const,
      signal: new AbortController().signal,
    };
    const forceRelease = vi.fn(() => stuck);
    Object.assign(fixture.controller, { forceRelease });
    fixture.controller.activeTurnId.mockReturnValueOnce('turn-stuck');
    fixture.controller.abort.mockResolvedValueOnce({
      status: 'abort-timeout',
      turnId: 'turn-stuck',
    });

    await expect(fixture.service.requestCompaction(reset)).resolves.toMatchObject({
      accepted: true,
    });

    expect(forceRelease).toHaveBeenCalledWith('session-1', 'turn-stuck');
    expect(onBeginSettlement).toHaveBeenCalledWith('session-1', 'turn-stuck');
    expect(fixture.failures.project).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-stuck', status: 'aborted', turnSequence: 7 }),
    );
    expect(fixture.repository.settle).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-stuck',
      leaseId: 'lease-stuck',
      outcome: 'aborted',
    });
    expect(abandon).toHaveBeenCalledWith({ sessionId: 'session-1', turnId: 'turn-stuck' });
    expect(fixture.coordinator.compact).toHaveBeenCalledWith(
      expect.objectContaining({
        contextReset: expect.objectContaining({ hadRunningTurn: true, forcedStop: true }),
      }),
    );
  });

  it('ends a closing Turn that hangs after the stop by force and resets as usual (3.1)', async () => {
    const controller = createTurnController({ renew: async () => true, abortTimeoutMs: 1 });
    const closing = controller.register({
      sessionId: 'session-1',
      turnId: 'turn-closing',
      leaseId: 'lease-closing',
      acceptedSequence: 5,
      acceptedAtMs: 50,
      busyReason: 'turn',
    });
    expect(controller.scope(closing).tryBeginClose()).toEqual({ closed: true });
    const fixture = harness({
      controller,
      contextReset: { eligible: async () => true },
      makeTurnId: () => 'turn-reset',
    });

    await expect(fixture.service.requestCompaction(reset)).resolves.toMatchObject({
      accepted: true,
      turnId: 'turn-reset',
    });

    expect(controller.isForceReleased?.('session-1', 'turn-closing')).toBe(true);
    expect(fixture.repository.settle).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-closing',
      leaseId: 'lease-closing',
      outcome: 'aborted',
    });
    expect(fixture.coordinator.compact).toHaveBeenCalledWith(
      expect.objectContaining({
        lease: expect.objectContaining({ turnId: 'turn-reset', busyReason: 'compaction' }),
        contextReset: expect.objectContaining({ hadRunningTurn: true, forcedStop: true }),
      }),
    );
  });

  it('stops a wake that slipped in between and admits the reset after it', async () => {
    const fixture = resetHarness();
    fixture.repository.admit.mockResolvedValueOnce({ status: 'rejected', reason: 'active-turn' });
    fixture.controller.activeTurnId.mockReturnValueOnce(undefined).mockReturnValueOnce('turn-wake');
    fixture.controller.abort.mockResolvedValueOnce({ status: 'aborted', turnId: 'turn-wake' });

    await expect(fixture.service.requestCompaction(reset)).resolves.toMatchObject({
      accepted: true,
    });

    expect(fixture.repository.admit).toHaveBeenCalledTimes(2);
    expect(fixture.controller.abort).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-wake', reason: CONTEXT_RESET_ABORT_REASON }),
    );
  });

  it('gives a second reset while one runs the result of the first (3.4)', async () => {
    const fixture = resetHarness();
    const compaction = deferredValue({
      status: 'completed' as const,
      compactionId: 'reset-turn-1',
      messagesBefore: 9,
      messagesAfter: 1,
      tokensBefore: 900,
      tokensAfter: 90,
    });
    fixture.coordinator.compact.mockReturnValueOnce(compaction.promise);

    const first = fixture.service.requestCompaction(reset);
    await waitFor(() => expect(fixture.coordinator.compact).toHaveBeenCalledOnce());
    const second = fixture.service.requestCompaction(reset);
    compaction.resolve();

    const [one, two] = await Promise.all([first, second]);
    expect(two).toEqual(one);
    expect(fixture.repository.admit).toHaveBeenCalledOnce();
    expect(fixture.coordinator.compact).toHaveBeenCalledOnce();
    // Once it settled, the next reset runs again.
    await fixture.service.requestCompaction(reset);
    expect(fixture.coordinator.compact).toHaveBeenCalledTimes(2);
  });

  it('compacts as before outside Bunny main conversations (1.1)', async () => {
    const fixture = resetHarness(false);

    await fixture.service.requestCompaction(reset);
    await fixture.service.requestCompaction({ sessionId: 'session-1', reason: 'user' });

    expect(fixture.policy.eligible).toHaveBeenCalledOnce();
    expect(fixture.coordinator.compact).toHaveBeenCalledTimes(2);
    for (const [input] of fixture.coordinator.compact.mock.calls) {
      expect(input).not.toHaveProperty('contextReset');
    }
  });
});

function harness(overrides: Partial<TurnExecutionServiceOptions> = {}) {
  const commit = vi.fn(async () => undefined);
  const rollback = vi.fn(async () => undefined);
  const compensate = vi.fn(async () => undefined);
  const preparation = {
    commit,
    rollback,
    compensate,
    prepare: vi.fn<TurnSubmissionPreparation['prepare']>(async () => ({
      status: 'ready',
      commit,
      rollback,
      compensate,
    })),
  };
  const repository = {
    tryAcquireSessionMaintenance: vi.fn<TurnRepository['tryAcquireSessionMaintenance']>(
      async () => undefined,
    ),
    renewSessionMaintenance: vi.fn<TurnRepository['renewSessionMaintenance']>(async () => true),
    releaseSessionMaintenance: vi.fn<TurnRepository['releaseSessionMaintenance']>(
      async () => undefined,
    ),
    admit: vi.fn<TurnRepository['admit']>(async () => ({
      status: 'accepted',
      leaseId: 'lease-1',
      acceptedSequence: 1,
      acceptedAtMs: 100,
    })),
    renew: vi.fn<TurnRepository['renew']>(async () => true),
    settle: vi.fn<TurnRepository['settle']>(async ({ outcome }) => ({
      status: 'settled',
      completedAtMs: 100,
      outcome,
    })),
    recoverExpired: vi.fn<TurnRepository['recoverExpired']>(async () => ({
      released: false,
      terminalFacts: [],
    })),
    recoverProcessRestart: vi.fn<TurnRepository['recoverProcessRestart']>(async () => ({
      recovered: [],
      terminalFacts: [],
    })),
    findActiveTurn: vi.fn<TurnRepository['findActiveTurn']>(async () => undefined),
    findLatestTurnActivity: vi.fn<TurnRepository['findLatestTurnActivity']>(async () => undefined),
    findLatestExecutionTurn: vi.fn<TurnRepository['findLatestExecutionTurn']>(
      async () => undefined,
    ),
    findTurnContinuedFrom: vi.fn<TurnRepository['findTurnContinuedFrom']>(async () => undefined),
    findPreviousTurnStartedAt: vi.fn<TurnRepository['findPreviousTurnStartedAt']>(
      async () => undefined,
    ),
    preparePluginHookSessionOwnership: vi.fn<TurnRepository['preparePluginHookSessionOwnership']>(
      async () => undefined,
    ),
    activatePluginHookSessionOwnership: vi.fn<TurnRepository['activatePluginHookSessionOwnership']>(
      async () => undefined,
    ),
    findLatestPluginHookSessionOwnership: vi.fn<
      TurnRepository['findLatestPluginHookSessionOwnership']
    >(async () => undefined),
    tryClaimPluginHookSessionEnd: vi.fn<TurnRepository['tryClaimPluginHookSessionEnd']>(
      async () => ({ status: 'claimed' }),
    ),
    completePluginHookSessionEnd: vi.fn<TurnRepository['completePluginHookSessionEnd']>(
      async () => true,
    ),
    findReceipt: vi.fn<TurnRepository['findReceipt']>(async () => undefined),
    findSteeringReceipt: vi.fn<TurnRepository['findSteeringReceipt']>(async () => undefined),
    reserveSteeringReceipt: vi.fn<TurnRepository['reserveSteeringReceipt']>(async () => ({
      status: 'not-accepted',
    })),
    releaseSteeringReceipt: vi.fn<TurnRepository['releaseSteeringReceipt']>(async () => undefined),
    findClientRequestBindings: vi.fn<TurnRepository['findClientRequestBindings']>(async () => []),
    revokeAdmission: vi.fn<TurnRepository['revokeAdmission']>(async () => true),
    beginSessionDeletion: vi.fn<TurnRepository['beginSessionDeletion']>(async () => ({
      status: 'quiescent',
    })),
    readSessionDeletion: vi.fn<TurnRepository['readSessionDeletion']>(async () => ({
      status: 'not-started',
    })),
    abandonSessionDeletion: vi.fn<TurnRepository['abandonSessionDeletion']>(async () => ({
      status: 'not-started',
    })),
    isSessionDeleting: vi.fn<TurnRepository['isSessionDeleting']>(async () => false),
    deleteSessionData: vi.fn<TurnRepository['deleteSessionData']>(async () => undefined),
    completeSessionDeletion: vi.fn<TurnRepository['completeSessionDeletion']>(
      async () => undefined,
    ),
    isAcceptedInTransaction: vi.fn<TurnRepository['isAcceptedInTransaction']>(() => true),
    markAcknowledgedInTransaction: vi.fn<TurnRepository['markAcknowledgedInTransaction']>(),
  };
  const lease = {
    sessionId: 'session-1',
    turnId: 'turn-1',
    leaseId: 'lease-1',
    acceptedSequence: 1,
    acceptedAtMs: 100,
    busyReason: 'turn' as const,
    signal: new AbortController().signal,
  };
  const controller = {
    register: vi.fn(() => lease),
    tryEnterAdmission: vi.fn<TurnController['tryEnterAdmission']>(() => ({
      release: vi.fn(),
    })),
    counts: vi.fn<TurnController['counts']>(() => ({
      activeTurnCount: 0,
      pendingAdmissionCount: 0,
    })),
    beginDrain: vi.fn<TurnController['beginDrain']>(() => ({
      activeTurnCount: 0,
      pendingAdmissionCount: 0,
      idle: Promise.resolve(),
    })),
    tryBeginDrainIfIdle: vi.fn<TurnController['tryBeginDrainIfIdle']>(() => ({
      acquired: true,
      drain: {
        activeTurnCount: 0,
        pendingAdmissionCount: 0,
        idle: Promise.resolve(),
      },
    })),
    abort: vi.fn<TurnController['abort']>(async () => ({ status: 'not-running' })),
    steerActiveTurn: vi.fn<TurnController['steerActiveTurn']>(async () => ({
      status: 'not-running',
    })),
    steerToolResultTail: vi.fn<TurnController['steerToolResultTail']>(async () => ({
      status: 'not-running',
    })),
    beginClose: vi.fn<TurnController['beginClose']>(() => ({ closed: true })),
    complete: vi.fn<TurnController['complete']>(),
    activeTurnId: vi.fn<TurnController['activeTurnId']>(() => undefined),
    close: vi.fn<TurnController['close']>(async () => undefined),
  };
  const completion: Promise<AgentHostTurnOutcome> = Promise.resolve({ status: 'completed' });
  const coordinator = {
    startTurn: vi.fn<ExecutionCoordinator['startTurn']>(async () => ({ completion })),
    failTurn: vi.fn<ExecutionCoordinator['failTurn']>(async ({ error }) => ({
      completion: Promise.resolve({ status: 'failed', error }),
    })),
    failAdmission: vi.fn<ExecutionCoordinator['failAdmission']>(async ({ error }) => ({
      completion: Promise.resolve({ status: 'failed', error }),
    })),
    compact: vi.fn<ExecutionCoordinator['compact']>(async () => ({
      status: 'unchanged',
      reason: 'nothing-to-compact',
    })),
  };
  const sessionPreparation = { projectStarted: vi.fn(async () => undefined) };
  const failures = { project: vi.fn(async () => undefined) };
  const operations = createSessionOperationGate();
  const onInterruptSendReleased = vi.fn(async () => undefined);
  const cascadeComplete = vi.fn();
  const cascadeCancel = vi.fn();
  const cascadeAccept = vi.fn(async () => undefined);
  const cascadeMarkBoundary = vi.fn<UserStopCascadeRun['markBoundary']>();
  const loggerInfo = vi.fn();
  const cascadeBegin = vi.fn(() => ({
    accept: cascadeAccept,
    markBoundary: cascadeMarkBoundary,
    complete: cascadeComplete,
    cancel: cascadeCancel,
  }));
  const options = {
    repository,
    controller: controller as unknown as TurnController,
    coordinator,
    operations,
    onInterruptSendReleased,
    sessions: { has: vi.fn(async () => true) },
    submissionPreparation: preparation,
    preparation: sessionPreparation,
    failures,
    nowMs: () => 1,
    makeTurnId: () => 'turn-1',
    userStop: { begin: cascadeBegin },
    logger: { info: loggerInfo },
    ...overrides,
  } satisfies TurnExecutionServiceOptions;
  return {
    repository,
    controller,
    coordinator,
    operations,
    preparation,
    sessionPreparation,
    failures,
    onInterruptSendReleased,
    cascadeBegin,
    cascadeComplete,
    cascadeCancel,
    cascadeAccept,
    cascadeMarkBoundary,
    loggerInfo,
    service: createTurnExecutionService(options),
  };
}

function deferred() {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: () => resolvePromise?.() };
}

function deferredValue<T>(value: T) {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: () => resolvePromise?.(value) };
}

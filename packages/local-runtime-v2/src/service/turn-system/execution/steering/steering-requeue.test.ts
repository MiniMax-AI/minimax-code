import { resolveTurnWakeReasons } from '@mavis/harness';
import { describe, expect, it, vi } from 'vitest';

import type {
  QueueEnqueueBatchInput,
  QueueEnqueueInput,
  QueueEnqueueResult,
  QueueItem,
  QueuePauseInput,
} from '../../../session-system/index.js';
import {
  createSteeringRequeue,
  type DiscardedSteeringBatch,
  type SteeringRequeueOptions,
} from './steering-requeue.js';
import { createSteeringTeardownCommit } from './steering-teardown-commit.js';
import { resolveMessageAuthorship } from '../message-query-authorship.js';
import { waitFor } from '../../../../../test/helpers/time-budget.js';

describe('createSteeringRequeue', () => {
  it('persists one FIFO immediate-send batch with the latest explicit model (TS-46/50/59)', async () => {
    const enqueue = enqueueOk();
    const release = deferredVoid();
    const publish = vi.fn(async () => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
    });
    const input = {
      ...batch([
        {
          ...steering('queue-immediate-send', 'A', 'first'),
          createdAt: 100,
          requeueModel: { modelId: 'model-A' },
        },
        steering('background-task', 'machine', 'excluded'),
        {
          ...steering('composer-steer', 'B', 'second'),
          message: { text: 'second', computerUse: { enable: true } },
          createdAt: 14_100,
          requeueModel: { modelId: 'model-B' },
        },
      ]),
      turnReleased: release.promise,
    };
    requeue.discard(input);
    requeue.discard(input);
    await requeue.drain();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({
      queuePlacement: 'front',
      message: { content: 'first\n\nsecond', computerUse: { enable: true } },
      model: { model_id: 'model-B' },
      immediateSendBatch: {
        members: [
          { userMessageId: 'user-A', createdAt: 100, message: { content: 'first' } },
          {
            userMessageId: 'user-B',
            createdAt: 14_100,
            message: { content: 'second', computerUse: { enable: true } },
          },
        ],
      },
    });
    expect(publish).not.toHaveBeenCalled();
    release.resolve();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  });

  it('falls the original composite members into the conversation after send-now then stop (TS-69)', async () => {
    const enqueue = enqueueOk();
    const teardown = { commit: vi.fn(async () => true) };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
    });
    const first = {
      ...steering('queue-immediate-send', 'new-claim:A', 'A'),
      userMessageId: 'msg-user-v1-A' as const,
      messageKey: 'original:A',
      createdAt: 100,
      sourceMessageId: 'original-source-A',
      queueClaim: { itemId: 'composite-item', claimId: 'new-claim' },
    };
    const second = {
      ...steering('queue-immediate-send', 'new-claim:B', 'B'),
      userMessageId: 'msg-user-v1-B' as const,
      messageKey: 'original:B',
      createdAt: 14_100,
      requeueModel: { modelId: 'model-B' },
    };
    requeue.discard({
      ...batch([
        {
          ...steering('queue-immediate-send', 'new-claim', 'A\n\nB'),
          batchMembers: [first, second],
        },
      ]),
      cause: 'abort',
      abortReason: 'user_stop',
    });
    await requeue.drain();
    // The composite join dissolves at teardown: each original member keeps
    // its own identity and send time on the conversation lane.
    expect(teardown.commit).toHaveBeenCalledTimes(1);
    expect(teardown.commit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      messages: [first, second],
      onCommitted: expect.any(Function),
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('preserves attachments, display metadata and model override', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    requeue.discard(
      batch([
        {
          ...steering('paused-queue-composer', 'req-1', 'with payload'),
          message: {
            text: 'with payload',
            attachments: [
              {
                type: 'image',
                filePath: '/tmp/shot.png',
                fileName: 'shot.png',
                mimeType: 'image/png',
                assetId: 'asset-1',
              },
            ],
            model: { providerId: 'provider-x', modelId: 'external-assistant', variant: 'max' },
            quotedMessage: { text: 'quoted', senderName: 'Sam' },
          },
          delivery: { hideUserMessage: false, displayContent: 'shown text' },
        },
      ]),
    );

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          content: 'with payload',
          attachments: [
            {
              type: 'image',
              filePath: '/tmp/shot.png',
              fileName: 'shot.png',
              mimeType: 'image/png',
              assetId: 'asset-1',
            },
          ],
          hideUserMessage: false,
          displayContent: 'shown text',
          quotedMessage: { text: 'quoted', senderName: 'Sam' },
        }),
        model: { provider_id: 'provider-x', model_id: 'external-assistant', variant: 'max' },
      }),
    );
  });

  it('drops an all-non-user exit-boundary close batch without queueing or waking', async () => {
    // The exit-boundary close hands its whole unconsumed buffer over; entries
    // from non-user producers are never converted to queries.
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
    });

    requeue.discard(
      batch([
        steering('cron:job-1', 'cron-1', 'cron delivery stays dropped'),
        steering('task-parent', 'append-1', 'task append stays dropped'),
      ]),
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(enqueue).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('requeues terminal user steering only from a Turn whose work was closed', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async (_sessionId: string) => undefined) },
    });

    requeue.discard(batch([steering('mcode', 'tui-ordinary', 'stays with the terminal')]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(enqueue).not.toHaveBeenCalled();

    requeue.discard({
      ...batch([steering('mcode', 'tui-closed', 'What is 5 + 6?')]),
      cause: 'exit-close',
      workClosed: true,
    });
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });
});

describe('createSteeringRequeue Remote Control mark', () => {
  it('keeps the Remote Control mark of requeued steering alone, and of a batch only when every member has it', async () => {
    const remote = (key: string, text: string): AgentHostSteeringMessage => ({
      ...steering('composer-steer', key, text),
      provenance: {
        source: 'api',
        routingFingerprint: `api:${key}`,
        sourceContext: { remoteControl: true },
      },
    });
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });
    requeue.discard(batch([remote('A', 'alone')]));
    await requeue.drain();
    requeue.discard({
      ...batch([steering('composer-steer', 'B', 'local'), remote('C', 'phone')]),
      turnId: 'turn-2',
    });
    await requeue.drain();
    requeue.discard({
      ...batch([remote('D', 'phone 1'), remote('E', 'phone 2')]),
      turnId: 'turn-3',
    });
    await requeue.drain();
    // Dispatch reads the mark only from the queued message, not from the members' provenance.
    const [single, mixed, phone] = enqueue.mock.calls.map(([input]) => input);
    expect(single?.message.remoteControl).toBe(true);
    // A message typed on this computer keeps the turn interactive: it may still stop for the card.
    expect(mixed?.message).toMatchObject({ content: 'local\n\nphone' });
    expect(mixed?.message).not.toHaveProperty('remoteControl');
    expect(
      mixed?.immediateSendBatch?.members.map((member) => member.message.remoteControl),
    ).toEqual([undefined, true]);
    expect(phone?.message).toMatchObject({ content: 'phone 1\n\nphone 2', remoteControl: true });
  });
});

describe('Steering requeue handoff lifecycle', () => {
  it('publishes the queue wake only after commit and after the Turn released', async () => {
    const events: string[] = [];
    const release = deferredVoid();
    const enqueue = vi.fn(async (input: QueueEnqueueInput) => {
      events.push(`enqueue:${String(input.userMessageId)}`);
      return enqueueResult(input);
    });
    const publish = vi.fn(async (sessionId: string) => {
      events.push(`wake:${sessionId}`);
    });
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
    });

    requeue.discard({
      ...batch([
        steering('queue-immediate-send', 'item-1', 'first send-now'),
        steering('composer-steer', 'req-2', 'second composer steer'),
      ]),
      turnReleased: release.promise,
    });

    // Requeued items commit durably first; the wake must wait for the Turn to
    // release its Session ownership, or dispatch loses the admission race.
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(publish).not.toHaveBeenCalled();

    release.resolve();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(publish).toHaveBeenCalledWith('session-1');
    expect(events).toEqual(['enqueue:user-item-1', 'wake:session-1']);
  });

  it('publishes no wake when nothing could be requeued', async () => {
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts({
        requireMutableSession: vi.fn(async () => {
          throw new Error('session gone');
        }),
      }),
      released: { publish },
      logger: { warn: vi.fn() },
    });

    requeue.discard(batch([steering('queue-immediate-send', 'item-1', 'send-now')]));

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(publish).not.toHaveBeenCalled();
  });

  it('skips the wake and warns when the repo rejects every requeue enqueue', async () => {
    // A rejected enqueue returns undefined without persisting anything;
    // counting it as committed would wake the queue for a lost message.
    const logger = { warn: vi.fn() };
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue: vi.fn(async () => undefined) }),
      released: { publish },
      logger,
    });

    requeue.discard(batch([steering('queue-immediate-send', 'item-1', 'send-now')]));

    await waitFor(() => expect(logger.warn).toHaveBeenCalled());
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        producerIds: ['queue-immediate-send'],
      }),
      expect.any(String),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(publish).not.toHaveBeenCalled();
  });

  it('retains a failed hand-off for retry without waking or duplicating members (TS-51)', async () => {
    const enqueue = vi
      .fn<(input: QueueEnqueueInput) => Promise<QueueEnqueueResult | undefined>>()
      .mockRejectedValueOnce(new Error('disk temporarily unavailable'))
      .mockImplementation(async (input) => enqueueResult(input));
    const publish = vi.fn(async () => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
    });
    const release = deferredVoid();
    requeue.discard({
      ...batch([
        { ...steering('composer-steer', 'A', 'A'), createdAt: 10 },
        { ...steering('composer-steer', 'B', 'B'), createdAt: 14_010 },
      ]),
      turnReleased: release.promise,
    });
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(publish).not.toHaveBeenCalled();
    release.resolve();
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[1]);
  });

  it('swallows queue failures without breaking the Turn teardown path', async () => {
    const logger = { warn: vi.fn() };
    const requeue = createSteeringRequeue({
      queue: queuePorts({
        requireMutableSession: vi.fn(async () => {
          throw new Error('session gone');
        }),
      }),
      released: { publish: vi.fn(async () => undefined) },
      logger,
    });

    expect(() =>
      requeue.discard(batch([steering('queue-immediate-send', 'item-1', 'send-now')])),
    ).not.toThrow();
    // Losing user-visible steering content is a warn-level event and the
    // entry must identify the session and producers that lost work.
    await waitFor(() => expect(logger.warn).toHaveBeenCalled());
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        turnId: 'turn-1',
        producerIds: ['queue-immediate-send'],
      }),
      expect.any(String),
    );
  });
});

describe('createSteeringRequeue teardown fallback (Decision v5)', () => {
  it('returns the batch to the queue after bounded teardown retries fail (TS-70)', async () => {
    const logger = { warn: vi.fn() };
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const teardown = {
      commit: vi.fn(async () => {
        throw new Error('history write failed');
      }),
    };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
      teardown,
      logger,
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    // Losing an admitted user message outweighs the fall-to-session shape:
    // after bounded retries the batch goes back to the queue and warns.
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(teardown.commit).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', turnId: 'turn-1' }),
      expect.any(String),
    );
    await requeue.drain();
  });

  it('parks the fallback-requeued abort batch as queued without publishing a wake (TS-70)', async () => {
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const teardown = {
      commit: vi.fn(async () => {
        throw new Error('history write failed');
      }),
    };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
      teardown,
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    await requeue.drain();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A wake here would auto-dispatch the instruction the user just stopped.
    // The item stays queued and visible for a manual send instead.
    expect(publish).not.toHaveBeenCalled();
  });

  // Leaving the conversation (TUI `/clear`, switching Sessions) still stops the
  // live Turn and pauses at settlement exactly like Stop, so its fallback must too.
  it.each(['user_stop', 'session_leave'])(
    'restores the durable user-stop pause after a %s fallback requeue commits (TS-70)',
    async (abortReason) => {
      const enqueue = enqueueOk();
      const pauseIfPending = vi.fn(async () => ({ pendingCount: 1 }));
      const publish = vi.fn(async (_sessionId: string) => undefined);
      const teardown = {
        commit: vi.fn(async () => {
          throw new Error('history write failed');
        }),
      };
      const requeue = createSteeringRequeue({
        queue: queuePorts({ enqueue, pauseIfPending }),
        released: { publish },
        teardown,
        logger: { warn: vi.fn() },
      });

      requeue.discard({
        ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
        cause: 'abort',
        abortReason,
      });

      // The fallback lane re-parks the queue exactly like Stop over pending
      // items: settlement may have judged the pause with an empty queue before
      // this detached requeue landed. It still never wakes dispatch.
      await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(pauseIfPending).toHaveBeenCalledTimes(1));
      expect(pauseIfPending).toHaveBeenCalledWith({
        sessionId: 'session-1',
        cause: 'user-stop',
        triggerTurnId: 'turn-1',
      });
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it('requeues a lifecycle abort fallback without pausing the queue (TS-70)', async () => {
    const enqueue = enqueueOk();
    const pauseIfPending = vi.fn(async () => ({ pendingCount: 1 }));
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish: vi.fn(async () => undefined) },
      teardown: {
        commit: vi.fn(async () => {
          throw new Error('history write failed');
        }),
      },
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'interrupted instruction')]),
      cause: 'abort',
      abortReason: 'lifecycle',
    });

    // A runtime-driven abort is not the user walking away: settlement does not
    // pause for it, so neither may its steering fallback.
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    await requeue.drain();
    expect(pauseIfPending).not.toHaveBeenCalled();
  });
});

describe('createSteeringRequeue teardown fallback retries (Decision v5)', () => {
  it('keeps the fallback batch in the retry loop until the pause restore lands (TS-70)', async () => {
    const logger = { warn: vi.fn() };
    // Mirrors the repo's identity absorption (clientRequestId replay /
    // itemId restore): a retried enqueue of the same batch identity replaces
    // the row instead of adding a second queue entry.
    const queued = new Map<string, QueueEnqueueInput>();
    const enqueue = vi.fn(async (input: QueueEnqueueInput) => {
      queued.set(`${String(input.itemId)}:${String(input.clientRequestId)}`, input);
      return enqueueResult(input);
    });
    const pauseIfPending = vi
      .fn(async () => ({ pendingCount: 1 }))
      .mockRejectedValueOnce(new Error('pause lane unavailable'));
    const teardown = {
      commit: vi.fn(async () => {
        throw new Error('history write failed');
      }),
    };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
      logger,
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    // The enqueue landed but the user-stop pause did not: the batch must
    // stay un-settled so the existing pending/drain retry lanes restore the
    // pause — otherwise a later wake auto-dispatches the instruction the
    // user just stopped, with no retry left to prevent it.
    await waitFor(() => expect(pauseIfPending).toHaveBeenCalledTimes(1));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', turnId: 'turn-1' }),
      expect.any(String),
    );
    await requeue.drain();
    expect(pauseIfPending).toHaveBeenCalledTimes(2);
    // The retry replays the identical batch identity; the queue absorbs it
    // into the same entry, so the panel still shows one parked item.
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[1]);
    expect(queued.size).toBe(1);
    // The pause landed: the batch settles and later drains find nothing.
    await requeue.drain();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(pauseIfPending).toHaveBeenCalledTimes(2);
  });

  it('never settles or throws while the pause restore keeps failing (TS-70)', async () => {
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const pauseIfPending = vi.fn(async () => {
      throw new Error('pause lane unavailable');
    });
    const teardown = {
      commit: vi.fn(async () => {
        throw new Error('history write failed');
      }),
    };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish },
      teardown,
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    // Status quo: each drain retries the identical hand-off once and leaves
    // the batch pending — never a throw, never a premature settle, never a
    // wake. A shutdown drain that ends here leaves the durable queued row
    // without its pause; the in-memory retry dies with the process.
    await waitFor(() => expect(pauseIfPending).toHaveBeenCalledTimes(1));
    await requeue.drain();
    await requeue.drain();
    expect(pauseIfPending).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[1]);
    expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[2]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('degrades to the queue lane with a warn when no teardown sink is wired', async () => {
    const logger = { warn: vi.fn() };
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      logger,
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', turnId: 'turn-1' }),
      expect.any(String),
    );
  });

  it('leaves the wake lane intact for an exit-boundary close discard (TS-64)', async () => {
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const pauseIfPending = vi.fn(async () => ({ pendingCount: 0 }));
    const requeue = createSteeringRequeue({
      queue: queuePorts({ pauseIfPending }),
      released: { publish },
    });

    requeue.discard(batch([steering('composer-steer', 'req-1', 'follow-up query')]));

    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    // Exit-close keeps the v2 lane: requeue + wake, never a stop pause.
    expect(pauseIfPending).not.toHaveBeenCalled();
  });

  it("keeps a batch of only Mini App steering the Mini App's, out of the editable queue", async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });
    const miniApp = (key: string): AgentHostSteeringMessage => ({
      ...steering('miniapp-steer', key, `mini app ${key}`),
      provenance: { source: 'miniapp', routingFingerprint: `miniapp:${key}` },
    });

    requeue.discard(batch([miniApp('m1')]));
    requeue.discard({
      ...batch([miniApp('m2'), steering('composer-steer', 'u1', 'user text')]),
      turnId: 'turn-2',
    });

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    expect(enqueue.mock.calls.map(([input]) => input.source)).toEqual(['miniapp', 'api']);
  });
});

describe('createSteeringRequeue partial teardown commit (TS-77)', () => {
  it('requeues only the unpersisted suffix after a partial teardown commit (TS-77)', async () => {
    const enqueue = enqueueOk();
    const projectDisplay = vi.fn(
      async (_input: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly message: AgentHostSteeringMessage;
      }) => undefined,
    );
    // The second message's canonical write fails persistently: the first
    // message is already durable in the conversation when the fallback runs.
    const append = vi.fn(async (change: unknown) => {
      if (JSON.stringify(change).includes('second message')) {
        throw new Error('history lane closed');
      }
      return { revision: 'rev', messages: [], identityVector: [] };
    });
    const teardown = createSteeringTeardownCommit({
      projectDisplay,
      canonicalHistory: {
        inspectActive: vi.fn(async () => ({ revision: 'rev', messages: [], identityVector: [] })),
        append,
      },
      logger: { warn: vi.fn() },
    });
    const commit = vi.fn(teardown.commit);
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown: { commit },
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([
        { ...steering('composer-steer', 'A', 'first message'), createdAt: 100 },
        { ...steering('composer-steer', 'B', 'second message'), createdAt: 200 },
        { ...steering('composer-steer', 'C', 'third message'), createdAt: 300 },
      ]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    // The committed first message stays fallen in the conversation; the
    // fallback batch (and its immediateSendBatch members) carries only the
    // unpersisted suffix, so a later dispatch cannot duplicate identities.
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({
      message: { content: 'second message\n\nthird message' },
      immediateSendBatch: {
        members: [
          { userMessageId: 'user-B', message: { content: 'second message' } },
          { userMessageId: 'user-C', message: { content: 'third message' } },
        ],
      },
    });
    expect(JSON.stringify(enqueue.mock.calls[0]?.[0])).not.toContain('first message');
    // Retries resume from the failure position instead of replaying the
    // already-committed prefix.
    expect(commit.mock.calls.map(([input]) => input.messages.map((m) => m.idempotencyKey))).toEqual(
      [
        ['A', 'B', 'C'],
        ['B', 'C'],
      ],
    );
    expect(
      projectDisplay.mock.calls.filter(([input]) => input.message.idempotencyKey === 'A'),
    ).toHaveLength(1);
    await requeue.drain();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('replays only the trimmed suffix when the pause retry re-runs the fallback (TS-77)', async () => {
    const enqueue = enqueueOk();
    const pauseIfPending = vi
      .fn(async () => ({ pendingCount: 1 }))
      .mockRejectedValueOnce(new Error('pause lane unavailable'));
    let attempts = 0;
    const commit = vi.fn(async (input: TeardownCommitInput) => {
      attempts += 1;
      if (attempts === 1) input.onCommitted?.(input.messages[0]!);
      return false;
    });
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish: vi.fn(async () => undefined) },
      teardown: { commit },
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([
        { ...steering('composer-steer', 'A', 'fallen first'), createdAt: 100 },
        { ...steering('composer-steer', 'B', 'unpersisted second'), createdAt: 200 },
      ]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(pauseIfPending).toHaveBeenCalledTimes(1));
    await requeue.drain();
    // The pause retry re-runs the fallback with the already-trimmed suffix:
    // no third conversation commit, no replay of the fallen prefix.
    expect(commit.mock.calls.map(([input]) => input.messages.map((m) => m.idempotencyKey))).toEqual(
      [['A', 'B'], ['B']],
    );
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[1]);
    expect(JSON.stringify(enqueue.mock.calls[1]?.[0])).not.toContain('fallen first');
    expect(pauseIfPending).toHaveBeenCalledTimes(2);
    await requeue.drain();
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('settles without requeue or pause when the progress covers every message', async () => {
    const enqueue = enqueueOk();
    const pauseIfPending = vi.fn(async () => ({ pendingCount: 0 }));
    // The sink reported failure after the last message committed: nothing is
    // left to requeue, so the batch counts as fallen (no queue item, no pause).
    const commit = vi.fn(async (input: TeardownCommitInput) => {
      for (const message of input.messages) input.onCommitted?.(message);
      return false;
    });
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish: vi.fn(async () => undefined) },
      teardown: { commit },
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([
        steering('composer-steer', 'A', 'first'),
        steering('composer-steer', 'B', 'second'),
      ]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await requeue.drain();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(pauseIfPending).not.toHaveBeenCalled();
  });

  it('keeps the full batch for the fallback when the progress report is malformed', async () => {
    const enqueue = enqueueOk();
    const commit = vi.fn(async (input: TeardownCommitInput) => {
      // A foreign progress report must degrade to the whole-batch requeue
      // (a duplicate beats a dropped user message), never throw.
      input.onCommitted?.(undefined as never);
      input.onCommitted?.({} as never);
      return false;
    });
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown: { commit },
      logger: { warn: vi.fn() },
    });

    requeue.discard({
      ...batch([
        steering('composer-steer', 'A', 'first'),
        steering('composer-steer', 'B', 'second'),
      ]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({
      immediateSendBatch: {
        members: [{ userMessageId: 'user-A' }, { userMessageId: 'user-B' }],
      },
    });
  });

  it('settles only the fully committed batch after a partial merged pre-release commit (TS-77)', async () => {
    const enqueue = enqueueOk();
    const release = deferredVoid();
    let firstAttempt = true;
    const commit = vi.fn(async (input: TeardownCommitInput) => {
      if (firstAttempt) {
        firstAttempt = false;
        input.onCommitted?.(input.messages[0]!);
      }
      return false;
    });
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown: { commit },
      logger: { warn: vi.fn() },
    });
    const later = { ...steering('composer-steer', 'B', 'sent second'), createdAt: 14_100 };
    const earlier = { ...steering('composer-steer', 'A', 'sent first'), createdAt: 100 };
    requeue.discard({
      ...batch([later]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: release.promise,
    });
    requeue.discard({
      ...batch([earlier]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: release.promise,
    });

    await requeue.commitDiscardedBeforeRelease({ sessionId: 'session-1', turnId: 'turn-1' });
    release.resolve();

    // The earlier message fell into the conversation during the merged
    // commit; only the still-unpersisted batch returns to the queue.
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({
      immediateSendBatch: { members: [{ userMessageId: 'user-B' }] },
    });
    expect(JSON.stringify(enqueue.mock.calls[0]?.[0])).not.toContain('sent first');
    await requeue.drain();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('createSteeringRequeue pre-release commit (Decision v5)', () => {
  it('merges pending teardown batches of the Turn into one send-ordered commit before release (TS-75/76)', async () => {
    const enqueue = enqueueOk();
    const teardown = { commit: vi.fn(async () => true) };
    const release = deferredVoid();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
    });
    const later = { ...steering('composer-steer', 'B', 'sent second'), createdAt: 14_100 };
    const earlier = { ...steering('composer-steer', 'A', 'sent first'), createdAt: 100 };
    // restore+abort discards the later-admitted batch first (TS-76).
    requeue.discard({
      ...batch([later]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: release.promise,
    });
    requeue.discard({
      ...batch([earlier]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: release.promise,
    });

    await requeue.commitDiscardedBeforeRelease({ sessionId: 'session-1', turnId: 'turn-1' });

    // One merged commit, canonical order = send order, before release resolves.
    expect(teardown.commit).toHaveBeenCalledTimes(1);
    expect(teardown.commit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      messages: [earlier, later],
      onCommitted: expect.any(Function),
    });
    release.resolve();
    await requeue.drain();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The detached post-release lane finds nothing left to commit.
    expect(teardown.commit).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('never blocks release beyond its bound when the teardown sink hangs (TS-75)', async () => {
    const gate = deferredVoid();
    const teardown = { commit: vi.fn(() => gate.promise.then(() => true)) };
    const requeue = createSteeringRequeue({
      queue: queuePorts(),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
    });

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'slow sink')]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: deferredVoid().promise,
    });

    // Resolves despite the hung sink: the release must never wait forever.
    await requeue.commitDiscardedBeforeRelease({
      sessionId: 'session-1',
      turnId: 'turn-1',
      timeoutMs: 5,
    });
    expect(teardown.commit).toHaveBeenCalledTimes(1);
    gate.resolve();
    await requeue.drain();
  });

  it('ignores exit-close batches and other Turns', async () => {
    const teardown = { commit: vi.fn(async () => true) };
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
    });

    requeue.discard(batch([steering('composer-steer', 'req-1', 'follow-up query')]));
    requeue.discard({
      ...batch([steering('composer-steer', 'req-2', 'other turn')]),
      turnId: 'turn-2',
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: deferredVoid().promise,
    });

    await requeue.commitDiscardedBeforeRelease({ sessionId: 'session-1', turnId: 'turn-1' });

    expect(teardown.commit).not.toHaveBeenCalled();
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });
});

describe('createSteeringRequeue pending durability probe', () => {
  it('reports a Turn batch as pending until it is durable in the conversation', async () => {
    const commit = vi.fn(async () => false);
    const requeue = createSteeringRequeue({
      queue: queuePorts(),
      released: { publish: vi.fn(async () => undefined) },
      teardown: { commit },
    });
    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-1' })).toBe(false);

    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'stopped instruction')]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: deferredVoid().promise,
    });

    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-1' })).toBe(true);
    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-2' })).toBe(false);
    // A failed commit leaves the batch unpersisted.
    await requeue.commitDiscardedBeforeRelease({ sessionId: 'session-1', turnId: 'turn-1' });
    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-1' })).toBe(true);

    commit.mockResolvedValueOnce(true);
    await requeue.commitDiscardedBeforeRelease({ sessionId: 'session-1', turnId: 'turn-1' });
    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-1' })).toBe(false);
  });

  it('reports an exit-close batch as pending until the Queue holds it', async () => {
    const enqueue = deferredVoid();
    const requeue = createSteeringRequeue({
      queue: queuePorts({
        enqueue: vi.fn(async (input: QueueEnqueueInput) => {
          await enqueue.promise;
          return enqueueResult(input);
        }),
      }),
      released: { publish: vi.fn(async () => undefined) },
    });

    requeue.discard(batch([steering('composer-steer', 'req-1', 'follow-up query')]));

    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-1' })).toBe(true);
    enqueue.resolve();
    await requeue.drain();
    expect(requeue.hasPendingForTurn({ sessionId: 'session-1', turnId: 'turn-1' })).toBe(false);
  });
});

describe('createSteeringRequeue shutdown drain', () => {
  it('drain waits for a scheduled requeue to finish persisting', async () => {
    const gate = deferredVoid();
    const enqueue = vi.fn(async (input: QueueEnqueueInput) => {
      await gate.promise;
      return enqueueResult(input);
    });
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    requeue.discard(batch([steering('composer-steer', 'req-1', 'must land before close')]));
    let drained = false;
    const draining = requeue.drain().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The enqueue is still in flight: shutdown must keep waiting so the
    // database cannot close under an acknowledged user message.
    expect(drained).toBe(false);

    gate.resolve();
    await draining;
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('drain does not wait for the wake that awaits the Turn release', async () => {
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts(),
      released: { publish },
    });

    // A shutdown abort that hits the drain timeout never resolves the
    // release promise; the drain must still settle on persistence alone.
    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'persisted, wake pending')]),
      turnReleased: deferredVoid().promise,
    });

    await requeue.drain();
    expect(publish).not.toHaveBeenCalled();
  });

  it('drain resolves immediately when nothing was scheduled', async () => {
    const requeue = createSteeringRequeue({
      queue: queuePorts(),
      released: { publish: vi.fn(async () => undefined) },
    });
    await requeue.drain();
  });

  it('drain forces the fall-to-session commit for a never-released shutdown abort (TS-65)', async () => {
    const enqueue = enqueueOk();
    const teardown = { commit: vi.fn(async () => true) };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
    });

    // A shutdown abort that hits the drain timeout never resolves the
    // release promise; the conversation commit must still land before the
    // database closes so the restarted process shows the message in place.
    requeue.discard({
      ...batch([steering('composer-steer', 'req-1', 'must land before close')]),
      cause: 'abort',
      abortReason: 'runtime-shutdown',
      turnReleased: deferredVoid().promise,
    });

    await requeue.drain();
    expect(teardown.commit).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('createSteeringRequeue teardown fall-to-session (Decision v5)', () => {
  it('commits an aborted batch into the conversation instead of the queue (TS-61)', async () => {
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const teardown = { commit: vi.fn(async () => true) };
    const release = deferredVoid();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
      teardown,
    });
    const first = steering('queue-immediate-send', 'steer-1', 'send now');
    const second = steering('composer-steer', 'steer-2', 'follow-up');

    requeue.discard({
      ...batch([first, second]),
      cause: 'abort',
      abortReason: 'user_stop',
      turnReleased: release.promise,
    });

    // The conversation commit must wait for the Turn settlement: an earlier
    // append would race the abort reconcile of the assistant tail.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(teardown.commit).not.toHaveBeenCalled();

    release.resolve();
    await waitFor(() => expect(teardown.commit).toHaveBeenCalledTimes(1));
    expect(teardown.commit).toHaveBeenCalledWith({
      sessionId: 'session-1',
      turnId: 'turn-1',
      messages: [
        { ...first, createdAt: expect.any(Number) },
        { ...second, createdAt: expect.any(Number) },
      ],
      onCommitted: expect.any(Function),
    });
    await requeue.drain();
    // Fall-to-session replaces the queue lane entirely: no queued item, no
    // steer-driven queue pause (that restore stays on the fallback lane) and
    // no wake that would start a new Turn.
    expect(enqueue).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('createSteeringRequeue AskUser v2 answers', () => {
  it.each(['user_stop', 'runtime_shutdown'])(
    'keeps a questionnaire answer on %s and still drops other machine steering',
    async (abortReason) => {
      const enqueue = enqueueOk();
      const teardown = { commit: vi.fn(async () => true) };
      const release = deferredVoid();
      const requeue = createSteeringRequeue({
        queue: queuePorts({ enqueue }),
        released: { publish: vi.fn(async (_sessionId: string) => undefined) },
        teardown,
      });
      const answer = steering('questionnaire-reply', 'ask_1', '<questionnaire-response/>');

      requeue.discard({
        ...batch([steering('cron:job-1', 'cron-1', 'cron delivery stays dropped'), answer]),
        cause: 'abort',
        abortReason,
        turnReleased: release.promise,
      });
      release.resolve();

      await waitFor(() => expect(teardown.commit).toHaveBeenCalledTimes(1));
      expect(teardown.commit).toHaveBeenCalledWith(
        expect.objectContaining({ messages: [{ ...answer, createdAt: expect.any(Number) }] }),
      );
      await requeue.drain();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it('keeps an answer returned by a final close when no further model request can consume it', async () => {
    const enqueue = enqueueOk();
    const release = deferredVoid();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });
    requeue.discard({
      ...batch([steering('questionnaire-reply', 'ask_1', 'answer')]),
      cause: 'exit-close',
      workClosed: true,
      turnReleased: release.promise,
    });
    release.resolve();
    await requeue.drain();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ content: 'answer' }) }),
    );
  });
});

describe('createSteeringRequeue questionnaire answer tagging (spec 12.4)', () => {
  const answerOrigin = {
    kind: 'questionnaire-response',
    requestId: 'ask_1',
    mode: 'questionnaire',
    purpose: 'ordinary',
  };
  function answerSteering(): AgentHostSteeringMessage {
    return {
      ...steering('questionnaire-reply', 'ask_1', '<questionnaire-response/>'),
      genuineUserQueryText: '',
      provenance: {
        source: 'questionnaire',
        routingFingerprint: 'questionnaire:ask_1',
        sourceContext: { origin: answerOrigin },
      },
    };
  }

  async function requeueClosed(messages: readonly AgentHostSteeringMessage[]) {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });
    requeue.discard({ ...batch(messages), cause: 'exit-close', workClosed: true });
    await requeue.drain();
    return firstEnqueued(enqueue);
  }

  it('keeps a requeued answer an answer, not typed input, though the queue source is api', async () => {
    const input = await requeueClosed([answerSteering()]);
    expect(input.source).toBe('api');
    expect(input.message.origin).toEqual(answerOrigin);
    expect(resolveMessageAuthorship({ source: input.source!, origin: input.message.origin })).toBe(
      'questionnaire_answer',
    );
    const [member] = input.immediateSendBatch!.members;
    expect(member!.provenance).toMatchObject({
      source: 'questionnaire',
      sourceContext: { origin: answerOrigin },
    });
  });

  it('preserves unattended on a requeued automatic-timeout questionnaire answer and mixed batch', async () => {
    const autoAnswer: AgentHostSteeringMessage = {
      ...answerSteering(),
      provenance: {
        source: 'questionnaire',
        routingFingerprint: 'questionnaire:ask_auto',
        sourceContext: { origin: answerOrigin, unattended: true },
      },
    };
    const single = await requeueClosed([autoAnswer]);
    expect(single.message.unattended).toBe(true);
    expect(single.immediateSendBatch?.members[0]?.message.unattended).toBe(true);

    const mixed = await requeueClosed([
      autoAnswer,
      steering('composer-steer', 'user_1', 'follow up'),
    ]);
    expect(mixed.message.unattended).toBe(true);
    expect(mixed.immediateSendBatch?.members.map((m) => m.message.unattended)).toEqual([
      true,
      undefined,
    ]);
  });

  it('keeps each member of a mixed requeued batch on its own authorship', async () => {
    const input = await requeueClosed([
      answerSteering(),
      steering('composer-steer', 'user_1', '顺便看下 Q'),
    ]);
    const members = input.immediateSendBatch!.members;
    expect(
      members.map((member) =>
        resolveMessageAuthorship({
          source: member.provenance.source,
          origin: member.provenance.sourceContext?.origin ?? member.message.origin,
        }),
      ),
    ).toEqual(['questionnaire_answer', 'typed']);
    // The Turn that replays the batch is judged by its members, not the composer envelope.
    expect(
      resolveTurnWakeReasons({
        input: { text: input.message.content },
        provenance: { source: input.source!, routingFingerprint: 'requeue' },
        immediateSendBatch: {
          id: input.immediateSendBatch!.id,
          members: members.map((member) => ({
            input: { text: member.message.content },
            genuineUserQueryText: '',
            userMessageId: member.userMessageId,
            messageKey: member.messageKey,
            createdAt: member.createdAt,
            provenance: member.provenance,
          })),
        },
      }),
    ).toEqual(['user', 'user_answer']);
  });
});

describe('createSteeringRequeue merged IM follow-ups (channel-steer)', () => {
  it.each([
    { cause: 'abort', abortReason: 'user_stop' },
    { cause: 'abort', abortReason: 'runtime-shutdown' },
    { cause: 'abort', abortReason: 'lease-lost' },
    { cause: 'abnormal-seal' },
  ] as const)(
    'falls an unread IM follow-up into the conversation on $cause $abortReason',
    async (teardownCause) => {
      const enqueue = enqueueOk();
      const publish = vi.fn(async (_sessionId: string) => undefined);
      const teardown = { commit: vi.fn(async () => true) };
      const logger = { info: vi.fn(), warn: vi.fn() };
      const requeue = createSteeringRequeue({
        queue: queuePorts({ enqueue }),
        released: { publish },
        teardown,
        logger,
      });
      const followUp = imSteering('evt-2', 'IM follow-up');

      requeue.discard({
        ...batch([steering('cron:job-1', 'cron-1', 'cron delivery stays dropped'), followUp]),
        ...teardownCause,
      });
      await requeue.drain();

      // Acknowledged to IM as received: it lands in the conversation, with no
      // queue item, no wake and so no new Turn or IM reply.
      expect(teardown.commit).toHaveBeenCalledTimes(1);
      expect(teardown.commit).toHaveBeenCalledWith(
        expect.objectContaining({ messages: [{ ...followUp, createdAt: expect.any(Number) }] }),
      );
      expect(enqueue).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session-1',
          turnId: 'turn-1',
          cause: teardownCause.cause,
          producerIds: ['channel-steer'],
          route: 'teardown',
        }),
        'Unconsumed steering kept at Turn teardown',
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ producerIds: ['channel-steer'], route: 'teardown' }),
        'Unconsumed steering committed into the conversation',
      );
    },
  );

  it('forces the conversation commit at shutdown drain when the Turn never releases', async () => {
    const teardown = { commit: vi.fn(async () => true) };
    const requeue = createSteeringRequeue({
      queue: queuePorts(),
      released: { publish: vi.fn(async () => undefined) },
      teardown,
    });

    requeue.discard({
      ...batch([imSteering('evt-2', 'IM follow-up')]),
      cause: 'abort',
      abortReason: 'runtime-shutdown',
      turnReleased: deferredVoid().promise,
    });

    await requeue.drain();
    expect(teardown.commit).toHaveBeenCalledTimes(1);
  });

  it('requeues follow-ups of a work-closed Turn with their IM source and latest channel context', async () => {
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const logger = { info: vi.fn(), warn: vi.fn() };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
      logger,
    });

    requeue.discard({
      ...batch([
        imSteering('evt-2', 'first follow-up'),
        imSteering('evt-3', 'second follow-up', { ...imChat, sourceMessageId: 'evt-3' }),
      ]),
      cause: 'exit-close',
      workClosed: true,
    });
    await requeue.drain();

    // The follow-up Turn must reply in IM like an IM submit: channel source on
    // the item and the members, plus the latest event's channel context.
    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('channel:feishu');
    expect(input.message).toMatchObject({
      content: 'first follow-up\n\nsecond follow-up',
      channelContext: { ...imChat, sourceMessageId: 'evt-3' },
    });
    expect(input.immediateSendBatch?.members.map((member) => member.provenance.source)).toEqual([
      'channel:feishu',
      'channel:feishu',
    ]);
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        producerIds: ['channel-steer', 'channel-steer'],
        route: 'requeue',
        source: 'channel:feishu',
        channelContext: true,
      }),
      'Unconsumed steering returned to the Session queue',
    );
  });

  it('keeps the composer source for a work-closed batch that mixes IM and desktop steering', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    requeue.discard({
      ...batch([
        imSteering('evt-2', 'IM follow-up'),
        steering('composer-steer', 'req-1', 'desktop steer'),
      ]),
      cause: 'exit-close',
      workClosed: true,
    });
    await requeue.drain();

    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('api');
    expect(input.message).not.toHaveProperty('channelContext');
  });

  it('keeps the composer source when same-source follow-ups come from different chats', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    requeue.discard({
      ...batch([
        imSteering('evt-2', 'chat A'),
        imSteering('evt-3', 'chat B', { ...imChat, chatId: 'oc_chat_b' }),
      ]),
      cause: 'exit-close',
      workClosed: true,
    });
    await requeue.drain();

    expect(firstEnqueued(enqueue).source).toBe('api');
    expect(firstEnqueued(enqueue).message).not.toHaveProperty('channelContext');
  });

  it('returns a follow-up to the queue with its IM origin after teardown commits keep failing', async () => {
    const enqueue = enqueueOk();
    const pauseIfPending = vi.fn(async () => ({ pendingCount: 1 }));
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const teardown = { commit: vi.fn(async () => false) };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish },
      teardown,
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    requeue.discard({
      ...batch([imSteering('evt-2', 'IM follow-up')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    // Last resort after bounded retries: same IM-origin rule, parked behind
    // the user-stop pause and never woken.
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    await requeue.drain();
    expect(teardown.commit).toHaveBeenCalledTimes(2);
    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('channel:feishu');
    expect(input.message.channelContext).toEqual(imChat);
    expect(pauseIfPending).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  });
});

const imChat = {
  platform: 'feishu',
  chatType: 'p2p',
  chatId: 'oc_chat_a',
  senderId: 'ou_user',
  clientName: 'feishu:mavis',
  sourceMessageId: 'evt-2',
};

/** Same shape the IM ingress steers with: channel source + context on both carriers. */
function imSteering(
  eventId: string,
  text: string,
  channelContext: typeof imChat = imChat,
): DiscardedSteeringBatch['messages'][number] {
  return {
    ...steering('channel-steer', `channel-inbound:feishu:${eventId}`, text),
    message: { text, channelContext },
    provenance: {
      source: 'channel:feishu',
      routingFingerprint: `channel:${eventId}`,
      sourceContext: { channelContext },
    },
  };
}

function firstEnqueued(enqueue: { readonly mock: { readonly calls: QueueEnqueueInput[][] } }) {
  const input = enqueue.mock.calls[0]?.[0];
  if (!input) throw new Error('Nothing was returned to the queue');
  return input;
}

const imAnswerOrigin = {
  kind: 'questionnaire-response',
  mode: 'questionnaire',
  purpose: 'ordinary',
} as const;

/**
 * The shape AskUser v2 delivery builds for an answer whose questionnaire record
 * carried an IM origin: source=questionnaire, the ordinary answer origin, and
 * the original channel context on the message.
 */
function imAnswerSteering(
  requestId: string,
  text: string,
  channelContext: Record<string, unknown> = imChat,
  options: { readonly contextOnProvenance?: boolean } = {},
): AgentHostSteeringMessage {
  return {
    ...steering('questionnaire-reply', requestId, text),
    genuineUserQueryText: '',
    message: options.contextOnProvenance
      ? { text }
      : { text, channelContext: channelContext as never },
    provenance: {
      source: 'questionnaire',
      routingFingerprint: `questionnaire:${requestId}`,
      sourceContext: {
        origin: { ...imAnswerOrigin, requestId },
        ...(options.contextOnProvenance ? { channelContext } : {}),
      },
    },
  };
}

/**
 * Mirrors the repo's front placement: an insert and a clientRequestId replay both
 * prepend, and a replay absorbs into the existing row instead of adding a second
 * one. rows is the queue in dispatch order (index 0 is the head).
 */
function frontPlacementQueue() {
  const rows: QueueEnqueueInput[] = [];
  const byClientRequestId = new Map<string, QueueEnqueueInput>();
  const enqueue = vi.fn(async (input: QueueEnqueueInput) => {
    const key = input.clientRequestId;
    const existing = key === undefined ? undefined : byClientRequestId.get(key);
    if (existing) {
      const index = rows.indexOf(existing);
      if (index >= 0) rows.splice(index, 1);
      rows.unshift(existing);
      return enqueueResult(input);
    }
    const row = { ...input };
    if (key !== undefined) byClientRequestId.set(key, row);
    rows.unshift(row);
    return enqueueResult(input);
  });
  return { enqueue, rows, byClientRequestId };
}

/**
 * The enqueue spy the requeue lane is driven with. A rejecting stub resolves
 * `undefined`; `firstEnqueued` reads the recorded calls.
 */
type EnqueueSpy = {
  (input: QueueEnqueueInput): Promise<QueueEnqueueResult | undefined>;
  readonly mock: { readonly calls: QueueEnqueueInput[][] };
};

/** Exit-close discards of a work-closed Turn, drained so every group is durable. */
async function drainClosedRequeue(
  messages: readonly AgentHostSteeringMessage[],
  queue: { readonly enqueue?: EnqueueSpy } = {},
) {
  const enqueue = queue.enqueue ?? enqueueOk();
  const publish = vi.fn(async (_sessionId: string) => undefined);
  const requeue = createSteeringRequeue({
    queue: queuePorts({ enqueue }),
    released: { publish },
  });
  requeue.discard({ ...batch(messages), cause: 'exit-close', workClosed: true });
  await requeue.drain();
  return { enqueue, publish, requeue };
}

describe('createSteeringRequeue IM AskUser v2 answer origin', () => {
  it('returns one IM answer to its own chat as a questionnaire item, not typed IM input', async () => {
    const { enqueue } = await drainClosedRequeue([imAnswerSteering('ask_1', '<answer/>')]);

    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = firstEnqueued(enqueue);
    // questionnaire is what channel routing resolves back to the IM chat; an api
    // envelope would replay the answer as ordinary composer input.
    expect(input.source).toBe('questionnaire');
    expect(input.message.channelContext).toEqual(imChat);
    expect(input.message.origin).toEqual({ ...imAnswerOrigin, requestId: 'ask_1' });
    const [member] = input.immediateSendBatch!.members;
    // The next Turn's canonical input is built from the member message, so the
    // context has to live there and not only on the member provenance.
    expect(member!.message.channelContext).toEqual(imChat);
    expect(member!.provenance).toMatchObject({ source: 'questionnaire' });
    expect(
      resolveMessageAuthorship({
        source: member!.provenance.source,
        origin: member!.provenance.sourceContext?.origin,
      }),
    ).toBe('questionnaire_answer');
  });

  it('reads the answer context from the provenance when the message carries none', async () => {
    const { enqueue } = await drainClosedRequeue([
      imAnswerSteering('ask_1', '<answer/>', imChat, { contextOnProvenance: true }),
    ]);

    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('questionnaire');
    expect(input.message.channelContext).toEqual(imChat);
  });

  it('batches same-chat answers into one item and keeps the latest reply context', async () => {
    const { enqueue } = await drainClosedRequeue([
      imAnswerSteering('ask_1', 'first answer'),
      imAnswerSteering('ask_2', 'second answer', { ...imChat, sourceMessageId: 'evt-9' }),
    ]);

    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('questionnaire');
    expect(input.message.channelContext).toEqual({ ...imChat, sourceMessageId: 'evt-9' });
    expect(input.immediateSendBatch!.members.map((member) => member.message.content)).toEqual([
      'first answer',
      'second answer',
    ]);
    expect(
      input.immediateSendBatch!.members.map((member) => member.message.channelContext),
    ).toEqual([imChat, { ...imChat, sourceMessageId: 'evt-9' }]);
  });

  it('batches a same-target IM follow-up with an answer on each member own source', async () => {
    const { enqueue } = await drainClosedRequeue([
      imSteering('evt-2', 'IM follow-up'),
      imAnswerSteering('ask_1', '<answer/>'),
    ]);

    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('questionnaire');
    expect(input.message.channelContext).toEqual(imChat);
    const members = input.immediateSendBatch!.members;
    expect(members.map((member) => member.provenance.source)).toEqual([
      'channel:feishu',
      'questionnaire',
    ]);
    expect(members.map((member) => member.message.content)).toEqual(['IM follow-up', '<answer/>']);
    expect(members.every((member) => member.message.channelContext !== undefined)).toBe(true);
  });

  it('leaves a desktop-only answer batch on the composer source', async () => {
    const desktopAnswer: AgentHostSteeringMessage = {
      ...steering('questionnaire-reply', 'ask_1', '<answer/>'),
      genuineUserQueryText: '',
      provenance: {
        source: 'questionnaire',
        routingFingerprint: 'questionnaire:ask_1',
        sourceContext: { origin: { ...imAnswerOrigin, requestId: 'ask_1' } },
      },
    };
    const { enqueue } = await drainClosedRequeue([desktopAnswer]);

    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('api');
    expect(input.message).not.toHaveProperty('channelContext');
    expect(input.immediateSendBatch!.members[0]!.message).not.toHaveProperty('channelContext');
    expect(input.message.origin).toEqual({ ...imAnswerOrigin, requestId: 'ask_1' });
  });
});

describe('createSteeringRequeue IM AskUser v2 answer grouping', () => {
  it('splits an IM answer from desktop steering without broadcasting either way', async () => {
    const front = frontPlacementQueue();
    await drainClosedRequeue(
      [
        imAnswerSteering('ask_1', '<answer/>'),
        steering('composer-steer', 'req-1', 'desktop steer'),
      ],
      { enqueue: front.enqueue },
    );

    expect(front.enqueue).toHaveBeenCalledTimes(2);
    const [head, next] = front.rows;
    // Front placement prepends, so the batch is persisted last-first and the queue
    // still runs it in the original send order.
    expect(head!.message.content).toBe('<answer/>');
    expect(head!.source).toBe('questionnaire');
    expect(head!.message.channelContext).toEqual(imChat);
    expect(next!.message.content).toBe('desktop steer');
    expect(next!.source).toBe('api');
    expect(next!.message).not.toHaveProperty('channelContext');
    expect(
      next!.immediateSendBatch!.members.every(
        (member) => member.message.channelContext === undefined,
      ),
    ).toBe(true);
  });

  it('splits answers of different chats and threads into their own reply targets', async () => {
    const front = frontPlacementQueue();
    const otherChat = { ...imChat, chatId: 'oc_chat_b', sourceMessageId: 'evt-b' };
    const otherThread = { ...imChat, threadId: 'thread-1' };
    await drainClosedRequeue(
      [
        imAnswerSteering('ask_1', 'chat A', imChat),
        imAnswerSteering('ask_2', 'chat B', otherChat),
        imAnswerSteering('ask_3', 'thread', otherThread),
      ],
      { enqueue: front.enqueue },
    );

    expect(front.enqueue).toHaveBeenCalledTimes(3);
    expect(front.rows.map((row) => row.message.content)).toEqual(['chat A', 'chat B', 'thread']);
    expect(front.rows.map((row) => row.message.channelContext)).toEqual([
      imChat,
      otherChat,
      otherThread,
    ]);
    expect(new Set(front.rows.map((row) => row.clientRequestId)).size).toBe(3);
  });

  it('splits two adjacent answers of one chat that differ only by thread', async () => {
    const front = frontPlacementQueue();
    await drainClosedRequeue(
      [
        imAnswerSteering('ask_1', 'root', imChat),
        imAnswerSteering('ask_2', 'thread', { ...imChat, threadId: 'thread-1' }),
      ],
      { enqueue: front.enqueue },
    );

    expect(front.enqueue).toHaveBeenCalledTimes(2);
    expect(front.rows.map((row) => row.message.content)).toEqual(['root', 'thread']);
    expect(front.rows.map((row) => row.message.channelContext?.threadId)).toEqual([
      undefined,
      'thread-1',
    ]);
  });

  it('treats a blank thread as the conversation root rather than its own target', async () => {
    const { enqueue } = await drainClosedRequeue([
      imAnswerSteering('ask_1', 'no thread', imChat),
      imAnswerSteering('ask_2', 'blank thread', { ...imChat, threadId: '  ' }),
    ]);

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(firstEnqueued(enqueue).source).toBe('questionnaire');
  });

  it('never duplicates or reorders a group when a retry resumes after a partial enqueue', async () => {
    const front = frontPlacementQueue();
    const otherChat = { ...imChat, chatId: 'oc_chat_b', sourceMessageId: 'evt-b' };
    // The middle group is rejected once, exactly like a transient repo failure.
    const rejecting = vi
      .fn<(input: QueueEnqueueInput) => Promise<QueueEnqueueResult | undefined>>()
      .mockImplementationOnce(front.enqueue)
      .mockRejectedValueOnce(new Error('queue write failed'))
      .mockImplementation(front.enqueue);
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue: rejecting }),
      released: { publish },
    });

    requeue.discard({
      ...batch([
        imAnswerSteering('ask_1', 'chat A', imChat),
        imAnswerSteering('ask_2', 'chat B', otherChat),
        steering('composer-steer', 'req-1', 'desktop steer'),
      ]),
      cause: 'exit-close',
      workClosed: true,
      turnReleased: deferredVoid().promise,
    });

    await waitFor(() => expect(rejecting).toHaveBeenCalledTimes(2));
    expect(front.rows.map((row) => row.message.content)).toEqual(['desktop steer']);
    await requeue.drain();

    // The retry replays the whole reverse pass; the repo absorbs the durable group
    // by its stable clientRequestId and the queue keeps one row per group in the
    // original send order.
    expect(front.rows.map((row) => row.message.content)).toEqual([
      'chat A',
      'chat B',
      'desktop steer',
    ]);
    expect(front.rows).toHaveLength(3);
    expect(front.byClientRequestId.size).toBe(3);
    expect(rejecting.mock.calls).toHaveLength(5);
    expect(new Set(rejecting.mock.calls.map(([input]) => input.clientRequestId)).size).toBe(3);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('createSteeringRequeue IM AskUser v2 answer teardown', () => {
  it('keeps an IM answer of an aborted Turn in the conversation without queueing or waking', async () => {
    const enqueue = enqueueOk();
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const teardown = { commit: vi.fn(async () => true) };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
      teardown,
    });

    requeue.discard({
      ...batch([imAnswerSteering('ask_1', '<answer/>')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(teardown.commit).toHaveBeenCalledTimes(1));
    await requeue.drain();
    // A user Stop still falls into the conversation: no queued item, no wake, and
    // so no Turn that answers in IM on its own.
    expect(enqueue).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('parks the last-resort IM answer requeue behind the user-stop pause and never wakes it', async () => {
    const enqueue = enqueueOk();
    const pauseIfPending = vi.fn(async () => ({ pendingCount: 1 }));
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const teardown = { commit: vi.fn(async () => false) };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue, pauseIfPending }),
      released: { publish },
      teardown,
    });

    requeue.discard({
      ...batch([imAnswerSteering('ask_1', '<answer/>')]),
      cause: 'abort',
      abortReason: 'user_stop',
    });

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    await requeue.drain();
    // Bounded retries are unchanged, and the parked item keeps its IM origin
    // without ever auto-dispatching the answer the user just stopped.
    expect(teardown.commit).toHaveBeenCalledTimes(2);
    expect(pauseIfPending).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    const input = firstEnqueued(enqueue);
    expect(input.source).toBe('questionnaire');
    expect(input.message.channelContext).toEqual(imChat);
  });
});

describe('createSteeringRequeue identity restore', () => {
  it('retries the same composite identity after a transient front enqueue rejection', async () => {
    const enqueue = vi
      .fn<(input: QueueEnqueueInput) => Promise<QueueEnqueueResult | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async (input) => enqueueResult(input));
    const publish = vi.fn(async (_sessionId: string) => undefined);
    const logger = { warn: vi.fn() };
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish },
      logger,
    });

    requeue.discard(
      batch([
        {
          ...steering('queue-immediate-send', 'item-1', 'send-now'),
          sourceMessageId: 'queue_original-1',
        },
        steering('composer-steer', 'req-2', 'typed steer'),
      ]),
    );

    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(enqueue.mock.calls.map(([input]) => input.itemId)).toEqual([
      'queue_original-1',
      'queue_original-1',
    ]);
    expect(enqueue.mock.calls[0]).toEqual(enqueue.mock.calls[1]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('restores the consumed queue item identity for a send-now requeue', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    // The send-now steer consumed a Queue item; its requeued row must keep
    // that identity so the client optimistic bubble reconciles instead of
    // rendering the same send twice. A composer steer never had one.
    requeue.discard(
      batch([
        {
          ...steering('queue-immediate-send', 'item-1', 'send-now'),
          sourceMessageId: 'queue_original-1',
        },
        steering('composer-steer', 'req-2', 'typed steer'),
      ]),
    );

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue.mock.calls.map(([input]) => input.itemId)).toEqual(['queue_original-1']);
  });

  it('restores the complete frozen activation model group for a requeued steer', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    // Activation-only delivery stripped the explicit model before the join;
    // the follow-up query must run on the model the user chose.
    requeue.discard(
      batch([
        {
          ...steering('composer-steer', 'req-1', 'switch models'),
          requeueModel: {
            providerId: 'provider-x',
            modelId: 'model-y',
            parameterSnapshot: { context: 'selection', effort: 'selection' },
            reasoning: false,
            contextLimit: 128_000,
            maxOutputTokens: 8_000,
            variant: 'max',
            thinking: { effort: 'high' },
            frozen: true,
            modelSource: 'agent',
          },
        },
      ]),
    );

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        model: {
          provider_id: 'provider-x',
          model_id: 'model-y',
          parameterSnapshot: { context: 'selection', effort: 'selection' },
          reasoning: false,
          context_limit: 128_000,
          max_output_tokens: 8_000,
          variant: 'max',
          thinking: { effort: 'high' },
          frozen: true,
          modelSource: 'agent',
        },
      }),
    );
  });

  it('preserves per-member genUi snapshots across steering requeue immediateSendBatch', async () => {
    const enqueue = enqueueOk();
    const requeue = createSteeringRequeue({
      queue: queuePorts({ enqueue }),
      released: { publish: vi.fn(async () => undefined) },
    });

    const w1GenUi = {
      states: [{ widgetId: 'call_w1', title: 'Widget 1', stateJson: '{"batch":"W1"}' }],
    };
    const w2GenUi = {
      states: [{ widgetId: 'call_w2', title: 'Widget 2', stateJson: '{"batch":"W2"}' }],
    };

    requeue.discard(
      batch([
        {
          ...steering('queue-immediate-send', 'claim-1', 'first steered message'),
          message: { text: 'first steered message', genUi: w1GenUi },
        },
        {
          ...steering('queue-immediate-send', 'claim-2', 'second steered message'),
          message: { text: 'second steered message', genUi: w2GenUi },
        },
      ]),
    );

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    const requeued = enqueue.mock.calls[0]?.[0];
    expect(requeued?.immediateSendBatch?.members).toHaveLength(2);
    expect(requeued?.immediateSendBatch?.members[0]?.message.genUi).toEqual(w1GenUi);
    expect(requeued?.immediateSendBatch?.members[1]?.message.genUi).toEqual(w2GenUi);
  });
});

type AgentHostSteeringMessage = DiscardedSteeringBatch['messages'][number];

type TeardownCommitInput = Parameters<NonNullable<SteeringRequeueOptions['teardown']>['commit']>[0];

type PauseSpy = (input: QueuePauseInput) => Promise<{ readonly pendingCount: number }>;

/** The required requeue capability plus the two spies the assertions read. */
type QueueSpyPorts = SteeringRequeueOptions['queue'] & {
  readonly enqueue: EnqueueSpy;
  readonly pauseIfPending: PauseSpy;
};

/**
 * Unit-level queue ports. `enqueueBatch` drives the per-item `enqueue` spy and the
 * `pauseIfPending` spy in order, so the existing identity, retry and pause
 * assertions keep reading them. It is deliberately NOT atomic: all-or-nothing
 * persistence and the in-transaction pause are only claimed against the real
 * SQLite repository, in test/integration/steering-requeue-split-atomicity.
 */
function queuePorts(
  overrides: {
    readonly requireMutableSession?: SteeringRequeueOptions['queue']['requireMutableSession'];
    readonly enqueue?: EnqueueSpy;
    readonly pauseIfPending?: PauseSpy;
    readonly enqueueBatch?: SteeringRequeueOptions['queue']['enqueueBatch'];
  } = {},
): QueueSpyPorts {
  const enqueue = overrides.enqueue ?? enqueueOk();
  const pauseIfPending = overrides.pauseIfPending ?? vi.fn(async () => ({ pendingCount: 1 }));
  const enqueueBatch =
    overrides.enqueueBatch ??
    vi.fn(async (input: QueueEnqueueBatchInput) => {
      const results: QueueEnqueueResult[] = [];
      for (const one of input.inputs) {
        const result = await enqueue(one);
        if (result === undefined) throw new Error('Immediate-send batch enqueue rejected');
        results.push(result);
      }
      if (input.pause) await pauseIfPending(input.pause);
      return results;
    });
  return {
    requireMutableSession:
      overrides.requireMutableSession ??
      vi.fn(async () => ({
        sessionId: 'session-1',
        agentName: 'general',
        runtime: 'pi-agent',
      })),
    enqueue,
    pauseIfPending,
    enqueueBatch,
  };
}

function enqueueOk() {
  return vi.fn(async (input: QueueEnqueueInput) => enqueueResult(input));
}

function enqueueResult(input: QueueEnqueueInput): QueueEnqueueResult {
  return {
    item: {
      itemId: input.itemId ?? 'queue-generated',
      sessionId: input.session.sessionId,
      agentName: input.session.agentName,
      source: input.source ?? 'api',
      status: 'queued',
      message: input.message,
      createdAt: 10,
    } as QueueItem,
    position: 0,
  };
}

function batch(messages: readonly AgentHostSteeringMessage[]): DiscardedSteeringBatch {
  return {
    sessionId: 'session-1',
    turnId: 'turn-1',
    messages,
    turnReleased: Promise.resolve(),
  };
}

function steering(
  producerId: string,
  idempotencyKey: string,
  text: string,
): AgentHostSteeringMessage {
  return {
    producerId,
    idempotencyKey,
    userMessageId: `user-${idempotencyKey}` as AgentHostSteeringMessage['userMessageId'],
    message: { text },
    genuineUserQueryText: text,
    provenance: { source: 'api', routingFingerprint: `api:${idempotencyKey}` },
  };
}

function deferredVoid(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: () => resolvePromise?.() };
}

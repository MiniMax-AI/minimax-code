import { Writable } from 'node:stream';

import { createStructuredLogger } from '@mavis/shared/logging';
import { describe, expect, it, vi } from 'vitest';

import type { SessionRecord } from '../repo/contract.js';
import {
  decideToolCallMode,
  refreshToolCallModeAfterCompaction,
  type SessionToolCallModePolicy,
  type SessionToolCallModeRefresh,
} from './tool-call-mode.js';
import { waitFor } from '../../../../../test/helpers/time-budget.js';

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'session-1',
    agentName: 'mavis',
    workspaceDir: '/workspace',
    runtime: 'pi-agent',
    sessionType: 'branch',
    sessionKind: 'conversation',
    archived: false,
    parentSessionId: null,
    status: 'idle',
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

function harness(
  current: SessionRecord | undefined,
  mode: 'native' | 'ptc',
  options: { readonly updateError?: Error } = {},
) {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const metrics = { counter: vi.fn() };
  const policy: SessionToolCallModePolicy = {
    current: () => ({ mode, source: 'build' }),
    logger,
    metrics,
  };
  const update = vi.fn(async (_id: string, fields: Partial<SessionRecord>) => {
    if (options.updateError) throw options.updateError;
    return current ? { ...current, ...fields } : undefined;
  });
  const refresh: SessionToolCallModeRefresh = {
    policy,
    sessions: { get: vi.fn(async () => current), update },
  };
  return { refresh, update, logger, metrics };
}

describe('the Session mode log lines through the real formatter', () => {
  it('keeps ptc_source in the JSON part and the location tag at the line start', async () => {
    const lines: string[] = [];
    const logger = createStructuredLogger({
      colorize: false,
      env: { NODE_ENV: 'production' },
      destination: new Writable({
        write(chunk, _encoding, done) {
          lines.push(String(chunk));
          done();
        },
      }),
    });
    const policy: SessionToolCallModePolicy = {
      current: () => ({ mode: 'ptc', source: 'user' }),
      logger,
    };
    const { refresh } = harness(session({ toolCallMode: 'native' }), 'ptc');

    decideToolCallMode(policy, undefined).recorded({ sessionId: 'session-1' });
    await refreshToolCallModeAfterCompaction({ ...refresh, policy }, 'session-1', 'llm_checkpoint');

    await waitFor(() => expect(lines).toHaveLength(2));
    const [decided, switched] = lines;
    // `source` is the formatter's own key: a field of that name would replace the location tag
    // and drop out of the JSON part.
    expect(decided).toMatch(/\[[\w.-]+\.[jt]s:\d+\] ptc session mode decided \{/);
    expect(decided).toContain('"ptc_source":"user"');
    expect(switched).toMatch(/\[[\w.-]+\.[jt]s:\d+\] ptc session mode switched \{/);
    expect(switched).toContain('"ptc_source":"user"');
  });
});

describe('decideToolCallMode', () => {
  it('reports a decided mode once the Session row exists', () => {
    const { refresh, logger, metrics } = harness(undefined, 'ptc');

    const decided = decideToolCallMode(refresh.policy, undefined);

    expect(decided.fields).toEqual({ toolCallMode: 'ptc' });
    expect(logger.info).not.toHaveBeenCalled();
    const created = { sessionId: 'session-1' };
    expect(decided.recorded(created)).toBe(created);
    expect(logger.info).toHaveBeenCalledWith(
      { session_id: 'session-1', mode: 'ptc', ptc_source: 'build' },
      'ptc session mode decided',
    );
    expect(metrics.counter).toHaveBeenCalledWith('ptc_session_mode_total', 1, {
      mode: 'ptc',
      source: 'build',
      trigger: 'create',
    });
  });

  it('reports nothing for a mode inherited with a copied history', () => {
    const { refresh, logger, metrics } = harness(undefined, 'ptc');

    const decided = decideToolCallMode(refresh.policy, 'native');
    decided.recorded({ sessionId: 'session-1' });

    expect(decided.fields).toEqual({ toolCallMode: 'native' });
    expect(logger.info).not.toHaveBeenCalled();
    expect(metrics.counter).not.toHaveBeenCalled();
  });

  it('writes no mode without a policy', () => {
    expect(decideToolCallMode(undefined, undefined).fields).toEqual({});
  });

  it('still returns the Session when the log or the counter throws', () => {
    const policy: SessionToolCallModePolicy = {
      current: () => ({ mode: 'native', source: 'build' }),
      logger: {
        info: () => {
          throw new Error('log failed');
        },
        warn: vi.fn(),
      },
      metrics: {
        counter: () => {
          throw new Error('metric failed');
        },
      },
    };
    const created = { sessionId: 'session-1' };

    expect(decideToolCallMode(policy, undefined).recorded(created)).toBe(created);
  });
});

describe('refreshToolCallModeAfterCompaction', () => {
  it('counts a compaction switch and not a compaction that keeps the mode', async () => {
    const switched = harness(session({ toolCallMode: 'native' }), 'ptc');
    await refreshToolCallModeAfterCompaction(switched.refresh, 'session-1', 'llm_checkpoint');
    expect(switched.metrics.counter).toHaveBeenCalledWith('ptc_session_mode_total', 1, {
      mode: 'ptc',
      source: 'build',
      trigger: 'compaction',
    });

    const kept = harness(session({ toolCallMode: 'ptc' }), 'ptc');
    await refreshToolCallModeAfterCompaction(kept.refresh, 'session-1', 'llm_checkpoint');
    expect(kept.metrics.counter).not.toHaveBeenCalled();
  });

  it.each([
    ['native', 'ptc'],
    ['ptc', 'native'],
  ] as const)('switches a Session from %s to %s and logs it', async (from, to) => {
    const { refresh, update, logger } = harness(session({ toolCallMode: from }), to);

    await refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint');

    expect(update).toHaveBeenCalledOnce();

    expect(update).toHaveBeenCalledWith('session-1', { toolCallMode: to });
    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith(
      { session_id: 'session-1', from, to, ptc_source: 'build', trigger: 'compaction' },
      'ptc session mode switched',
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reads a Session created before the field existed as native', async () => {
    const { refresh, update, logger } = harness(session(), 'ptc');

    await refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint');

    expect(update).toHaveBeenCalledOnce();

    expect(update).toHaveBeenCalledWith('session-1', { toolCallMode: 'ptc' });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'native', to: 'ptc' }),
      'ptc session mode switched',
    );
  });

  it.each([
    ['ptc', 'ptc'],
    ['native', 'native'],
    [undefined, 'native'],
  ] as const)('neither writes nor logs when the mode is unchanged (%s -> %s)', async (from, to) => {
    const { refresh, update, logger } = harness(session({ toolCallMode: from }), to);

    await refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint');

    expect(update).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  const SESSION_KINDS = [
    ['a root conversation', session()],
    ['a Task child', session({ sessionKind: 'task', parentSessionId: 'parent' })],
    ['a child conversation', session({ parentSessionId: 'parent' })],
    ['a Peek Session', session({ sessionKind: 'peek', parentSessionId: 'parent' })],
    ['a channel Session', session({ sessionKind: 'channel' })],
    ['a cron Session', session({ sessionKind: 'cron' })],
  ] as const;

  it.each(SESSION_KINDS)(
    'adopts the current switch for %s after a summary compaction',
    async (_label, current) => {
      for (const [from, to] of [
        ['native', 'ptc'],
        ['ptc', 'native'],
      ] as const) {
        const { refresh, update, logger } = harness({ ...current, toolCallMode: from }, to);

        await expect(
          refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint'),
        ).resolves.toBeUndefined();

        expect(update).toHaveBeenCalledWith('session-1', { toolCallMode: to });
        expect(logger.info).toHaveBeenCalledWith(
          { session_id: 'session-1', from, to, ptc_source: 'build', trigger: 'compaction' },
          'ptc session mode switched',
        );
      }
    },
  );

  it.each(SESSION_KINDS)(
    'keeps the mode of %s without a known compaction method, even with the switch changed',
    async (_label, current) => {
      for (const [from, to] of [
        ['native', 'ptc'],
        ['ptc', 'native'],
      ] as const) {
        const { refresh, update, logger } = harness({ ...current, toolCallMode: from }, to);

        await expect(
          refreshToolCallModeAfterCompaction(refresh, 'session-1', undefined),
        ).resolves.toBeUndefined();

        expect(update).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledOnce();
        expect(logger.info).toHaveBeenCalledWith(
          { session_id: 'session-1', method: 'unknown', from, to },
          'ptc session mode refresh skipped',
        );
        expect(logger.warn).not.toHaveBeenCalled();
      }
    },
  );

  it('logs no skipped refresh when an unknown method finds the mode current', async () => {
    const { refresh, update, logger } = harness(session({ toolCallMode: 'ptc' }), 'ptc');

    await refreshToolCallModeAfterCompaction(refresh, 'session-1', undefined);

    expect(update).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('leaves a missing Session alone', async () => {
    const { refresh, update, logger } = harness(undefined, 'ptc');

    await expect(
      refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint'),
    ).resolves.toBeUndefined();

    expect(update).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does nothing without a policy', async () => {
    await expect(
      refreshToolCallModeAfterCompaction(undefined, 'session-1', 'llm_checkpoint'),
    ).resolves.toBe(undefined);
  });

  it('never fails the committed compaction when the write fails', async () => {
    const { refresh, logger } = harness(session({ toolCallMode: 'native' }), 'ptc', {
      updateError: new Error('database is locked'),
    });

    await expect(
      refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint'),
    ).resolves.toBeUndefined();

    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      { session_id: 'session-1', trigger: 'compaction', reason: 'database is locked' },
      'ptc session mode switch failed',
    );
  });

  it('swallows a throwing logger', async () => {
    const { refresh, update, logger } = harness(session({ toolCallMode: 'native' }), 'ptc');
    logger.info.mockImplementation(() => {
      throw new Error('logger down');
    });

    await expect(
      refreshToolCallModeAfterCompaction(refresh, 'session-1', 'llm_checkpoint'),
    ).resolves.toBeUndefined();

    expect(update).toHaveBeenCalledOnce();
  });
});

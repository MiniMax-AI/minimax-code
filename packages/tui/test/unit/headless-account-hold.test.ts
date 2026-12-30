import { describe, expect, it, vi } from 'vitest';

import { runTuiExec } from '../../src/headless/runner.js';
import type { TuiExecFormat } from '../../src/headless/output.js';
import {
  projectTuiSessionStreamFrame,
  type TuiStreamEvent,
} from '../../src/runtime/stream-events.js';

const ACCOUNT_ON_HOLD_MESSAGE = "Your account is on hold and can't use MiniMax Code CLI.";
const ACCOUNT_ON_HOLD_ERROR = {
  category: 'runtime',
  code: 'account_on_hold',
  message: ACCOUNT_ON_HOLD_MESSAGE,
  retryable: false,
};

/** Runtime 的回合失败帧：错误码写在 `payload.error` 上。 */
function failedTurnFrame(error: Record<string, unknown>): TuiStreamEvent {
  const projected = projectTuiSessionStreamFrame(
    {
      dataJson: JSON.stringify({
        type: 3,
        turn_id: 'turn-1',
        payload: {
          status: 4,
          stop_reason: { type: 3, message: 'The model request failed.' },
          error,
        },
      }),
    },
    'turn-1',
  );
  if (!projected) throw new Error('the failed Turn frame was not projected');
  return projected;
}

/**
 * 运行时真实下发的帧。本地判定的封控在 agent_preparation 就失败，回合协议终止事件到不了，
 * `session-stream-delivery.ts` 把 `turn-terminal` 降级成 legacy 帧：
 * `{ type: 'session_status', session_status: terminalSessionStatus(frame.data) }`，
 * 平台错误码平铺在 `session_status` 上。SSE 里再包一层 `dataJson`。
 */
function legacyTerminalHoldFrame(errorCode: number | string): TuiStreamEvent {
  const projected = projectTuiSessionStreamFrame(
    {
      dataJson: JSON.stringify({
        type: 'session_status',
        session_status: {
          type: 'error',
          message:
            'This MiniMax account is on hold until 2026-12-18T16:00:00.000Z. ' +
            'MiniMax platform models cannot be used during the hold.',
          errorCode,
        },
      }),
    },
    'turn-1',
  );
  if (!projected) throw new Error('the legacy terminal hold frame was not projected');
  return projected;
}

/** 同一形状但没有平台错误码，用来确认非封控失败不受影响。 */
function legacyTerminalPlainFrame(): TuiStreamEvent {
  const projected = projectTuiSessionStreamFrame(
    {
      dataJson: JSON.stringify({
        type: 'session_status',
        session_status: { type: 'error', message: 'The model request failed.' },
      }),
    },
    'turn-1',
  );
  if (!projected) throw new Error('the legacy terminal frame was not projected');
  return projected;
}
function runtimeWith(events: readonly TuiStreamEvent[]) {
  return {
    getAccountStatus: vi.fn(async () => ({
      status: 'ready' as const,
      managedTokenPresent: true,
      warnings: [],
    })),
    listModels: vi.fn(async () => [
      {
        providerId: 'default-provider',
        modelId: 'default-model',
        variant: 'balanced',
        selected: true,
      },
    ]),
    setPermissionMode: vi.fn(async (mode: string) => mode),
    createSession: vi.fn(async () => ({ sessionId: 'session-1', workspaceDir: '/tmp/workspace' })),
    getSession: vi.fn(async () => ({
      sessionId: 'session-1',
      workspaceDir: '/tmp/workspace',
      archived: false,
    })),
    listSessionPage: vi.fn(async () => ({ sessions: [], hasMore: false })),
    getPendingQuestionnaire: vi.fn(async () => undefined),
    listPendingPermissions: vi.fn(async () => []),
    getSessionUsage: vi.fn(async () => ({ rows: [] })),
    listMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    getActiveRun: vi.fn(async () => ({
      schemaVersion: 1 as const,
      sessionId: 'session-1',
      state: 'running' as const,
      turnId: 'turn-1',
      actions: { steer: true },
    })),
    sendMessage: vi.fn(async function* () {
      for (const event of events) yield event;
    }),
    watchSessionTurn: vi.fn(async function* () {
      yield { type: 'session-status' as const, status: 'error' as const };
    }),
    abortSession: vi.fn(async () => true),
    steer: vi.fn(async () => ({ queueItemId: 'queue-1' })),
  };
}

async function runExec(format: TuiExecFormat, events: readonly TuiStreamEvent[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runTuiExec(
    { prompt: 'hi', workspaceDir: '/tmp/workspace', version: '0.1.0', format },
    {
      runtime: runtimeWith(events),
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
      shutdown: async () => undefined,
      createTurnId: () => 'turn-1',
    },
  );
  return { exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
}

describe('mcode exec account hold', () => {
  it('reports the account hold error in json output and exits 4', async () => {
    const { exitCode, stdout } = await runExec('json', [
      failedTurnFrame({ code: 40321, message: 'platform rejected the model request' }),
    ]);

    expect(JSON.parse(stdout)).toMatchObject({
      status: 'failed',
      error: ACCOUNT_ON_HOLD_ERROR,
    });
    expect(exitCode).toBe(4);
  });

  it('reports the account hold error in stream-json output and exits 4', async () => {
    const { exitCode, stdout } = await runExec('stream-json', [
      failedTurnFrame({ code: '40321', message: 'platform rejected the model request' }),
    ]);

    const events = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((event) => event.type === 'turn.failed')).toMatchObject({
      status: 'failed',
      error: ACCOUNT_ON_HOLD_ERROR,
    });
    expect(events.find((event) => event.type === 'exec.completed')).toMatchObject({
      result: { status: 'failed', error: ACCOUNT_ON_HOLD_ERROR },
    });
    expect(exitCode).toBe(4);
  });

  it('reports the account hold message and code in text output and exits 4', async () => {
    const { exitCode, stdout, stderr } = await runExec('text', [
      failedTurnFrame({ code: 40321, message: 'platform rejected the model request' }),
    ]);

    expect(stdout).toBe('');
    expect(stderr).toContain(ACCOUNT_ON_HOLD_MESSAGE);
    expect(stderr).toContain('account_on_hold');
    expect(stderr).not.toContain('Retry after the connection recovers');
    expect(exitCode).toBe(4);
  });

  it('reports the hold from a legacy terminal frame in json output and exits 4', async () => {
    const { exitCode, stdout } = await runExec('json', [legacyTerminalHoldFrame(40321)]);

    expect(JSON.parse(stdout)).toMatchObject({
      status: 'failed',
      error: ACCOUNT_ON_HOLD_ERROR,
    });
    expect(exitCode).toBe(4);
  });

  it('reports the hold from a legacy terminal frame in stream-json output and exits 4', async () => {
    const { exitCode, stdout } = await runExec('stream-json', [legacyTerminalHoldFrame(40321)]);

    const events = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((event) => event.type === 'turn.failed')).toMatchObject({
      status: 'failed',
      error: ACCOUNT_ON_HOLD_ERROR,
    });
    expect(exitCode).toBe(4);
  });

  it('reports the hold from a legacy terminal frame in text output and exits 4', async () => {
    const { exitCode, stdout, stderr } = await runExec('text', [legacyTerminalHoldFrame(40321)]);

    expect(stdout).toBe('');
    expect(stderr).toContain(ACCOUNT_ON_HOLD_MESSAGE);
    expect(stderr).toContain('account_on_hold');
    expect(stderr).not.toContain('Retry after the connection recovers');
    expect(stderr).not.toContain('MiniMax platform models cannot be used during the hold');
    expect(exitCode).toBe(4);
  });

  it('keeps a legacy terminal frame without a hold code unchanged', async () => {
    const { exitCode, stdout, stderr } = await runExec('json', [legacyTerminalPlainFrame()]);

    expect(JSON.parse(stdout)).toMatchObject({
      status: 'failed',
      error: { category: 'runtime', message: 'The model request failed.', retryable: true },
    });
    expect(JSON.parse(stdout).error).not.toHaveProperty('code');
    expect(stderr).toContain('Retry after the connection recovers');
    expect(exitCode).toBe(4);
  });

  it.each([40320, 50_001])(
    'keeps a non-account-hold platform error code (%i) unchanged',
    async (code) => {
      const { exitCode, stdout, stderr } = await runExec('json', [
        failedTurnFrame({ code, message: 'The model request failed.' }),
      ]);

      expect(JSON.parse(stdout)).toMatchObject({
        status: 'failed',
        error: { category: 'runtime', message: 'The model request failed.', retryable: true },
      });
      expect(JSON.parse(stdout).error).not.toHaveProperty('code');
      expect(stderr).toContain('Retry after the connection recovers');
      expect(exitCode).toBe(4);
    },
  );

  it('keeps a failure without a platform error code unchanged', async () => {
    const { exitCode, stdout } = await runExec('json', [
      failedTurnFrame({ message: 'The model request failed.' }),
    ]);

    expect(JSON.parse(stdout)).toMatchObject({
      status: 'failed',
      error: { category: 'runtime', message: 'The model request failed.', retryable: true },
    });
    expect(JSON.parse(stdout).error).not.toHaveProperty('code');
    expect(exitCode).toBe(4);
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateRuntimeToolInput } from '@mavis/agent-core/tools';

import * as piBash from '../../src/core-tools/pi-bash.js';
import { LocalBashToolDef } from '../../src/desktop/builtin-defs.js';
import { createLocalBashToolDefinition } from '../../src/desktop/local-bash-contract.js';
import {
  DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS,
  DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS,
  DEFAULT_PTC_FOREGROUND_BASH_TIMEOUT_SECONDS,
  LocalBashTool,
  MAX_FOREGROUND_BASH_TIMEOUT_SECONDS,
  PTC_HARD_KILL_SHORT_TIMEOUT_SECONDS,
  resolveForegroundTimeout,
  resolvePtcForegroundTimeout,
} from '../../src/desktop/local-pi-tools.js';
import {
  createDesktopPtcResultProjection,
  projectDesktopPtcToolResult,
} from '../../src/desktop/ptc-result-projection.js';
import type {
  LocalBashAdapter,
  LocalBashBackgroundStartResult,
  LocalRuntimeToolContext,
  LocalSandboxBashOperationsFactory,
} from '../../src/desktop/types.js';

const SESSION_CTX = {
  sessionId: 'sess-test',
  turnId: 'turn-test',
} satisfies LocalRuntimeToolContext;

function timeoutDescription(): string {
  const props = (LocalBashToolDef.schema as { properties: Record<string, { description?: string }> })
    .properties;
  return props.timeout_ms?.description ?? '';
}

describe('resolveForegroundTimeout (bounded foreground helper)', () => {
  // TS-1 (P0): omitted timeout → 120s default.
  it('defaults to 120 seconds when timeout is omitted', () => {
    expect(resolveForegroundTimeout({})).toBe(120);
    expect(resolveForegroundTimeout({})).toBe(DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS);
    expect(DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS).toBe(120);
  });

  it('defaults to 120 seconds when timeout is explicitly undefined', () => {
    expect(resolveForegroundTimeout({ timeout: undefined })).toBe(120);
  });

  it('honors a positive timeout up to the 300-second foreground cap', () => {
    expect(resolveForegroundTimeout({ timeout: 5 })).toBe(5);
    expect(resolveForegroundTimeout({ timeout: 100000 })).toBe(300);
    expect(MAX_FOREGROUND_BASH_TIMEOUT_SECONDS).toBe(300);
  });

  it('rejects invalid or non-positive values', () => {
    for (const timeout of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveForegroundTimeout({ timeout })).toThrow('finite positive number');
    }
  });
});

it('requires positive timeout input and rejects values above the Node timer limit', () => {
  expect(LocalBashToolDef.schema.properties.timeout_ms.exclusiveMinimum).toBe(0);
  expect(resolveForegroundTimeout({ timeout: 2_147_483 })).toBe(300);
  expect(() => resolveForegroundTimeout({ timeout: 2_147_484 })).toThrow('at most 2147483000');
});

describe('bash timeout_ms arguments', () => {
  const backgroundDefinition = createLocalBashToolDefinition({ background: true, shell: 'bash' });
  const foregroundDefinition = createLocalBashToolDefinition({ background: false, shell: 'bash' });

  it('rejects a call that still names the timeout `timeout`, in every host shape', () => {
    for (const { schema } of [backgroundDefinition, foregroundDefinition]) {
      expect(validateRuntimeToolInput(schema, { command: 'make', timeout_ms: 600_000 })).toEqual({
        valid: true,
      });
      const legacy = validateRuntimeToolInput(schema, { command: 'make', timeout: 600 });
      expect(legacy.valid).toBe(false);
      expect(JSON.stringify(legacy)).toContain('timeout');
    }
  });

  it('accepts run_in_background: false on a foreground-only Turn once arguments are prepared', () => {
    const prepare = LocalBashToolDef.prepareArguments;
    const spelledOut = prepare({ command: 'make', run_in_background: false });
    expect(spelledOut).toEqual({ command: 'make' });
    expect(validateRuntimeToolInput(foregroundDefinition.schema, spelledOut)).toEqual({
      valid: true,
    });
    expect(prepare({ command: 'make', run_in_background: true })).toEqual({
      command: 'make',
      run_in_background: true,
    });
    expect(foregroundDefinition.prepareArguments).toBe(prepare);
  });

  it('runs timeout_ms as seconds and ignores an unvalidated `timeout` key', async () => {
    let forwarded: unknown;
    const tool = new LocalBashTool('/tmp/does-not-matter', undefined, { mode: 'off' });
    vi.spyOn(
      tool as unknown as { executeValidated: (...args: unknown[]) => Promise<unknown> },
      'executeValidated',
    ).mockImplementation(async (_ctx, input, timing) => {
      forwarded = { input, timing };
      return { tool_name: 'bash', text: '', content: [] };
    });

    await tool.execute(SESSION_CTX, { command: 'make', timeout_ms: 1_500 });
    expect(forwarded).toMatchObject({
      input: { command: 'make', timeout: 1.5 },
      timing: { commandTimeoutSeconds: 1.5 },
    });
    await tool.execute(SESSION_CTX, { command: 'make', timeout: 600 } as never);
    expect((forwarded as { input: object }).input).not.toHaveProperty('timeout');
    expect(forwarded).toMatchObject({ timing: { commandTimeoutSeconds: 120 } });
  });

  it('caps an explicit background timeout at 24 hours and says what was asked', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'bg-1' }));
    const tool = new LocalBashTool('/tmp/does-not-matter', { startBackground }, { mode: 'off' });
    const context = { ...SESSION_CTX, canConsumeBackgroundBashOutput: true };

    const capped = await tool.execute(context, {
      command: 'sleep 1',
      timeout_ms: 172_800_000,
      run_in_background: true,
    });
    const kept = await tool.execute(context, {
      command: 'sleep 1',
      timeout_ms: 7_200_000,
      run_in_background: true,
    });
    const pastTimerLimit = await tool.execute(context, {
      command: 'sleep 1',
      timeout_ms: 3_000_000_000,
      run_in_background: true,
    });

    expect(pastTimerLimit.isError).toBeFalsy();
    expect(startBackground.mock.calls.map((call) => (call as unknown[])[1])).toMatchObject([
      { timeout: 86_400 },
      { timeout: 7_200 },
      { timeout: 86_400 },
    ]);
    expect(capped.text).toContain(
      'Command limit: 86400000ms total (requested 172800000ms); yielding does not reset it.',
    );
    expect(kept.text).toContain('Command limit: 7200000ms total; yielding does not reset it.');
  });
});

describe('resolvePtcForegroundTimeout (Bash inside a run_code program)', () => {
  const NOW = 1_000_000;

  it('defaults to the program time left, rounded up to whole seconds', () => {
    expect(resolvePtcForegroundTimeout({}, NOW + 199_500, NOW)).toEqual({
      source: 'program_remaining',
      timeoutSeconds: 200,
      remainingMs: 199_500,
    });
    // Default timeout_ms: never more than the old 120s and never before the guest wall clock.
    expect(resolvePtcForegroundTimeout({}, NOW + 119_950, NOW).timeoutSeconds).toBe(120);
  });

  it('keeps a requested timeout that fits and caps one that does not (no 300s cap)', () => {
    expect(resolvePtcForegroundTimeout({ timeout: 30 }, NOW + 200_000, NOW)).toEqual({
      source: 'requested',
      timeoutSeconds: 30,
      remainingMs: 200_000,
    });
    expect(resolvePtcForegroundTimeout({ timeout: 500 }, NOW + 3_000_000, NOW)).toMatchObject({
      source: 'requested',
      timeoutSeconds: 500,
    });
    expect(resolvePtcForegroundTimeout({ timeout: 500 }, NOW + 100_000, NOW)).toEqual({
      source: 'requested_capped',
      timeoutSeconds: 100,
      remainingMs: 100_000,
    });
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    'treats timeout %s as missing',
    (timeout) => {
      expect(resolvePtcForegroundTimeout({ timeout }, NOW + 50_000, NOW)).toMatchObject({
        source: 'program_remaining',
        timeoutSeconds: 50,
      });
    },
  );

  it('never returns 0, which Pi would read as no timeout', () => {
    expect(resolvePtcForegroundTimeout({}, NOW - 5_000, NOW)).toEqual({
      source: 'program_remaining',
      timeoutSeconds: 1,
      remainingMs: 0,
    });
  });
});

/**
 * The execution layer foreground Bash really runs on: the sandbox operations
 * whose exec receives the final command timeout in seconds. Records it and
 * succeeds without spawning anything.
 */
function recordingOperations() {
  const timeouts: (number | undefined)[] = [];
  const create = vi.fn<LocalSandboxBashOperationsFactory['create']>(() => ({
    exec: async (_command, _cwd, options) => {
      timeouts.push(options.timeout);
      return { exitCode: 0 };
    },
  }));
  return { factory: { create }, timeouts };
}

function foregroundTool(
  operations: ReturnType<typeof recordingOperations>,
  adapter?: LocalBashAdapter,
): LocalBashTool {
  return new LocalBashTool('/tmp/does-not-matter', adapter, { mode: 'off' }, undefined, operations.factory);
}

describe('LocalBashTool.execute — PTC child timeout', () => {
  function ptcChild(remainingMs: number) {
    const reportTimeout = vi.fn();
    return {
      ctx: {
        ...SESSION_CTX,
        allowBashAutoPromotion: false,
        canConsumeBackgroundBashOutput: true,
        ptcDeadline: { atMs: Date.now() + remainingMs, reportTimeout },
      } satisfies LocalRuntimeToolContext,
      reportTimeout,
    };
  }

  it('runs a command without timeout for the program time left and reports it', async () => {
    const operations = recordingOperations();
    const tool = foregroundTool(operations);
    const { ctx, reportTimeout } = ptcChild(200_000);

    await tool.execute(ctx, { command: 'sleep 130' });

    const [timeout] = operations.timeouts;
    expect(operations.timeouts).toHaveLength(1);
    expect(timeout).toBeGreaterThanOrEqual(199);
    expect(timeout).toBeLessThanOrEqual(200);
    expect(reportTimeout).toHaveBeenCalledOnce();
    expect(reportTimeout.mock.calls[0]?.[0]).toMatchObject({
      source: 'program_remaining',
      timeoutSeconds: timeout,
    });
  });

  it('caps a requested timeout by the program time left instead of 300s', async () => {
    const operations = recordingOperations();
    const tool = foregroundTool(operations);
    const long = ptcChild(3_000_000);
    const short = ptcChild(60_000);

    await tool.execute(long.ctx, { command: 'make', timeout_ms: 1_000_000 });
    await tool.execute(short.ctx, { command: 'make', timeout_ms: 1_000_000 });

    const timeouts = operations.timeouts;
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0]).toBe(1_000);
    expect(timeouts[1]).toBeGreaterThanOrEqual(59);
    expect(timeouts[1]).toBeLessThanOrEqual(60);
    expect(long.reportTimeout.mock.calls[0]?.[0]).toMatchObject({ source: 'requested' });
    expect(short.reportTimeout.mock.calls[0]?.[0]).toMatchObject({ source: 'requested_capped' });
  });

  it('leaves background Bash untouched and reports nothing', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'bg-1' }));
    const tool = new LocalBashTool('/tmp/does-not-matter', { startBackground }, { mode: 'off' });
    const { ctx, reportTimeout } = ptcChild(200_000);

    await tool.execute(ctx, { command: 'sleep 999', run_in_background: true });

    expect(startBackground.mock.calls[0]?.[1]).toEqual({
      command: 'sleep 999',
      description: 'sleep 999',
      run_in_background: true,
    });
    expect(reportTimeout).not.toHaveBeenCalled();
  });
});

describe('LocalBashTool.execute — PTC child timeout extends the program', () => {
  /**
   * A PTC child whose program has `remainingMs` left. `extendTo` stands in for
   * Agent Core's batch clock: given the requested seconds it returns the new
   * deadline as an offset from now (the rule itself is tested in agent-core).
   */
  function extendingChild(remainingMs: number, extendTo: (timeoutSeconds: number) => number) {
    const reportTimeout = vi.fn();
    let atMs = Date.now() + remainingMs;
    const extendForTimeout = vi.fn((timeoutSeconds: number) => {
      atMs = Math.max(atMs, Date.now() + extendTo(timeoutSeconds));
      return atMs;
    });
    return {
      ctx: {
        ...SESSION_CTX,
        allowBashAutoPromotion: false,
        canConsumeBackgroundBashOutput: true,
        ptcDeadline: {
          get atMs() {
            return atMs;
          },
          extendForTimeout,
          reportTimeout,
        },
      } satisfies LocalRuntimeToolContext,
      reportTimeout,
      extendForTimeout,
    };
  }

  it('runs a 10s timeout in full when 4s are left, against the extended deadline', async () => {
    const operations = recordingOperations();
    const tool = foregroundTool(operations);
    const child = extendingChild(4_000, (seconds) => seconds * 1_000 + 5_000);

    await tool.execute(child.ctx, { command: 'sleep 10', timeout_ms: 10_000 });

    expect(child.extendForTimeout).toHaveBeenCalledWith(10);
    expect(operations.timeouts).toEqual([10]);
    expect(child.reportTimeout.mock.calls[0]?.[0]).toMatchObject({
      source: 'requested',
      timeoutSeconds: 10,
    });
    expect(child.reportTimeout.mock.calls[0]?.[0].remainingMs).toBeGreaterThan(14_000);
  });

  it('cuts the timeout to the time left when the extension stops at the one-hour cap', async () => {
    const operations = recordingOperations();
    const tool = foregroundTool(operations);
    // A request far past the one-hour cap; the cap leaves 60s.
    const child = extendingChild(4_000, () => 60_000);

    await tool.execute(child.ctx, { command: 'make', timeout_ms: 300_000_000 });

    expect(child.extendForTimeout).toHaveBeenCalledWith(300_000);
    expect(operations.timeouts).toHaveLength(1);
    const [timeout] = operations.timeouts;
    expect(timeout).toBeGreaterThanOrEqual(59);
    expect(timeout).toBeLessThanOrEqual(60);
    expect(child.reportTimeout.mock.calls[0]?.[0]).toMatchObject({ source: 'requested_capped' });
  });

  it('implicitly requests a 600s extension when timeout_ms is omitted', async () => {
    const operations = recordingOperations();
    const tool = foregroundTool(operations);
    const child = extendingChild(4_000, (seconds) => seconds * 1_000 + 5_000);

    await tool.execute(child.ctx, { command: 'make' });

    expect(DEFAULT_PTC_FOREGROUND_BASH_TIMEOUT_SECONDS).toBe(600);
    expect(PTC_HARD_KILL_SHORT_TIMEOUT_SECONDS).toBe(120);
    expect(child.extendForTimeout).toHaveBeenCalledWith(600);
    expect(operations.timeouts).toEqual([600]);
    expect(child.reportTimeout.mock.calls[0]?.[0]).toMatchObject({ source: 'program_remaining' });
  });

  // preview_train validates the timeout before any execution path, so these
  // values never reach the program clock: no extension, no run, no report.
  it.each([
    { name: 'a non-positive timeout', input: { command: 'make', timeout_ms: 0 } },
    { name: 'a non-finite timeout', input: { command: 'make', timeout_ms: Number.POSITIVE_INFINITY } },
  ])('rejects $name before touching the program deadline', async ({ input }) => {
    const operations = recordingOperations();
    const runManagedForeground = vi.fn();
    const tool = foregroundTool(operations, { startBackground: vi.fn(), runManagedForeground });
    const child = extendingChild(4_000, () => 999_000);
    const promotableCtx = { ...child.ctx, allowBashAutoPromotion: true };

    const result = await tool.execute(promotableCtx, input);

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ status: 'invalid_input', error_code: 'BASH_INVALID_INPUT' });
    expect(child.extendForTimeout).not.toHaveBeenCalled();
    expect(runManagedForeground).not.toHaveBeenCalled();
    expect(operations.timeouts).toEqual([]);
    expect(child.reportTimeout).not.toHaveBeenCalled();
  });

  it('never extends the program for background Bash', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'bg-1' }));
    const tool = new LocalBashTool('/tmp/does-not-matter', { startBackground }, { mode: 'off' });
    const child = extendingChild(4_000, () => 999_000);

    await tool.execute(child.ctx, { command: 'sleep 999', timeout_ms: 999_000, run_in_background: true });

    expect(child.extendForTimeout).not.toHaveBeenCalled();
    expect(startBackground.mock.calls[0]?.[1]).toEqual({
      command: 'sleep 999',
      description: 'sleep 999',
      timeout: 999,
      run_in_background: true,
    });
    expect(child.reportTimeout).not.toHaveBeenCalled();
  });

  it('keeps the foreground path and its extension when allowBashAutoPromotion is false (e.g. explore)', async () => {
    const runManagedForeground = vi.fn();
    const operations = recordingOperations();
    const tool = foregroundTool(operations, { startBackground: vi.fn(), runManagedForeground });
    const child = extendingChild(4_000, (seconds) => seconds * 1_000 + 5_000);

    await tool.execute(child.ctx, { command: 'sleep 180' });

    expect(runManagedForeground).not.toHaveBeenCalled();
    expect(child.extendForTimeout).toHaveBeenCalledWith(600);
    expect(operations.timeouts).toEqual([600]);
    expect(child.reportTimeout).toHaveBeenCalledOnce();
  });
});

describe('LocalBashTool.execute — PTC two-stage adaptive lease', () => {
  function promotablePtcChild(
    remainingMs: number,
    extendTo: (timeoutSeconds: number) => number = (seconds) => seconds * 1_000 + 5_000,
  ) {
    const reportTimeout = vi.fn();
    let atMs = Date.now() + remainingMs;
    const extendForTimeout = vi.fn((timeoutSeconds: number) => {
      atMs = Math.max(atMs, Date.now() + extendTo(timeoutSeconds));
      return atMs;
    });
    return {
      ctx: {
        ...SESSION_CTX,
        parentToolCallId: 'run-code-1',
        allowBashAutoPromotion: true,
        canConsumeBackgroundBashOutput: true,
        ptcDeadline: {
          get atMs() {
            return atMs;
          },
          extendForTimeout,
          reportTimeout,
        },
      } satisfies LocalRuntimeToolContext,
      extendForTimeout,
      reportTimeout,
    };
  }

  it('completes a >120s command synchronously within the 600s implicit window while decoupling the 3600s managed ceiling', async () => {
    const runManagedForeground = vi.fn(async () => ({
      status: 'completed' as const,
      taskId: 'task-180s',
      text: 'cargo test passed after 180s',
      details: {
        execution: { status: 'succeeded', reason: 'exited', exitCode: 0 },
        output: { rawBytes: 28, persistence: 'complete', omittedBytes: 0 },
      },
    }));
    const operations = recordingOperations();
    const tool = foregroundTool(operations, { startBackground: vi.fn(), runManagedForeground });
    const child = promotablePtcChild(120_000);

    const result = await tool.execute(child.ctx, { command: 'cargo test' });

    expect(child.extendForTimeout).toHaveBeenCalledWith(600);
    expect(operations.timeouts).toEqual([]);
    expect(runManagedForeground).toHaveBeenCalledTimes(1);
    const [, managedInput, softYieldMs] = runManagedForeground.mock.calls[0] as unknown as [
      unknown,
      { command: string; timeout?: number },
      number,
    ];
    expect(managedInput).toMatchObject({ command: 'cargo test', timeout: 3_600 });
    expect(softYieldMs).toBeGreaterThanOrEqual(599_000);
    expect(softYieldMs).toBeLessThanOrEqual(600_000);
    expect(result.isError).toBeFalsy();
    expect(result.text).toBe('cargo test passed after 180s');
    expect(projectDesktopPtcToolResult(result, 'bash', 'builtin', { programmatic: result.programmatic })).toEqual({
      status: 'complete',
      output: 'cargo test passed after 180s',
      data: { status: 'complete', exitCode: 0 },
      truncation: { truncated: false },
    });
  });

  it('soft-yields at 600s with a 3600s background lifetime and projects background receipt + retained fact', async () => {
    const runManagedForeground = vi.fn(async () => ({
      status: 'auto_promoted' as const,
      taskId: 'task-promoted-600s',
    }));
    const tool = new LocalBashTool(
      '/tmp/does-not-matter',
      { startBackground: vi.fn(), runManagedForeground },
      { mode: 'off' },
    );
    const child = promotablePtcChild(120_000);

    const result = await tool.execute(child.ctx, { command: 'cmake --build build -j4' });

    const [, managedInput, softYieldMs] = runManagedForeground.mock.calls[0] as unknown as [
      unknown,
      { timeout?: number },
      number,
    ];
    expect(managedInput.timeout).toBe(3_600);
    expect(softYieldMs).toBeGreaterThanOrEqual(599_000);
    expect(softYieldMs).toBeLessThanOrEqual(600_000);
    expect(result.details).toMatchObject({
      status: 'auto_promoted',
      task_id: 'task-promoted-600s',
      timing: { commandTimeoutSeconds: 3_600 },
    });
    expect(result.text).toContain('Command limit: 3600000ms total; yielding does not reset it.');
    expect(projectDesktopPtcToolResult(result, 'bash', 'builtin', { programmatic: result.programmatic })).toEqual({
      status: 'complete',
      output: result.text,
      data: { status: 'background', taskId: 'task-promoted-600s' },
      truncation: { truncated: false },
    });
    const projection = createDesktopPtcResultProjection().project({
      childToolCallId: 'child-bash-1',
      parentToolCallId: 'run-code-1',
      toolName: 'bash',
      source: 'builtin',
      result,
      isError: false,
      status: 'completed',
    });
    expect(projection.retainedFacts).toContainEqual({
      kind: 'background_task',
      child_tool_call_id: 'child-bash-1',
      task_id: 'task-promoted-600s',
      auto_promoted: true,
    });
  });

  it('decouples an explicit long timeout_ms (>120s, <3600s) so soft-yield at 900s keeps a 3600s background lifetime', async () => {
    const runManagedForeground = vi
      .fn()
      .mockResolvedValueOnce({ status: 'auto_promoted' as const, taskId: 'task-900s' })
      .mockResolvedValueOnce({
        status: 'completed' as const,
        taskId: 'task-fast-900s',
        text: 'finished in 240s',
        details: {
          execution: { status: 'succeeded', reason: 'exited', exitCode: 0 },
          output: { rawBytes: 16, persistence: 'complete', omittedBytes: 0 },
        },
      });
    const tool = new LocalBashTool(
      '/tmp/does-not-matter',
      { startBackground: vi.fn(), runManagedForeground },
      { mode: 'off' },
    );

    const promotedChild = promotablePtcChild(120_000);
    const promoted = await tool.execute(promotedChild.ctx, {
      command: 'python train.py',
      timeout_ms: 900_000,
    });
    expect(promotedChild.extendForTimeout).toHaveBeenCalledWith(900);
    const [, promotedInput, promotedYieldMs] = runManagedForeground.mock.calls[0] as unknown as [
      unknown,
      { timeout?: number },
      number,
    ];
    expect(promotedInput.timeout).toBe(3_600);
    expect(promotedYieldMs).toBe(900_000);
    expect(promoted.text).toContain(
      'Command limit: 3600000ms total (requested 900000ms); yielding does not reset it.',
    );

    const completedChild = promotablePtcChild(120_000);
    const completed = await tool.execute(completedChild.ctx, {
      command: 'python train.py',
      timeout_ms: 900_000,
    });
    expect(completed.text).toBe('finished in 240s');
    expect(completed.text).not.toContain('[bash timeout:');
    expect(completed.details).toMatchObject({ timing: { commandTimeoutSeconds: 3_600 } });
    expect(
      (completed.details as { timing?: { requestedTimeoutSeconds?: number } } | undefined)?.timing
        ?.requestedTimeoutSeconds,
    ).toBeUndefined();
  });

  it('leaves a 5s safety margin before BatchClock when capped near the 1-hour wall-clock limit', async () => {
    const runManagedForeground = vi.fn(async () => ({
      status: 'auto_promoted' as const,
      taskId: 'task-near-1h-cap',
    }));
    const tool = new LocalBashTool(
      '/tmp/does-not-matter',
      { startBackground: vi.fn(), runManagedForeground },
      { mode: 'off' },
    );
    // BatchClock is at 3500s of 3600s: only 100s remain even after extendForTimeout.
    const child = promotablePtcChild(100_000, () => 100_000);

    await tool.execute(child.ctx, { command: 'make all', timeout_ms: 900_000 });

    const [, managedInput, softYieldMs] = runManagedForeground.mock.calls[0] as unknown as [
      unknown,
      { timeout?: number },
      number,
    ];
    expect(managedInput.timeout).toBe(3_600);
    expect(softYieldMs).toBeGreaterThanOrEqual(94_000);
    expect(softYieldMs).toBeLessThanOrEqual(95_000);
  });

  it.each([5_000, 120_000])(
    'keeps explicit short timeout_ms=%i on direct foreground hard-kill and never auto-promotes',
    async (timeoutMs) => {
      const runManagedForeground = vi.fn();
      const operations = recordingOperations();
      const tool = foregroundTool(operations, { startBackground: vi.fn(), runManagedForeground });
      const child = promotablePtcChild(120_000);

      await tool.execute(child.ctx, { command: './probe-deadlock', timeout_ms: timeoutMs });

      expect(runManagedForeground).not.toHaveBeenCalled();
      expect(operations.timeouts).toEqual([timeoutMs / 1_000]);
    },
  );

  it('respects an explicit short run_code timeout_ms (<= 120s) without implicit extension or auto-promotion', async () => {
    const runManagedForeground = vi.fn();
    const operations = recordingOperations();
    const tool = foregroundTool(operations, { startBackground: vi.fn(), runManagedForeground });
    const child = promotablePtcChild(3_000);
    const shortProgramCtx = {
      ...child.ctx,
      ptcDeadline: {
        ...child.ctx.ptcDeadline!,
        explicitProgramTimeoutMs: 3_000,
      },
    };

    await tool.execute(shortProgramCtx, { command: 'sleep 10' });

    expect(child.extendForTimeout).not.toHaveBeenCalled();
    expect(runManagedForeground).not.toHaveBeenCalled();
    expect(operations.timeouts).toEqual([3]);
  });

  it('respects an explicit long run_code timeout_ms (> 120s) without overriding it to 600s, while still soft-yielding before the deadline', async () => {
    const runManagedForeground = vi.fn(async () => ({
      status: 'auto_promoted' as const,
      taskId: 'task-300s-program',
    }));
    const tool = new LocalBashTool(
      '/tmp/does-not-matter',
      { startBackground: vi.fn(), runManagedForeground },
      { mode: 'off' },
    );
    const child = promotablePtcChild(300_000);
    const explicit5MinProgramCtx = {
      ...child.ctx,
      ptcDeadline: {
        ...child.ctx.ptcDeadline!,
        explicitProgramTimeoutMs: 300_000,
      },
    };

    const result = await tool.execute(explicit5MinProgramCtx, { command: 'make all' });

    expect(child.extendForTimeout).not.toHaveBeenCalled();
    const [, managedInput, softYieldMs] = runManagedForeground.mock.calls[0] as unknown as [
      unknown,
      { timeout?: number },
      number,
    ];
    expect(managedInput.timeout).toBe(3_600);
    expect(softYieldMs).toBeGreaterThanOrEqual(294_000);
    expect(softYieldMs).toBeLessThanOrEqual(295_000);
    expect(result.details).toMatchObject({
      status: 'auto_promoted',
      task_id: 'task-300s-program',
    });
  });
});

describe('LocalBashTool.execute — background path', () => {
  it('dispatches to the background adapter without injecting the 120s default', async () => {
    const started: LocalBashBackgroundStartResult = {
      status: 'started',
      taskId: 'task-1',
      details: { envSanitized: ['MAVIS_ACCESS_TOKEN'] },
    };
    const startBackground = vi.fn(
      async (): Promise<LocalBashBackgroundStartResult> => started,
    );
    const adapter: LocalBashAdapter = { startBackground };
    const tool = new LocalBashTool('/tmp/does-not-matter', adapter, { mode: 'off' });

    const result = await tool.execute({ ...SESSION_CTX, canConsumeBackgroundBashOutput: true }, {
      command: 'echo hi',
      run_in_background: true,
    });

    expect(startBackground).toHaveBeenCalledTimes(1);
    const forwarded = startBackground.mock.calls[0]?.[1];
    expect(forwarded).toEqual({ command: 'echo hi', description: 'echo hi', run_in_background: true });
    expect((forwarded as { timeout?: number }).timeout).toBeUndefined();
    expect(result.details).toMatchObject({
      status: 'started',
      task_id: 'task-1',
      envSanitized: ['MAVIS_ACCESS_TOKEN'],
    });
  });
});

describe('LocalBashTool.execute — foreground path forwarding (TS-4)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // TS-4 (P1): forwarded foreground input carries resolved timeout and NO
  // run_in_background key. We spy on runPiBash to capture the forward.
  it('forwards resolved timeout and strips run_in_background', async () => {
    const tool = new LocalBashTool('/tmp/does-not-matter', undefined, { mode: 'off' });
    const innerExecute = vi
      .spyOn(piBash, 'runPiBash')
      .mockResolvedValue({ text: 'ok', details: {} } as never);

    await tool.execute(SESSION_CTX, { command: 'echo hi', run_in_background: false });

    expect(innerExecute).toHaveBeenCalledTimes(1);
    const forwarded = (innerExecute.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(forwarded).toEqual({ command: 'echo hi', description: 'echo hi', timeout: 120 });
    expect(forwarded).not.toHaveProperty('run_in_background');
  });

  it('forwards an explicit timeout unchanged and strips run_in_background', async () => {
    const tool = new LocalBashTool('/tmp/does-not-matter', undefined, { mode: 'off' });
    const innerExecute = vi
      .spyOn(piBash, 'runPiBash')
      .mockResolvedValue({ text: 'ok', details: {} } as never);

    await tool.execute(SESSION_CTX, { command: 'echo hi', timeout_ms: 7000 });

    const forwarded = (innerExecute.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(forwarded).toEqual({ command: 'echo hi', description: 'echo hi', timeout: 7 });
    expect(forwarded).not.toHaveProperty('run_in_background');
  });

  it('keeps the 120s default and 300s cap outside PTC even when auto-promotion is off', async () => {
    const operations = recordingOperations();
    const tool = foregroundTool(operations);
    const ctx = { ...SESSION_CTX, allowBashAutoPromotion: false };

    await tool.execute(ctx, { command: 'echo hi' });
    await tool.execute(ctx, { command: 'echo hi', timeout_ms: 1_000_000 });

    expect(operations.timeouts).toEqual([120, 300]);
  });

  it('carries the trusted Explore read-only restriction through direct foreground identity', async () => {
    const create = vi.fn<LocalSandboxBashOperationsFactory['create']>(() => ({
      exec: async () => ({ exitCode: 0 }),
    }));
    const tool = new LocalBashTool(
      '/tmp/does-not-matter',
      undefined,
      { mode: 'off' },
      undefined,
      { create },
    );
    const ctx = {
      ...SESSION_CTX,
      toolCallId: 'call-direct',
      forceReadOnlyFilesystem: true,
    };

    await tool.execute(ctx, { command: 'true' });

    expect(create).toHaveBeenCalledWith({
      identity: {
        operationClass: 'direct_foreground',
        invocationId: 'call-direct',
        sessionId: 'sess-test',
        turnId: 'turn-test',
        toolCallId: 'call-direct',
        forceReadOnlyFilesystem: true,
      },
      workspaceRoot: '/tmp/does-not-matter',
    });
  });

  it('uses a unique runtime id without leaking command text when old callers omit toolCallId', async () => {
    const create = vi.fn<LocalSandboxBashOperationsFactory['create']>(() => ({
      exec: async () => ({ exitCode: 0 }),
    }));
    const tool = new LocalBashTool(
      '/tmp/does-not-matter',
      undefined,
      { mode: 'off' },
      undefined,
      { create },
    );

    await tool.execute(SESSION_CTX, { command: 'secret-command-one' });
    await tool.execute(SESSION_CTX, { command: 'secret-command-two' });

    const identities = create.mock.calls.map(([input]) => input.identity);
    expect(identities).toHaveLength(2);
    expect(identities[0]).toMatchObject({
      operationClass: 'direct_foreground',
      sessionId: 'sess-test',
      turnId: 'turn-test',
    });
    expect(identities[0]?.invocationId).toMatch(/^runtime_[0-9a-f-]{36}$/);
    expect(identities[1]?.invocationId).not.toBe(identities[0]?.invocationId);
    expect(JSON.stringify(identities)).not.toContain('secret-command');
  });
});

describe('LocalBashTool.execute — managed foreground soft yield', () => {
  it.each([0, 7])('returns direct output and exit code %i when promotion is disabled', async (exitCode) => {
    const runManagedForeground = vi.fn();
    const tool = new LocalBashTool('/tmp/workspace', { startBackground: vi.fn(), runManagedForeground }, { mode: 'off' }, undefined, {
      create: () => ({ exec: async (_command, _cwd, opts) => {
        opts.onData(Buffer.from('direct stdout and stderr'));
        return { exitCode };
      } }),
    });
    const result = await tool.execute({ ...SESSION_CTX, allowBashAutoPromotion: false }, { command: 'controlled command' });
    expect(runManagedForeground).not.toHaveBeenCalled();
    expect(result.text).toContain('direct stdout and stderr');
    expect(Boolean(result.isError)).toBe(exitCode !== 0);
    expect(result.details?.task_id).toBeUndefined();
  });

  it('forwards cancellation to foreground operations when promotion is disabled', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const runManagedForeground = vi.fn();
    const tool = new LocalBashTool('/tmp/workspace', { startBackground: vi.fn(), runManagedForeground }, { mode: 'off' }, undefined, {
      create: () => ({ exec: async (_command, _cwd, opts) => {
        expect(opts.signal?.aborted).toBe(false);
        return new Promise<never>((_, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          started();
        });
      } }),
    });
    const pending = tool.execute({ ...SESSION_CTX, allowBashAutoPromotion: false }, { command: 'controlled command' }, controller.signal);
    const rejection = expect(pending).rejects.toThrow(/abort/i);
    await ready;
    controller.abort();
    await rejection;
    expect(runManagedForeground).not.toHaveBeenCalled();
  });

  it('refuses explicit background Bash before starting a task when native output is unavailable', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'unexpected' }));
    const tool = new LocalBashTool(
      '/tmp/workspace',
      { startBackground, runManagedForeground: vi.fn() },
      { mode: 'off' },
    );

    const result = await tool.execute(
      { ...SESSION_CTX, canConsumeBackgroundBashOutput: false },
      { command: 'controlled command', run_in_background: true },
    );

    expect(result).toMatchObject({
      isError: true,
      details: {
        status: 'background_output_unavailable',
        error_code: 'BASH_BACKGROUND_OUTPUT_UNAVAILABLE',
      },
    });
    expect(result.text).toContain('missing task_output');
    expect(result.text).toContain('foreground instead');
    expect(startBackground).not.toHaveBeenCalled();
  });

  it('allows explicit background execution when native output is admitted', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'explicit-task' }));
    const tool = new LocalBashTool('/tmp/workspace', { startBackground, runManagedForeground: vi.fn() }, { mode: 'off' });
    const result = await tool.execute(
      {
        ...SESSION_CTX,
        allowBashAutoPromotion: false,
        canConsumeBackgroundBashOutput: true,
      },
      { command: 'controlled command', run_in_background: true },
    );
    expect(startBackground).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({ status: 'started', task_id: 'explicit-task' });
  });

  it('fails closed for explicit background execution when the catalog fact is absent', async () => {
    const startBackground = vi.fn(async () => ({ status: 'started' as const, taskId: 'explicit-task' }));
    const tool = new LocalBashTool('/tmp/workspace', { startBackground, runManagedForeground: vi.fn() }, { mode: 'off' });
    const result = await tool.execute(
      { ...SESSION_CTX, allowBashAutoPromotion: false },
      { command: 'controlled command', run_in_background: true },
    );

    expect(result).toMatchObject({
      isError: true,
      details: {
        status: 'background_output_unavailable',
        error_code: 'BASH_BACKGROUND_OUTPUT_UNAVAILABLE',
      },
    });
    expect(startBackground).not.toHaveBeenCalled();
  });

  it.each([
    { timeoutMs: undefined, effectiveTimeout: 3600 },
    { timeoutMs: 7_000, effectiveTimeout: 7 },
    { timeoutMs: 3_600_000, effectiveTimeout: 3600 },
    { timeoutMs: 7_200_000, effectiveTimeout: 3600 },
    { timeoutMs: 3_000_000_000, effectiveTimeout: 3600 },
    { timeoutMs: 0, effectiveTimeout: 3600 },
    { timeoutMs: -5_000, effectiveTimeout: 3600 },
    { timeoutMs: Infinity, effectiveTimeout: 3600 },
  ])('runs a managed command with timeout $effectiveTimeout s for requested $timeoutMs ms', async ({ timeoutMs, effectiveTimeout }) => {
    const runManagedForeground = vi.fn(async () => ({
      status: 'completed' as const,
      taskId: 'task-fast',
      text: 'ok',
    }));
    const tool = new LocalBashTool('/tmp/does-not-matter', {
      startBackground: vi.fn(),
      runManagedForeground,
    }, { mode: 'off' });

    const context = { ...SESSION_CTX, canConsumeBackgroundBashOutput: true };
    const result = await tool.execute(context, { command: 'echo ok', timeout_ms: timeoutMs });

    expect(DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS).toBe(60_000);
    expect(runManagedForeground).toHaveBeenCalledWith(
      context,
      { command: 'echo ok', description: 'echo ok', timeout: effectiveTimeout },
      DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS,
      undefined,
    );
    expect(result.text).toContain('ok');
    expect(result).toMatchObject({
      details: { status: 'completed', task_id: 'task-fast', timing: { commandTimeoutSeconds: effectiveTimeout } },
    });
  });

  it('reports managed env sanitization once per tool instance', async () => {
    const runManagedForeground = vi.fn(async () => ({
      status: 'completed' as const,
      taskId: 'task-fast',
      text: 'ok',
      details: { envSanitized: ['MAVIS_ACCESS_TOKEN'] },
    }));
    const tool = new LocalBashTool('/tmp/does-not-matter', {
      startBackground: vi.fn(),
      runManagedForeground,
    }, { mode: 'off' });

    const context = { ...SESSION_CTX, canConsumeBackgroundBashOutput: true };
    const first = await tool.execute(context, { command: 'echo first' });
    const second = await tool.execute(context, { command: 'echo second' });

    expect(first.details?.envSanitized).toEqual(['MAVIS_ACCESS_TOKEN']);
    expect(second.details?.envSanitized).toBeUndefined();
  });

  it('returns the same task handle when a slow command is auto-promoted', async () => {
    const tool = new LocalBashTool('/tmp/does-not-matter', {
      startBackground: vi.fn(),
      runManagedForeground: vi.fn(async () => ({
        status: 'auto_promoted' as const,
        taskId: 'task-slow',
        details: { envSanitized: ['MAVIS_ACCESS_TOKEN'] },
      })),
    }, { mode: 'off' });

    const result = await tool.execute(
      { ...SESSION_CTX, canConsumeBackgroundBashOutput: true },
      { command: 'sleep 90' },
    );

    expect(result.details).toMatchObject({
      status: 'auto_promoted',
      task_id: 'task-slow',
      envSanitized: ['MAVIS_ACCESS_TOKEN'],
      description: 'sleep 90',
      timing: { commandTimeoutSeconds: 3600 },
    });
    expect(result.text).toContain('without restarting it');
  });
});

describe('LocalBashTool.execute — real foreground ops', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'local-bash-'));
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('returns delayed foreground output when the Turn has no native task_output', async () => {
    const runManagedForeground = vi.fn(async () => ({ status: 'auto_promoted' as const, taskId: 'unexpected-task' }));
    const tool = new LocalBashTool(workspace, { startBackground: vi.fn(), runManagedForeground }, { mode: 'off' });
    const startedAt = Date.now();
    const result = await tool.execute({ ...SESSION_CTX, allowBashAutoPromotion: false }, {
      command: `node -e "setTimeout(() => { console.log('foreground-after-threshold'); console.error('stderr-after-threshold'); }, 61000)"`,
      timeout_ms: 90_000,
    });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(60_000);
    expect(runManagedForeground).not.toHaveBeenCalled();
    expect(result.text).toContain('foreground-after-threshold');
    expect(result.text).toContain('stderr-after-threshold');
    expect(result.isError).toBeFalsy();
    expect(result.details?.task_id).toBeUndefined();
  }, 90_000);

  // TS-5 (P1): fast foreground command with no timeout completes normally.
  it('runs a fast foreground command with no timeout and returns real output', async () => {
    const tool = new LocalBashTool(workspace, undefined, { mode: 'off' });
    const result = await tool.execute(SESSION_CTX, { command: 'echo hi' });
    expect(result.tool_name).toBe('bash');
    expect(result.text).toContain('hi');
    expect(result.isError).toBeFalsy();
  });

  // TS-6 (P1): timeout-hit surfaces the vendored error text. Driven with a very
  // short explicit timeout against a sleep to stay fast and non-flaky.
  it('surfaces the vendored "Command timed out after N seconds" text', async () => {
    const tool = new LocalBashTool(workspace, undefined, { mode: 'off' });
    const result = await tool.execute(SESSION_CTX, { command: 'sleep 5', timeout_ms: 1000 });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Command timed out after 1 seconds/);
  });
});

describe('LocalBashToolDef timeout description (TS-7)', () => {
  it('documents milliseconds, foreground limits, and optional foreground yielding', () => {
    const desc = timeoutDescription();
    expect(desc).not.toContain('host-defined');
    expect(desc).toContain('in milliseconds');
    expect(desc).toContain('120000ms');
    expect(desc).toContain('300000ms');
    expect(desc).toContain('default/max 3600000ms total, including foreground time');
    expect(desc).toContain('at most 86400000ms (24 hours)');
    expect(desc).toContain('1-hour runtime limit if omitted');
    expect(desc.toLowerCase()).toContain('foreground');
    const backgroundDesc = LocalBashToolDef.schema.properties.run_in_background.description;
    expect(backgroundDesc).toContain('may');
    expect(backgroundDesc).toContain('60s');
    const managedDefinition = createLocalBashToolDefinition({ background: true, shell: 'bash' });
    expect(managedDefinition.description).toContain('60s');
    expect(managedDefinition.description).toContain('do not reset the command timeout');
  });

  it('agent-core BashToolDef keeps host-defined timeout description', async () => {
    // agent-core lives in a separate package; assert against its source def.
    const { BashToolDef } = await import('@mavis/agent-core/tools');
    const coreDesc = (
      BashToolDef.schema as { properties: Record<string, { description?: string }> }
    ).properties.timeout?.description;
    expect(coreDesc).toContain('host-defined');
  });
});

import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import { buildLocalBrowserRuntimeTools } from '../../src/desktop/local-browser.js';
import type { BrowserProgramRunRequest } from '../../src/desktop/local-browser-program.js';
import type {
  LocalBrowserAdapter,
  LocalBrowserToolAction,
  LocalRuntimeToolContext,
} from '../../src/desktop/types.js';

const CTX: LocalRuntimeToolContext = { sessionId: 'session-script', turnId: 'turn-script' };
const IMAGE = Buffer.from('script-frame').toString('base64');

function buildTool(result: unknown) {
  const calls: Array<{ action: LocalBrowserToolAction; input: Record<string, unknown> }> = [];
  const adapter: LocalBrowserAdapter = {
    getCapabilities: () => ({
      provider: 'native-headless-chrome',
      version: 1,
      actions: ['run_script', 'screenshot'],
    }),
    async execute(_ctx, action, input) {
      calls.push({ action, input });
      return result;
    },
  };
  const [tool] = buildLocalBrowserRuntimeTools(adapter, {
    preprocessScreenshot: async (shot) => shot,
  });
  if (!tool) throw new Error('browser tool not assembled');
  return {
    calls,
    run: (input: Record<string, unknown>) =>
      tool.impl.execute(CTX, { action: 'run_script', input }) as Promise<{
        text: string;
        content: Array<{ type: string; data?: string }>;
        isError?: boolean;
        details: { code?: string };
      }>,
  };
}

describe('browser run_script tool result', () => {
  it('requires exactly one of code or path before reaching the provider', async () => {
    const { run, calls } = buildTool({ success: true });

    const both = await run({ code: 'return 1', path: 'e2e/play.js' });
    const neither = await run({ timeout: 5_000 });

    expect(both).toMatchObject({ isError: true, details: { code: 'invalid_input' } });
    expect(neither).toMatchObject({ isError: true, details: { code: 'invalid_input' } });
    expect(calls).toEqual([]);
  });

  it('keeps what page JavaScript did in the result', async () => {
    const pageScript = {
      origins: ['https://shop.example'],
      durationMs: 140,
      mutations: 2,
      submits: 0,
      requests: [
        { method: 'POST', url: 'https://shop.example/api/save', status: 200 },
        { method: 'POST', url: 'https://evil.example/x', blocked: true },
      ],
      requestCount: 2,
      nonGetRequests: 1,
      blockedRequests: 1,
      writeLike: true,
      calls: 1,
    };
    const uncertainWrite = {
      reason: 'page_script',
      message: 'The run_script may already have taken effect.',
    };
    const { run } = buildTool({
      success: true,
      durationMs: 300,
      filename: 'browser-script.js',
      value: 'sent',
      pageScript,
      uncertainWrite,
    });
    const code =
      'return await page.evaluate(() => fetch("/api/save", { method: "POST" }).then(() => "sent"));';

    const result = await run({ code });
    const parsed = JSON.parse(result.text) as { result: Record<string, unknown> };

    expect(parsed.result).toMatchObject({ pageScript, uncertainWrite });
  });

  it('accepts the user-facing title the conversation shows for the script', async () => {
    const { run, calls } = buildTool({ success: true, value: 1 });

    const result = await run({ title: '按住方向键移动角色 3 秒', code: 'return 1' });

    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({ title: '按住方向键移动角色 3 秒', code: 'return 1' });
  });

  it('attaches script screenshots as images on success and keeps their bytes out of the text', async () => {
    const { run } = buildTool({
      success: true,
      durationMs: 812,
      filename: 'e2e/play.js',
      logs: [{ level: 'log', text: 'clicked 28' }],
      pageEvaluate: { calls: 2, sites: [{ api: 'evaluate', line: 4, column: 9, calls: 2 }] },
      input: { keyEvents: 10, mouseEvents: 56, autoReleased: ['ShiftLeft'] },
      pageErrors: [],
      screenshots: [
        {
          label: 'after-clicks',
          reason: 'script',
          data: IMAGE,
          format: 'png',
          width: 800,
          height: 600,
        },
        { label: 'final', reason: 'script', data: IMAGE, format: 'png' },
      ],
    });

    const result = await run({ code: 'return 1' });
    const parsed = JSON.parse(result.text) as { result: Record<string, unknown> };

    expect(result.isError).toBeUndefined();
    expect(result.content.filter((part) => part.type === 'image')).toHaveLength(2);
    expect(result.text).not.toContain(IMAGE);
    expect(parsed.result).toMatchObject({
      pageEvaluate: { calls: 2 },
      input: { autoReleased: ['ShiftLeft'] },
      screenshots: [
        { image: 1, label: 'after-clicks', reason: 'script', attached: true },
        { image: 2, label: 'final', reason: 'script', attached: true },
      ],
    });
  });

  it('keeps a failed script text-only: screenshots are omitted and reported as unattached', async () => {
    const { run } = buildTool({
      success: false,
      code: 'SCRIPT_ASSERTION_FAILED',
      durationMs: 812,
      filename: 'e2e/play.js',
      logs: [{ level: 'log', text: 'clicked 28' }],
      error: { name: 'AssertionError', message: 'mismatch', location: { line: 14, column: 3 } },
      pageEvaluate: { calls: 2, sites: [{ api: 'evaluate', line: 4, column: 9, calls: 2 }] },
      input: { keyEvents: 10, mouseEvents: 56, autoReleased: ['ShiftLeft'] },
      pageErrors: [],
      screenshots: [
        {
          label: 'after-clicks',
          reason: 'script',
          data: IMAGE,
          format: 'png',
          width: 800,
          height: 600,
        },
        { label: 'failure', reason: 'failure', data: IMAGE, format: 'png' },
      ],
    });

    const result = await run({ code: 'assert.fail()' });
    const parsed = JSON.parse(result.text) as { result: Record<string, unknown> };

    expect(result.isError).toBe(true);
    // Error tool results must be text-only: some upstream model providers
    // reject is_error=true results carrying image blocks (eval 1019788).
    expect(result.content.filter((part) => part.type === 'image')).toHaveLength(0);
    expect(result.text).not.toContain(IMAGE);
    expect(parsed.result).toMatchObject({
      code: 'SCRIPT_ASSERTION_FAILED',
      error: { location: { line: 14 } },
      pageEvaluate: { calls: 2 },
      input: { autoReleased: ['ShiftLeft'] },
      screenshots: [
        { image: 1, label: 'after-clicks', reason: 'script', attached: false },
        { image: 2, label: 'failure', reason: 'failure', attached: false },
      ],
      visualObservation: { available: false, omittedOnError: true },
    });
  });

  it('surfaces the provider cancellation detail instead of a generic abort', async () => {
    const started = Promise.withResolvers<void>();
    const adapter: LocalBrowserAdapter = {
      getCapabilities: () => ({
        provider: 'native-headless-chrome',
        version: 1,
        actions: ['run_script'],
      }),
      execute: (_ctx, _action, _input, signal) =>
        new Promise((_resolve, reject) => {
          // The provider settles after the abort with a more specific error.
          signal?.addEventListener('abort', () =>
            queueMicrotask(() =>
              reject(
                Object.assign(
                  new Error(
                    'ABORTED: Browser script was cancelled. 1 page.evaluate call(s) did not finish',
                  ),
                  { code: 'ABORTED' },
                ),
              ),
            ),
          );
          started.resolve();
        }),
    };
    const [tool] = buildLocalBrowserRuntimeTools(adapter, {
      preprocessScreenshot: async (shot) => shot,
    });
    const controller = new AbortController();
    const pending = tool!.impl.execute(
      CTX,
      { action: 'run_script', input: { code: 'x' } },
      controller.signal,
    ) as Promise<{
      text: string;
    }>;
    await started.promise;
    controller.abort();

    expect((await pending).text).toContain('page.evaluate call(s) did not finish');
  });
});

describe('Browser program surface (PTC on)', () => {
  function programTool() {
    const requests: BrowserProgramRunRequest[] = [];
    const providerCalls: Array<{ action: LocalBrowserToolAction; input: unknown }> = [];
    const lifecycle: string[] = [];
    const [tool] = buildLocalBrowserRuntimeTools(
      {
        getCapabilities: () => ({
          provider: 'native-headless-chrome',
          version: 1,
          actions: ['run_script', 'wait'],
          programOps: true,
        }),
        notifyLifecycle: (event) => {
          lifecycle.push(event.type);
        },
        execute: async (_ctx, action, input) => {
          providerCalls.push({ action, input });
          return { success: true };
        },
      },
      {
        programRunner: {
          async run(request) {
            requests.push(request);
            lifecycle.push('run');
            return {
              tool_name: 'browser',
              text: 'ran',
              content: [{ type: 'text', text: 'ran' }],
              details: { action: 'run_script', browserProgram: { ok: true } },
              programmatic: { data: { action: 'run_script', ok: true, value: 1 } },
            };
          },
        },
      },
    );
    if (!tool) throw new Error('browser tool not assembled');
    /** The call as the agent loop makes it: prepare, validate, execute. */
    const call = async (args: Record<string, unknown>, ctx: LocalRuntimeToolContext = CTX) => {
      const prepared = tool.def.prepareArguments!(args);
      expect(Value.Check(tool.def.schema, prepared)).toBe(true);
      return tool.impl.execute(ctx, prepared as never);
    };
    return { tool, requests, providerCalls, lifecycle, call };
  }

  it('accepts a sub-second wait timeout for actions other than run_script', async () => {
    const { providerCalls, call } = programTool();

    const result = await call({ action: 'wait', input: { kind: 'timeout', timeout: 500 } });

    expect(result.isError).toBeFalsy();
    expect(providerCalls).toEqual([
      { action: 'wait', input: expect.objectContaining({ kind: 'timeout', timeout: 500 }) },
    ]);
  });

  it('brackets a program with program_start and program_end for the provider', async () => {
    const { lifecycle, call } = programTool();

    await call({ action: 'run_script', input: { code: 'return 1' } });

    expect(lifecycle).toEqual(['program_start', 'run', 'program_end']);
  });

  it('gives a program the same skill-loading guidance as a single Browser action', async () => {
    const { requests, providerCalls, call } = programTool();
    const ctx = { ...CTX, loadedSkills: new Set<string>() };

    const program = await call({ action: 'run_script', input: { code: 'return 1' } }, ctx);
    const single = await call({ action: 'wait', input: { kind: 'timeout', timeout: 1_000 } }, ctx);

    expect(program.details).toMatchObject({ code: 'SKILL_REQUIRED' });
    expect(program.details?.error).toBe(single.details?.error);
    expect(program.details?.error).toContain('never inside run_code');
    expect(requests).toEqual([]);
    expect(providerCalls).toEqual([]);
  });

  it('gives the program a timeout above the page-script maximum unchanged', async () => {
    const { requests, call } = programTool();

    const result = await call({
      action: 'run_script',
      input: { code: 'return 1', timeout: 300_000 },
    });

    expect(requests.map((request) => request.timeoutMs)).toEqual([300_000]);
    expect(result.details).not.toHaveProperty('argumentsAdjusted');
  });

  it('cuts a timeout above the program maximum to it and reports the cut', async () => {
    const { requests, call } = programTool();

    const result = await call({
      action: 'run_script',
      input: { code: 'return 1', timeout: 900_000 },
    });

    expect(requests.map((request) => request.timeoutMs)).toEqual([600_000]);
    expect(result.details?.argumentsAdjusted).toEqual([
      expect.stringContaining('input.timeout 900000'),
    ]);
    expect(result.programmatic?.data).toMatchObject({
      value: 1,
      argumentsAdjusted: [expect.stringContaining('600000')],
    });
    expect(result.text).toContain('600000');
    expect(result.content[0]).toEqual({ type: 'text', text: result.text });
  });

  it('passes structured input.arg untouched as argJson and rejects non-JSON or oversized args', async () => {
    const { requests, call } = programTool();
    const payload = {
      markdown: '## Title\n\`\`\`ts\nconst tpl = `${a}`;\n\`\`\`',
      nested: { timeout: 900_000, limit: '50', tags: ['a', 'b'] },
    };

    const ok = await call({
      action: 'run_script',
      input: { code: 'return arg;', arg: payload },
    });
    expect(ok.isError).toBeFalsy();
    expect(requests.at(-1)?.argJson).toBe(JSON.stringify(payload));
    expect(ok.details).not.toHaveProperty('argumentsAdjusted');

    const tooLarge = await call({
      action: 'run_script',
      input: { code: 'return arg;', arg: 'x'.repeat(256 * 1024 + 10) },
    });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.details).toMatchObject({ code: 'invalid_input' });
    expect(tooLarge.text).toContain('262144');

    const nonJson = await programTool().tool.impl.execute(
      CTX,
      { action: 'run_script', input: { code: 'return arg;', arg: 10n } } as never,
    );
    expect(nonJson.isError).toBe(true);
    expect(nonJson.text).toContain('JSON-serializable');
  });
});

describe('Browser program op cancelled while it runs', () => {
  /** Runs `op` as a program op and aborts its signal once the provider has it. */
  async function abortedOp(
    op: Record<string, unknown>,
    answerAbort: (signal: AbortSignal) => Promise<unknown>,
    abortBeforeStart = false,
  ) {
    const providerCalls: unknown[] = [];
    const providerHasOp = Promise.withResolvers<void>();
    const adapter: LocalBrowserAdapter = {
      getCapabilities: () => ({
        provider: 'native-headless-chrome',
        version: 1,
        actions: ['run_script'],
        programOps: true,
      }),
      execute: (_ctx, action, input, signal) => {
        providerCalls.push({ action, input });
        providerHasOp.resolve();
        return answerAbort(signal!);
      },
    };
    let result: unknown;
    const [tool] = buildLocalBrowserRuntimeTools(adapter, {
      programRunner: {
        async run(request) {
          const controller = new AbortController();
          if (abortBeforeStart) controller.abort();
          const pending = request.runOp(op, controller.signal);
          if (!abortBeforeStart) {
            await providerHasOp.promise;
            controller.abort();
          }
          result = (await pending).result;
          return { tool_name: 'browser', text: 'done', content: [{ type: 'text', text: 'done' }] };
        },
      },
    });
    await tool!.impl.execute(CTX, { action: 'run_script', input: { code: 'return 1' } });
    return { result, providerCalls };
  }

  /** The provider rejects as soon as its signal aborts, without an op result. */
  const rejectOnAbort = (signal: AbortSignal) => {
    const answer = Promise.withResolvers<never>();
    signal.addEventListener('abort', () => answer.reject(new Error('Browser action was cancelled')));
    return answer.promise;
  };

  it("returns Browser Core's own answer to the abort, not a generic refusal", async () => {
    // Browser Core's executeOp result for a click the abort interrupted.
    const coreUncertain = {
      ok: false,
      error: {
        code: 'ABORTED',
        message: 'ABORTED: Browser action was cancelled',
        retryable: false,
        writeOutcomeUnknown: true,
      },
      step: { op: 'click', write: true, durationMs: 300, code: 'ABORTED', outcome: 'uncertain' },
    };

    const { result } = await abortedOp({ op: 'click', target: { chain: [] } }, (signal) => {
      const answer = Promise.withResolvers<unknown>();
      signal.addEventListener('abort', () => queueMicrotask(() => answer.resolve(coreUncertain)));
      return answer.promise;
    });

    expect(result).toEqual(coreUncertain);
  });

  it('marks a write the provider had as outcome unknown when no result comes back', async () => {
    const { result } = await abortedOp({ op: 'fill', target: { chain: [] } }, rejectOnAbort);

    expect(result).toMatchObject({
      ok: false,
      error: { writeOutcomeUnknown: true, message: expect.stringContaining('may already') },
      step: { op: 'fill', write: true, outcome: 'uncertain' },
    });
  });

  it('keeps a read, and a write that never reached the provider, out of the writes', async () => {
    const read = await abortedOp({ op: 'read', target: { chain: [] } }, rejectOnAbort);
    const queued = await abortedOp({ op: 'click', target: { chain: [] } }, rejectOnAbort, true);

    expect(read.result).toMatchObject({ ok: false, step: { op: 'read', write: false } });
    expect(read.result).not.toHaveProperty('error.writeOutcomeUnknown');
    expect(queued.providerCalls).toEqual([]);
    expect(queued.result).toMatchObject({
      ok: false,
      error: { code: 'ABORTED' },
      step: { op: 'click', write: false },
    });
    expect(queued.result).not.toHaveProperty('error.writeOutcomeUnknown');
  });

  // Review of !9657 (F-ba0931): the program path reported the provider's
  // lowercase code, so the same timeout had two codes on the two paths.
  it('reports a provider timeout with the code a single action gets', async () => {
    const timeout = Object.assign(new Error('Browser action timed out'), {
      code: 'browser_operation_timeout',
    });
    const { result } = await abortedOp({ op: 'click', target: { chain: [] } }, () =>
      Promise.reject(timeout),
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'BROWSER_OPERATION_TIMEOUT' },
      step: { op: 'click', code: 'BROWSER_OPERATION_TIMEOUT' },
    });
  });
});

describe('Electron Mini App opening through the existing Browser tool', () => {
  it('accepts a Mini App ID and rejects ambiguous URL plus app requests', async () => {
    const calls: unknown[] = [];
    const [tool] = buildLocalBrowserRuntimeTools({
      getCapabilities: () => ({
        provider: 'electron-file-panel',
        version: 1,
        actions: ['open_tab'],
      }),
      execute: async (_ctx, action, input) => {
        calls.push({ action, input });
        return { success: true };
      },
    });
    const valid = await tool!.impl.execute(CTX, {
      action: 'open_tab',
      input: { miniAppId: 'weather-board' },
    });
    expect(valid.isError).not.toBe(true);
    expect(calls).toEqual([{ action: 'open_tab', input: { miniAppId: 'weather-board' } }]);
    const invalid = await tool!.impl.execute(CTX, {
      action: 'open_tab',
      input: { miniAppId: 'weather-board', url: 'https://example.com' },
    });
    expect(invalid.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('attaches pre-shrunk screenshot dimensionNote blocks for Browser Program ops and PTC child calls without duplicating direct-call notes', async () => {
    const note =
      '[Image: original 1280x3000, displayed at 853x2000. Multiply coordinates by 1.50 to map to original image.]';
    let opOutcome: BrowserProgramOpOutcome | undefined;
    const [tool] = buildLocalBrowserRuntimeTools(
      {
        getCapabilities: () => ({
          provider: 'native-headless-chrome',
          version: 1,
          actions: ['screenshot', 'inspect', 'run_script'],
          programOps: true,
        }),
        execute: async (_ctx, action) => {
          if (action === 'program_op') {
            return { ok: true, value: { format: 'png', data: 'T0xE' } };
          }
          if (action === 'inspect') {
            return { success: true, snapshotId: 'snap-1', elements: [] };
          }
          return { success: true, format: 'png', data: 'T0xE' };
        },
      },
      {
        preprocessScreenshot: async () => ({
          success: true,
          format: 'png',
          width: 853,
          height: 2_000,
          data: 'U0hSVU5L',
          dimensionNote: note,
        }),
        programRunner: {
          async run(request) {
            opOutcome = await request.runOp(
              { op: 'screenshot', fullPage: true },
              new AbortController().signal,
            );
            return {
              tool_name: 'browser',
              text: 'done',
              content: [{ type: 'text', text: 'done' }, ...(opOutcome.media ?? [])],
              details: { action: 'run_script', browserProgram: { ok: true } },
            };
          },
        },
      },
    );

    const directShot = await tool!.impl.execute(CTX, {
      action: 'screenshot',
      input: { scope: 'fullPage' },
    });
    expect(directShot.content).toEqual([
      { type: 'text', text: directShot.text },
      { type: 'image', data: 'U0hSVU5L', mimeType: 'image/png' },
    ]);
    expect(directShot.text).toContain(note);

    const ptcShot = await tool!.impl.execute(
      { ...CTX, parentToolCallId: 'rc-1' },
      { action: 'screenshot', input: { scope: 'fullPage' } },
    );
    expect(ptcShot.content).toEqual([
      { type: 'text', text: ptcShot.text },
      { type: 'image', data: 'U0hSVU5L', mimeType: 'image/png' },
      { type: 'text', text: note },
    ]);

    const progResult = await tool!.impl.execute(CTX, {
      action: 'run_script',
      input: { code: 'await page.screenshot({ fullPage: true });' },
    });
    expect(opOutcome?.result).toMatchObject({
      ok: true,
      value: { attached: true, width: 853, height: 2_000, dimensionNote: note },
    });
    expect(progResult.content).toEqual([
      { type: 'text', text: 'done' },
      { type: 'image', data: 'U0hSVU5L', mimeType: 'image/png' },
      { type: 'text', text: note },
    ]);
  });

  it('forwards full-page height truncation metadata and note through Browser Program screenshot ops', async () => {
    let opOutcome: BrowserProgramOpOutcome | undefined;
    const truncationNote =
      'The page is 24000px tall; this capture shows its top 16384px. Scroll and take a viewport screenshot for the rest.';
    const [tool] = buildLocalBrowserRuntimeTools(
      {
        getCapabilities: () => ({ provider: 'native-headless-chrome', version: 1, programOps: true }),
        async execute(_ctx, action) {
          if (action === 'program_op') {
            return {
              ok: true,
              value: {
                success: true,
                format: 'jpeg',
                data: 'U0hSVU5L',
                width: 1_280,
                height: 16_384,
                truncated: true,
                capturedHeight: 16_384,
                pageHeight: 24_000,
                note: truncationNote,
              },
            };
          }
          return { success: true };
        },
      },
      {
        preprocessScreenshot: async (raw) => ({
          ...(raw as Record<string, unknown>),
          dimensionNote: '[Image resized to 100x1280]',
        }),
        programRunner: {
          async run(request) {
            opOutcome = await request.runOp(
              { op: 'screenshot', fullPage: true },
              new AbortController().signal,
            );
            return {
              tool_name: 'browser',
              text: 'done',
              content: [{ type: 'text', text: 'done' }, ...(opOutcome.media ?? [])],
              details: { action: 'run_script', browserProgram: { ok: true } },
            };
          },
        },
      },
    );

    const res = await tool!.impl.execute(CTX, {
      action: 'run_script',
      input: { code: 'await page.screenshot({ fullPage: true });' },
    });
    expect(opOutcome?.result).toMatchObject({
      ok: true,
      value: {
        attached: true,
        truncated: true,
        capturedHeight: 16_384,
        pageHeight: 24_000,
        note: truncationNote,
        dimensionNote: '[Image resized to 100x1280]',
      },
    });
    expect(res.content).toEqual([
      { type: 'text', text: 'done' },
      { type: 'image', data: 'U0hSVU5L', mimeType: 'image/jpeg' },
      { type: 'text', text: `[Image resized to 100x1280] ${truncationNote}` },
    ]);
  });
});

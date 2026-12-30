import { GOAL_COMPLETION_TOOL_REFUSAL, GOAL_FINAL_REPLY_RETRY_PROMPT } from '@mavis/goal';
import { describe, expect, it } from 'vitest';

import {
  combineLocalTurnToolPolicyGuards,
  createGoalBudgetToolPolicyGuard,
} from './goal-budget-tool-policy.js';
import { createGoalFinalReply } from './goal-final-reply.js';

type Handler = (...args: never[]) => unknown;

function install(options: Parameters<typeof createGoalFinalReply>[0] = {}) {
  const finalReply = createGoalFinalReply(options);
  const handlers = new Map<string, Handler>();
  finalReply.extension.init({
    on: (event: string, handler: Handler) => handlers.set(event, handler),
  } as never);
  const call = (event: string, ...args: unknown[]) =>
    (handlers.get(event) as (...values: unknown[]) => unknown)(...args);
  return { finalReply, handlers, call };
}

const turn = { sessionId: 'sess_1', turnId: 'turn_1' };
// The agent run's context object: the same object reaches every tool hook of one run.
const run = { messages: [] };
const otherRun = { messages: [] };

function toolResult(name: string, details: unknown, isError = false, context: object = run) {
  return { toolCall: { name }, result: { details }, isError, context };
}

function acceptedCompletion() {
  return toolResult('update_goal', { proposal: { status: 'complete', accepted: true } });
}

function response(content: unknown[], stopReason = 'stop') {
  return { message: { role: 'assistant', content, stopReason } };
}

function policyInput(
  context: object,
  name: string,
  args: Record<string, unknown> = {},
  genuineUserQueryText = '',
  policyTurn = { sessionId: 'ses_1', turnId: 'turn_1' },
) {
  return {
    genuineUserQueryText,
    turn: policyTurn,
    toolContext: { toolCall: { id: 'call_1', name }, args, context } as never,
  };
}

describe('Goal final reply', () => {
  it('refuses subsequent tools and retries empty reply when completion arrives via mcp_invoke or PTC run_code', async () => {
    // 1) Non-PTC path: on-demand update_goal executed through mcp_invoke.
    const { finalReply: mcpFinalReply, call: mcpCall } = install();
    const empty = response([{ type: 'thinking', thinking: 'done' }]);
    await mcpCall(
      'after_tool_call',
      {
        toolCall: {
          name: 'mcp_invoke',
          arguments: {
            tool_name: 'update_goal',
            arguments: { mode: 'status', status: 'complete' },
          },
        },
        args: { tool_name: 'update_goal', arguments: { mode: 'status', status: 'complete' } },
        result: { details: { proposal: { status: 'complete', accepted: true } } },
        isError: false,
        context: run,
      },
      undefined,
      turn,
    );
    await expect(
      mcpFinalReply.toolPolicyGuard.beforeToolCall(
        policyInput(run, 'mcp_invoke', { tool_name: 'get_goal', arguments: {} }, '', turn),
      ),
    ).resolves.toEqual({
      block: true,
      reason: GOAL_COMPLETION_TOOL_REFUSAL,
    });
    expect(await mcpCall('after_llm_call', empty, turn)).toMatchObject({
      type: 'retry',
      prompt: GOAL_FINAL_REPLY_RETRY_PROMPT,
    });

    // 2) PTC path: child update_goal runs under a fresh childContext, then later child/outer calls use different context objects in the same Turn.
    const { finalReply: ptcFinalReply, call: ptcCall } = install();
    const ptcChildContext1 = { messages: [] };
    const ptcChildContext2 = { messages: [] };
    const ptcOuterContext = { messages: [] };
    await ptcCall(
      'after_tool_call',
      toolResult(
        'update_goal',
        { proposal: { status: 'complete', accepted: true } },
        false,
        ptcChildContext1,
      ),
      undefined,
      turn,
    );
    await expect(
      ptcFinalReply.toolPolicyGuard.beforeToolCall(
        policyInput(ptcChildContext2, 'write', {}, '', turn),
      ),
    ).resolves.toEqual({
      block: true,
      reason: GOAL_COMPLETION_TOOL_REFUSAL,
    });
    await expect(
      ptcFinalReply.toolPolicyGuard.beforeToolCall(
        policyInput(ptcOuterContext, 'run_code', {}, '', turn),
      ),
    ).resolves.toEqual({
      block: true,
      reason: GOAL_COMPLETION_TOOL_REFUSAL,
    });
    // A different Turn stays unaffected.
    await expect(
      ptcFinalReply.toolPolicyGuard.beforeToolCall(
        policyInput(ptcOuterContext, 'run_code', {}, '', { sessionId: 'sess_1', turnId: 'turn_2' }),
      ),
    ).resolves.toBeUndefined();

    // 3) PTC outer run_code result carrying hoisted proposal details also arms the gate.
    const { finalReply: outerFinalReply, call: outerCall } = install();
    await outerCall(
      'after_tool_call',
      toolResult(
        'run_code',
        {
          ptc: { child_calls: 1 },
          proposal: { status: 'complete', accepted: true },
        },
        false,
        ptcOuterContext,
      ),
      undefined,
      turn,
    );
    await expect(
      outerFinalReply.toolPolicyGuard.beforeToolCall(
        policyInput(ptcOuterContext, 'run_code', {}, '', turn),
      ),
    ).resolves.toEqual({
      block: true,
      reason: GOAL_COMPLETION_TOOL_REFUSAL,
    });
  });

  it('registers only result, response and Turn-end hooks on the extension', () => {
    const { handlers } = install();
    expect([...handlers.keys()].sort()).toEqual(['after_llm_call', 'after_tool_call', 'turn_end']);
  });

  it('refuses tools and retries one empty response only after this Turn accepted completion', async () => {
    const { finalReply, call } = install();
    const guard = finalReply.toolPolicyGuard;
    const empty = response([{ type: 'thinking', thinking: 'done' }]);

    // Before the proposal: tools run and empty responses are left alone.
    await expect(guard.beforeToolCall(policyInput(run, 'write'))).resolves.toBeUndefined();
    expect(await call('after_llm_call', empty, turn)).toEqual({ type: 'continue' });

    await call('after_tool_call', acceptedCompletion(), undefined, turn);

    await expect(guard.beforeToolCall(policyInput(run, 'write'))).resolves.toEqual({
      block: true,
      reason: GOAL_COMPLETION_TOOL_REFUSAL,
    });
    await expect(guard.beforeToolCall(policyInput(otherRun, 'write'))).resolves.toBeUndefined();
    expect(await call('after_llm_call', empty, turn)).toMatchObject({
      type: 'retry',
      prompt: GOAL_FINAL_REPLY_RETRY_PROMPT,
    });
    expect(await call('after_llm_call', empty, turn)).toEqual({ type: 'continue' });

    await call('turn_end', {}, turn);
    await expect(guard.beforeToolCall(policyInput(run, 'write'))).resolves.toBeUndefined();
  });

  it('lets a Turn whose Goal was deleted after its accepted proposal go on as an ordinary Turn', async () => {
    let worksForGoal = true;
    const { finalReply, call } = install({ worksForGoal: () => worksForGoal });
    await call('after_tool_call', acceptedCompletion(), undefined, turn);
    await expect(
      finalReply.toolPolicyGuard.beforeToolCall(policyInput(run, 'write')),
    ).resolves.toMatchObject({ block: true });

    worksForGoal = false;

    await expect(
      finalReply.toolPolicyGuard.beforeToolCall(policyInput(run, 'write')),
    ).resolves.toBeUndefined();
    expect(await call('after_llm_call', response([]), turn)).toEqual({ type: 'continue' });
  });

  it('ignores accepted blocks, rejected proposals and other tools', async () => {
    const { finalReply, call } = install();
    await call(
      'after_tool_call',
      toolResult('update_goal', { proposal: { status: 'blocked', accepted: true } }),
      undefined,
      turn,
    );
    await call(
      'after_tool_call',
      toolResult('update_goal', { error: 'objective changed' }, true),
      undefined,
      turn,
    );
    await call('after_tool_call', toolResult('bash', {}), undefined, turn);

    await expect(
      finalReply.toolPolicyGuard.beforeToolCall(policyInput(run, 'write')),
    ).resolves.toBeUndefined();
  });

  it('answers ahead of the budget policy, so every refused call asks for the final reply', async () => {
    // Same order as the production turn-system composition: Goal final reply
    // first, then the existing policies, including the budget-mode guard that
    // refuses budget updates on autonomous Turns for a different reason.
    const { finalReply, call } = install();
    const chain = combineLocalTurnToolPolicyGuards(
      finalReply.toolPolicyGuard,
      createGoalBudgetToolPolicyGuard({ worksForGoal: () => false }),
    );
    const budgetUpdate = { mode: 'token_budget', token_budget: 1_000 };

    await expect(
      chain.beforeToolCall(policyInput(run, 'update_goal', budgetUpdate)),
    ).resolves.toMatchObject({
      block: true,
      reason: expect.stringContaining('explicit user request'),
    });

    await call('after_tool_call', acceptedCompletion(), undefined, turn);

    for (const [name, args] of [
      ['update_goal', budgetUpdate],
      ['update_goal', { mode: 'status', status: 'complete' }],
      ['update_goal', { mode: 'status', status: 'blocked' }],
      ['bash', { command: 'touch after.txt' }],
    ] as const) {
      await expect(chain.beforeToolCall(policyInput(run, name, args))).resolves.toEqual({
        block: true,
        reason: GOAL_COMPLETION_TOOL_REFUSAL,
      });
    }
  });
});

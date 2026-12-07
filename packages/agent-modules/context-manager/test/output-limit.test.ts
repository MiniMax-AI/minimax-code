import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

import { decideOutputLimitRecovery, OUTPUT_LIMIT_COMPACTED_PROMPT } from '../src/index.js';

type Block =
  | { type: 'thinking'; thinking: string }
  | { type: 'text'; text: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };

const thinking: Block = { type: 'thinking', thinking: 'long reasoning…' };
const toolCall: Block = { type: 'toolCall', id: 'call-1', name: 'write', arguments: { path: 'a' } };
const text = (value: string): Block => ({ type: 'text', text: value });

function response(stopReason: string, content: Block[]): AssistantMessage {
  return { role: 'assistant', content, stopReason, timestamp: 0 } as unknown as AssistantMessage;
}

function expectSystemReminder(prompt: string): void {
  expect(prompt.startsWith('<system-reminder>\n')).toBe(true);
  expect(prompt.endsWith('\n</system-reminder>')).toBe(true);
}

describe('decideOutputLimitRecovery', () => {
  it('keeps reasoning cut off by the output limit and asks the model to continue from it', () => {
    const decision = decideOutputLimitRecovery(response('length', [thinking]), 0);

    expect(decision).toMatchObject({ kind: 'continue', attempts: 1 });
    const prompt = (decision as { prompt: string }).prompt;
    expectSystemReminder(prompt);
    expect(prompt).toContain('while you were still reasoning');
    expect(prompt).toContain('kept above');
    expect(prompt).not.toContain('discarded');
  });

  it('drops a response cut off inside a tool call, whose arguments are incomplete', () => {
    const decision = decideOutputLimitRecovery(response('length', [thinking, toolCall]), 0);

    expect(decision).toMatchObject({ kind: 'retry', attempts: 1, truncatedToolCall: true });
    const prompt = (decision as { prompt: string }).prompt;
    expectSystemReminder(prompt);
    expect(prompt).toContain('that tool call was not run');
  });

  it('drops a cut-off response that has no reasoning to keep', () => {
    expect(
      decideOutputLimitRecovery(response('length', [{ type: 'thinking', thinking: '  ' }]), 0),
    ).toMatchObject({ kind: 'retry', truncatedToolCall: false });
    expect(decideOutputLimitRecovery(response('length', []), 0)).toMatchObject({
      kind: 'retry',
    });
  });

  it('treats whitespace-only text as no visible reply', () => {
    expect(
      decideOutputLimitRecovery(response('length', [thinking, text('  \n')]), 0),
    ).toMatchObject({ kind: 'continue' });
  });

  it.each([
    ['text only', [thinking, text('partial answer')]],
    ['text and a tool call', [thinking, text('let me write'), toolCall]],
  ])('leaves a cut-off response with visible text alone (%s)', (_label, content) => {
    expect(decideOutputLimitRecovery(response('length', content), 0)).toEqual({ kind: 'none' });
  });

  it.each(['stop', 'toolUse', 'error', 'aborted'])('ignores responses that ended with %s', (reason) => {
    expect(decideOutputLimitRecovery(response(reason, [thinking]), 0)).toEqual({ kind: 'none' });
  });

  it('counts from the recovery requests already made for this step', () => {
    expect(decideOutputLimitRecovery(response('length', [thinking]), 2)).toMatchObject({
      kind: 'continue',
      attempts: 3,
    });
    expect(decideOutputLimitRecovery(response('length', [thinking, toolCall]), 3)).toEqual({
      kind: 'exhausted',
      attempts: 3,
      truncatedToolCall: true,
    });
  });

  it('honors a configured limit', () => {
    expect(decideOutputLimitRecovery(response('length', [thinking]), 1, 1)).toMatchObject({
      kind: 'exhausted',
      attempts: 1,
    });
  });

  it('reports recovery for a normal response that follows recovery requests', () => {
    expect(decideOutputLimitRecovery(response('stop', [thinking, text('done')]), 2)).toEqual({
      kind: 'recovered',
      attempts: 2,
    });
    expect(decideOutputLimitRecovery(response('length', [text('partial')]), 1)).toEqual({
      kind: 'recovered',
      attempts: 1,
    });
  });

  it('does not report recovery for a provider error or abort', () => {
    expect(decideOutputLimitRecovery(response('error', []), 1)).toEqual({ kind: 'none' });
    expect(decideOutputLimitRecovery(response('aborted', []), 1)).toEqual({ kind: 'none' });
  });
});

describe('OUTPUT_LIMIT_COMPACTED_PROMPT', () => {
  it('asks to continue from the summary and produce the next tool call', () => {
    expectSystemReminder(OUTPUT_LIMIT_COMPACTED_PROMPT);
    expect(OUTPUT_LIMIT_COMPACTED_PROMPT).toContain('summary');
    expect(OUTPUT_LIMIT_COMPACTED_PROMPT).toContain('next tool call');
  });
});

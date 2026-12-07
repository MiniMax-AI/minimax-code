import { describe, expect, it } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { buildRecentConversationPrompt, latestUserText } from './recent-context.js';

const reply = (
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage => ({
  role: 'assistant',
  content,
  api: 'anthropic-messages',
  provider: 'test',
  model: 'test',
  usage: {
    input: 20,
    output: 60,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 80,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason,
  timestamp: 1,
});

describe('recent conversation rendering', () => {
  const user = (content: string) => ({ role: 'user' as const, content, timestamp: 0 });
  const answered = (text: string) => reply([{ type: 'text', text }]);
  const instruction = 'INSTRUCTION';

  it("never transcribes Bunny's hidden delta blocks, wake lines or recall pointers as user words", () => {
    // In the model-bound request these host messages are plain user-role text.
    const messages = [
      user(
        '<wake reasons="task_report" />\n<mcode-state mode="delta">\n任务：\n- [刚结束] d1\n</mcode-state>',
      ),
      user('先看看 D2'),
      answered('D2 还在跑'),
      user('<wake reasons="user" />'),
      user(
        '可能相关的早前对话（核对片段后再用；要原文用 conversation_read）：\n- [m1] 10:00 D2 先别发',
      ),
      user('那就等它跑完'),
      user('<wake reasons="user" />'),
      user('<bunny-recall>\n可能相关的早前对话：\n- [m2] 10:05 D3 也等等\n</bunny-recall>'),
      user('D3 呢'),
    ];
    const prompt = buildRecentConversationPrompt(messages, answered('好的'), instruction);
    expect(prompt).not.toContain('mcode-state');
    expect(prompt).not.toContain('<wake');
    expect(prompt).not.toContain('早前对话');
    expect(prompt).not.toContain('bunny-recall');
    expect(prompt).toContain('<user>先看看 D2</user>');
    expect(prompt).toContain('<user>那就等它跑完</user>');
    expect(prompt).toContain('<user>D3 呢</user>');
    expect(latestUserText([...messages, user('<wake reasons="cron" />')])).toBe('D3 呢');
  });

  it('never takes an advisor review for the user, and keeps the work it continues in its turn', () => {
    // Projected for the model, a mid-work review and the follow-up of a review before delivery
    // are plain user-role text that opens with the review tag.
    const messages = [
      user('修复登录表单'),
      reply([{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }], 'toolUse'),
      user(
        '<advisor-review>\nA stronger reviewer model looked at your work so far and has no concerns. Continue.\n</advisor-review>',
      ),
      answered('已修复。'),
      user(
        '<advisor-review>\nBefore you finished this turn… <advice>\n补跑测试\n</advice>\n</advisor-review>',
      ),
    ];
    const prompt = buildRecentConversationPrompt(
      messages,
      answered('已修复，测试已通过。'),
      instruction,
    );
    expect(prompt).not.toContain('advisor-review');
    expect(prompt).not.toContain('reviewer');
    expect(prompt.match(/<turn>/g)).toHaveLength(1);
    expect(prompt).toContain(
      '<user>修复登录表单</user>\n<assistant>已修复，测试已通过。</assistant>',
    );
    expect(latestUserText(messages)).toBe('修复登录表单');
  });

  it("skips a follow-up that carries a review after another hook's prompt", () => {
    // Two after-LLM hooks asked on the same reply: one user message, one text block each.
    const messages = [
      user('修复登录表单'),
      reply([{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }], 'toolUse'),
      answered('已修复。'),
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: 'Deliver it with send_to_user.' },
          {
            type: 'text' as const,
            text: '<advisor-review>\n<advice>\n补跑测试\n</advice>\n</advisor-review>',
          },
        ],
        timestamp: 0,
      },
    ];
    const prompt = buildRecentConversationPrompt(messages, answered('测试已通过。'), instruction);
    expect(prompt).not.toContain('advisor-review');
    expect(prompt.match(/<turn>/g)).toHaveLength(1);
    expect(latestUserText(messages)).toBe('修复登录表单');
  });

  it('keeps only the last three turns and groups steering messages into their turn', () => {
    const messages = [
      user('第一轮'),
      answered('回复一'),
      user('第二轮'),
      answered('回复二'),
      user('第三轮'),
      reply([{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }], 'toolUse'),
      user('插话：顺便看下日志'),
      answered('回复三'),
      user('第四轮'),
    ];
    const prompt = buildRecentConversationPrompt(
      messages,
      answered('回复四\n\n<genui-miniapp-suggestion title="工单" />'),
      instruction,
    );
    expect(prompt).not.toContain('第一轮');
    expect(prompt).not.toContain('genui-miniapp-suggestion');
    expect(prompt).toContain(
      '<turn>\n<user>第三轮</user>\n<user>插话：顺便看下日志</user>\n<assistant>回复三</assistant>\n</turn>',
    );
    expect(prompt).toContain('<user>第四轮</user>\n<assistant>回复四</assistant>');
    expect(prompt.match(/<turn>/g)).toHaveLength(3);
  });

  it('keeps the head of long user text and the tail of long replies', () => {
    const prompt = buildRecentConversationPrompt(
      [user(`需求开头${'甲'.repeat(5000)}需求结尾`)],
      answered(`回复开头${'乙'.repeat(5000)}下一步：跑测试`),
      instruction,
    );
    expect(prompt).toContain('需求开头');
    expect(prompt).toContain('下一步：跑测试');
    expect(prompt).toContain('…[省略');
    expect(prompt.length).toBeLessThan(5_000);
  });

  it('reduces a selection-context block to the user comments', () => {
    const text = `<user-provided-context>\n# Added chat context\n${'boilerplate '.repeat(400)}\nUser comment (requested change):\n这里改成同步调用\n\nQuoted excerpt: "..."\n</user-provided-context>\n\n帮我看看`;
    const prompt = buildRecentConversationPrompt([user(text)], answered('好的'), instruction);
    expect(prompt).toContain('[对引用内容的批注] (1) 这里改成同步调用');
    expect(prompt).not.toContain('boilerplate');
    expect(latestUserText([user(text)])).toContain('帮我看看');
  });

  it('keeps only the readable Q/A of a questionnaire answer', () => {
    const answer = `<questionnaire-response>\n  <requestId>ask_1</requestId>\n  <answers><answer><stepId>list_target</stepId></answer></answers>\n</questionnaire-response>\n\nQ: 你想执行哪一种 list？\nA: 列出当前工作区里的仓库/文件夹`;
    const prompt = buildRecentConversationPrompt(
      [
        user('执行一下 list'),
        reply([{ type: 'toolCall', id: 'q', name: 'ask_user', arguments: {} }], 'toolUse'),
        user(answer),
      ],
      answered('当前工作区有 13 个文件夹'),
      instruction,
    );
    expect(prompt).toContain(
      '<user>Q: 你想执行哪一种 list？\nA: 列出当前工作区里的仓库/文件夹</user>',
    );
    expect(prompt).not.toContain('requestId');
    expect(prompt).not.toContain('questionnaire-response');
  });

  it('never throws on unexpected message shapes', () => {
    const messages = [
      null,
      42,
      { role: 'system', content: 'x' },
      { role: 'user', content: [{ type: 'image' }] },
      user('真正的问题'),
    ];
    expect(() =>
      buildRecentConversationPrompt(messages, answered('回复'), instruction),
    ).not.toThrow();
    expect(buildRecentConversationPrompt(messages, answered('回复'), instruction)).toContain(
      '<user>真正的问题</user>',
    );
  });
});

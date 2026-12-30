import { describe, expect, it } from 'vitest';
import { parseBunnyItemBrief } from '../../src/bunny-item-brief.js';

describe('parseBunnyItemBrief', () => {
  it('extracts the first non-empty progress line and up to two list suggestions', () => {
    const summary = [
      '## 最新进展',
      '',
      '- 已完成接口联调',
      '- 第二行进展不在面板简报展示',
      '',
      '## 推进建议',
      '非列表说明行会被跳过',
      '1. 跑一遍回归测试',
      '* 准备灰度发布',
      '+ 第三条建议超出展示上限',
      '',
      '## 进展',
      '内部工作记录',
    ].join('\n');

    expect(parseBunnyItemBrief(summary)).toEqual({
      progress: '已完成接口联调',
      suggestions: ['跑一遍回归测试', '准备灰度发布'],
    });
  });

  it('merges repeated headings and normalizes trailing # markers and CRLF', () => {
    const summary = '## 最新进展 ##\r\n\r\n## 推进建议\r\n- 第一条\r\n## 最新进展\r\n补齐进展\r\n## 推进建议 #\r\n2) 第二条';
    expect(parseBunnyItemBrief(summary)).toEqual({
      progress: '补齐进展',
      suggestions: ['第一条', '第二条'],
    });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TASK_REPORT_CLOSE,
  TASK_REPORT_FIELDS,
  TASK_REPORT_FIELDS_EN,
  TASK_REPORT_OPEN,
  displayTaskReportBodies,
  getTaskReportFields,
  isBunnyEnglishLocale,
  readTaskReportHeader,
  taskReportHeader,
  taskReportSessionId,
} from '../../src/bunny-task-report.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('bunny-task-report bilingual support', () => {
  it('resolves isBunnyEnglishLocale from explicit locale or MAVIS_ELECTRON_LOCALE', () => {
    vi.stubEnv('MAVIS_ELECTRON_LOCALE', '');
    expect(isBunnyEnglishLocale()).toBe(false);
    expect(isBunnyEnglishLocale('zh-CN')).toBe(false);
    expect(isBunnyEnglishLocale('en')).toBe(true);
    expect(isBunnyEnglishLocale('en-US')).toBe(true);

    vi.stubEnv('MAVIS_ELECTRON_LOCALE', 'en');
    expect(isBunnyEnglishLocale()).toBe(true);
    expect(isBunnyEnglishLocale('zh')).toBe(false);
    expect(getTaskReportFields()).toBe(TASK_REPORT_FIELDS_EN);
    expect(getTaskReportFields('zh')).toBe(TASK_REPORT_FIELDS);
  });

  it('formats and parses both Chinese and English task report headers', () => {
    const zhHeader = taskReportHeader('竞品调研（阶段一）', '市场分析 · repo', 'tsk_zh_1', 'zh');
    const enHeader = taskReportHeader('Competitor audit (Phase 1)', 'Market · repo', 'tsk_en_1', 'en');

    expect(zhHeader).toBe('任务：竞品调研（阶段一）（市场分析 · repo，会话 ID：tsk_zh_1）');
    expect(enHeader).toBe('Task: Competitor audit (Phase 1) (Market · repo, Session ID: tsk_en_1)');

    expect(readTaskReportHeader(zhHeader)).toMatchObject({
      title: '竞品调研（阶段一）',
      location: '市场分析 · repo',
      sessionId: 'tsk_zh_1',
    });
    expect(readTaskReportHeader(enHeader)).toMatchObject({
      title: 'Competitor audit (Phase 1)',
      location: 'Market · repo',
      sessionId: 'tsk_en_1',
    });
    expect(taskReportSessionId(zhHeader)).toBe('tsk_zh_1');
    expect(taskReportSessionId(enHeader)).toBe('tsk_en_1');
  });

  it('validates displayTaskReportBodies across English and Chinese envelopes', () => {
    const enBody = [
      taskReportHeader('Audit UI', 'Phase 4 · agent-archon', 'tsk_en_2', 'en'),
      'Status: Completed',
      'Final reply:',
      'All checks passed.',
    ].join('\n');
    const envelope = `${TASK_REPORT_OPEN}\n${enBody}\n${TASK_REPORT_CLOSE}\n<system-reminder>internal</system-reminder>`;
    expect(
      displayTaskReportBodies(envelope, [
        { title: 'Audit UI', sessionId: 'tsk_en_2', projectName: 'agent-archon' },
      ]),
    ).toEqual([enBody]);
  });
});

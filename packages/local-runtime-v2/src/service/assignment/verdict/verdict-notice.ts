import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { escapeAssignmentData } from '../../coordinator-text/index.js';
import { goalStatusOf, type AssignmentVerdict } from '../../session-system/index.js';
import { VERDICT_CLAIM_TOOL } from './verdict-gate.js';

/**
 * One stored verdict as the assigner's wake Turn reads it: what the review concluded,
 * what it cited, and that concluding the task still takes an explicit conclusion.
 */
function formatVerdictEvidenceLines(verdict: AssignmentVerdict, heading: string): string[] {
  if (!verdict.evidence.length) return [];
  const safe = escapeAssignmentData;
  return [
    heading,
    ...verdict.evidence.map(
      (item) =>
        `- [${safe(item.kind)}] ${safe(item.ref)}${item.detail ? ` — ${safe(item.detail)}` : ''}`,
    ),
  ];
}

export function renderVerdictNotice(input: {
  readonly sessionId: string;
  readonly verdict: AssignmentVerdict;
}): string {
  const { sessionId, verdict } = input;
  const safe = escapeAssignmentData;
  const head = `<verdict-notice task="${safe(sessionId)}" revision="${String(verdict.revision)}" source="${safe(verdict.source)}">`;
  if (isBunnyEnglishLocale()) {
    return [
      head,
      `Verification verdict: ${safe(verdict.outcome)} (goal status: ${safe(goalStatusOf(verdict))})`,
      ...(verdict.parseFailed
        ? [
            'This verification output was not a structured verdict and was recorded as partial; read the task result yourself before judging.',
          ]
        : []),
      ...(verdict.summary ? [`Verification summary: ${safe(verdict.summary)}`] : []),
      ...formatVerdictEvidenceLines(verdict, 'Evidence cited by verification:'),
      `Receiving this notice does not count as claiming it: call ${VERDICT_CLAIM_TOOL} (session_id=${safe(sessionId)}) first to claim this verdict in the current round.`,
      'Decide after reading: if you agree, close the task with assignment_summary; if you disagree, send it back for rework with assignment_send.',
      'Closing still requires your own conclusion — this verdict alone does not close the task, and assignment_summary will reject your call until you claim it.',
      '</verdict-notice>',
    ].join('\n');
  }
  return [
    head,
    `核对结论：${safe(verdict.outcome)}（目标状态：${safe(goalStatusOf(verdict))}）`,
    ...(verdict.parseFailed
      ? ['这份核对输出不是结构化结论，已按 partial 记录；请自己读任务结果再判断。']
      : []),
    ...(verdict.summary ? [`核对摘要：${safe(verdict.summary)}`] : []),
    ...formatVerdictEvidenceLines(verdict, '核对引用的证据：'),
    `这条通知不代表你读过：先用 ${VERDICT_CLAIM_TOOL}（session_id=${safe(sessionId)}）把这份结论读进这一轮。`,
    '读完再决定：认同就用 assignment_summary 结案；不认同就 assignment_send 返工。',
    '结案仍然只认你的结论，这份 verdict 本身不会结案；没领过它，assignment_summary 会拒绝你。',
    '</verdict-notice>',
  ].join('\n');
}

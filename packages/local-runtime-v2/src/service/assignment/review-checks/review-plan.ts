/**
 * One report's review plan: its tier (S2), the runtime's own checks (S3) and what is left for
 * judgement. It only informs Bunny's review: nothing here refuses or holds a conclusion.
 */
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { escapeAssignmentData as safe } from '../../coordinator-text/index.js';
import {
  failedCheck,
  parseCriterion,
  runDoneChecks,
  type DoneCheckResult,
  type ReadDeliverable,
  type SizeDeliverable,
} from './done-checks.js';
import { HEAVY_TIER_BYTES, reviewTier, type ReviewTier } from './review-tier.js';

export interface ReviewPlan {
  readonly tier: ReviewTier;
  /** This round's deliveries. */
  readonly files: readonly string[];
  readonly totalBytes: number;
  readonly checks: readonly DoneCheckResult[];
  /** Criteria left for judgement: those without a machine check, and those whose check could not run. */
  readonly judgment: readonly string[];
}

/**
 * `files` are this round's deliveries: they set the tier. Checks look for their file among
 * `delivered`, every round's deliveries, since a criterion may name a file an earlier round
 * delivered and this one left alone.
 */
export async function buildReviewPlan(input: {
  readonly criteria: readonly string[];
  readonly files: readonly string[];
  readonly delivered?: readonly string[];
  readonly read: ReadDeliverable;
  /** File sizes without reading them; without it a file's size is the length of its text. */
  readonly size?: SizeDeliverable;
}): Promise<ReviewPlan> {
  const files = [...new Set(input.files)];
  const delivered = [...new Set([...files, ...(input.delivered ?? [])])];
  const read = input.read;
  const size: SizeDeliverable =
    input.size ??
    (async (path) => {
      const content = await read(path);
      return typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content?.bytes;
    });
  let totalBytes = 0;
  for (const path of files) totalBytes += (await size(path)) ?? 0;
  const checks = await runDoneChecks(input.criteria, delivered, read);
  const judgment = [
    ...input.criteria
      .map(parseCriterion)
      .filter((item) => !item.check)
      .map((item) => item.text),
    // A check that could not run leaves its criterion to be judged by reading.
    ...checks.filter((check) => check.unchecked).map((check) => check.criterion),
  ];
  return {
    tier: reviewTier({ fileCount: files.length, totalBytes, judgmentCriteria: judgment.length }),
    files,
    totalBytes,
    checks,
    judgment,
  };
}

const TIER_LABEL: Record<ReviewTier, string> = { light: '轻', standard: '标准', heavy: '重' };
const TIER_LABEL_EN: Record<ReviewTier, string> = {
  light: 'light',
  standard: 'standard',
  heavy: 'heavy',
};

/** How a rework is sent, stated as a fact: Bunny's assignment tools may only exist inside run_code. */
const REWORK_CALL =
  '返工的调用方式：assignment_send，reason 填 rework（assignment 工具只能在 run_code 里调用时，在 run_code 里调用）。';
const REWORK_CALL_EN =
  'How to send back for rework: call assignment_send with reason set to rework (inside run_code when assignment tools are only callable inside run_code).';

/**
 * The machine results, stated as facts: passed criteria on one line, marked as already checked so
 * they are not judged again; each check that could not run, with why; each failed criterion with
 * its detail, then how a rework is called.
 */
function checkLines(checks: readonly DoneCheckResult[], en: boolean): string[] {
  const lines: string[] = [];
  const passed = checks.filter((check) => check.passed).map((check) => safe(check.criterion));
  if (passed.length) {
    lines.push(
      en
        ? `- [Machine check passed — already verified by runtime, no need to re-judge] ${passed.join('; ')}`
        : `- [机器检查通过，运行时已核对，不必再判断] ${passed.join('；')}`,
    );
  }
  for (const check of checks.filter((item) => item.unchecked)) {
    lines.push(
      en
        ? `- [Machine check not run — requires your judgment] ${safe(check.criterion)}: ${safe(check.detail)}`
        : `- [未做机器检查，需要你判断] ${safe(check.criterion)}：${safe(check.detail)}`,
    );
  }
  const failed = checks.filter(failedCheck);
  for (const check of failed) {
    lines.push(
      en
        ? `- [Machine check failed] ${safe(check.criterion)}: ${safe(check.detail)}`
        : `- [机器检查未通过] ${safe(check.criterion)}：${safe(check.detail)}`,
    );
  }
  if (failed.length) lines.push(en ? REWORK_CALL_EN : REWORK_CALL);
  return lines;
}

/** What a review of this tier reads, stated as a fact about the delivery's size. */
function scopeLine(plan: ReviewPlan, en: boolean): string {
  if (en) {
    return plan.tier === 'heavy'
      ? `Verification scope: total delivery size reached ${HEAVY_TIER_BYTES / 1000} KB; read files covered by machine checks first and sample the remaining files against the criteria.`
      : 'Verification scope: total delivery size is modest; all delivered files are in verification scope.';
  }
  return plan.tier === 'heavy'
    ? `核对范围：交付总量达到 ${HEAVY_TIER_BYTES / 1000} KB，可以先读机器检查涉及的文件，其余文件按标准抽读。`
    : '核对范围：交付总量不大，全部交付文件都在核对范围内。';
}

/**
 * The `<review-checks>` block appended to a report. A light review gets the scope and the machine
 * results only; a standard or heavy one also lists each criterion left for judgement, to be
 * compared against the files one by one. A criterion a machine check passed is never listed for
 * judgement.
 */
export function renderReviewChecks(plan: ReviewPlan): string {
  const en = isBunnyEnglishLocale();
  const lines = [
    `<review-checks tier="${plan.tier}">`,
    en
      ? `Verification tier: ${TIER_LABEL_EN[plan.tier]} (${plan.files.length} delivered file(s), ${plan.totalBytes} bytes, determined by runtime)`
      : `核对档位：${TIER_LABEL[plan.tier]}（${plan.files.length} 个交付文件，${plan.totalBytes} 字节，由运行时判定）`,
  ];
  if (plan.files.length) lines.push(scopeLine(plan, en));
  lines.push(...checkLines(plan.checks, en));
  if (plan.tier !== 'light' && plan.judgment.length) {
    lines.push(
      en
        ? 'Criteria requiring your judgment (compare against file contents one by one and state your basis):'
        : '需要你判断的标准（逐条对照文件内容，写明依据）：',
    );
    for (const text of plan.judgment) lines.push(`- ${safe(text)}`);
  }
  lines.push('</review-checks>');
  return lines.join('\n');
}

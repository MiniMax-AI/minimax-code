import { basename } from 'node:path';
import { isExecutionRecord, isHttpUrl, workspaceAssetPathKey } from '@mavis/shared/asset-markup';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { escapeAssignmentData as safe } from '../../coordinator-text/index.js';
import type { AssignmentAsset, AssignmentOptions, ExternalFileChanges } from '../contracts.js';
import {
  externalFileName,
  externalWorkspaceRoot,
  MAX_OBSERVED_FILES,
} from '../remote/task-files.js';
import { MAX_CHECK_BYTES, parseCriterion, runDoneChecks } from './done-checks.js';
import { expectedFiles, verifyExternalFile } from './external-files.js';
import { externalStructure } from './external-structure.js';

interface ExternalReport {
  task: { sessionId: string; workspaceDir: string };
  round: { turnId: string; state: string; reply?: string; withheld?: true };
  criteria: readonly string[];
  assets: readonly AssignmentAsset[];
  phase?: string;
}

interface Finding {
  text: string;
  gap?: boolean;
}

function local(zh: string, en: string) {
  return isBunnyEnglishLocale() ? en : zh;
}

function label(text: string) {
  return safe(text.replace(/[\r\n]/gu, ' ').slice(0, 240));
}

export function unverifiedDeliveryReason() {
  return local(
    '外部助手的回复或文件未通过核验，等待你决定是否结案。',
    'The external reply or files could not be verified. You decide whether to close this task.',
  );
}

const BARE_FAILURE_WORD = /^(?:失败|错误|未登录|error|failed)[.。!！\s]*$/iu;
const PREFIXED_FAILURE_HEADER = /^(?:失败|错误|error|failed)\s*[:：]\s*([^\r\n]+)$/iu;
const SYSTEM_FAILURE_DETAIL =
  /(?:no credits?|insufficient[_ -](?:credits?|quota)|quota|rate limit|unauthorized|forbidden|not logged in|auth(?:entication)?|login required|timed?\s*out|timeout|connection refused|network error|service unavailable|internal server error|额度不足|余额不足|未登录|请先登录|认证失败|登录失败|请求超时|连接超时|无权限|限流)/iu;
const EXPLANATORY_REPLY =
  /(?:这里是指|是指|建议|排查|修复|原因如下|如何解决|none found|everything looks good|how to fix|recommend)/iu;

function reportsFailure(reply: string) {
  const start = reply
    .replace(/^(?:[❌\s*#]|⚠️?)+/u, '')
    .replace(/^(?:抱歉[，,。！\s]*|sorry[,!\s]+)/iu, '')
    .trim();
  if (!start) return false;
  if (
    /^(?:(?:请求|任务|执行|生成|调用|操作|处理|认证|登录)失败|额度不足|余额不足|请先登录|未登录[，,。！!\s]+请先登录)(?:[\s:：,，.。!！]|$)/u.test(
      start,
    ) ||
    /^(?:我|当前|暂时)?无法(?:完成|执行|处理|生成|访问|回答)/u.test(start) ||
    /^(?:(?:request|task|execution|auth(?:entication)?|login)\s+failed|failed\s+to\b|insufficient[_ -](?:credits?|quota)|(?:rate limit|quota) exceeded|(?:login|authentication) required|(?:i (?:can(?:not|'t)|could not)|unable to) (?:complete|perform|process|execute|access|answer))\b/iu.test(
      start,
    ) ||
    BARE_FAILURE_WORD.test(start)
  )
    return true;
  // 仅当整条答复是简短的单行系统报错时才拦住，避免误杀以「失败：/Error:」开头的排错分析回复。
  if (start.length <= 120) {
    const detail = PREFIXED_FAILURE_HEADER.exec(start)?.[1];
    if (detail && SYSTEM_FAILURE_DETAIL.test(detail) && !EXPLANATORY_REPLY.test(detail))
      return true;
  }
  return false;
}

function replyFinding({ round, phase }: ExternalReport): Finding {
  const reply = round.reply?.trim();
  if (round.state !== 'completed' || (phase && phase !== 'completed'))
    return {
      gap: true,
      text: local('外部任务未确认完成。', 'Execution was not confirmed complete.'),
    };
  if (!reply) return { gap: true, text: local('回复为空。', 'Empty reply.') };
  if (round.withheld)
    return { gap: true, text: local('回复未转交，无法核验。', 'Reply withheld from review.') };
  if (reportsFailure(reply))
    return { gap: true, text: local('回复明确报错。', 'Reply reports failure.') };
  return { text: local('回复非空。', 'Non-empty reply.') };
}

async function inspectFile(
  changes: ExternalFileChanges,
  name: string,
  budget: { remaining: number },
) {
  let data;
  try {
    data = await verifyExternalFile(changes, name, budget);
  } catch {
    return local('无法读取或超出上限', 'unreadable or over limit');
  }
  if (data === 'missing') return local('未落盘或已删除', 'not on disk');
  if (data === 'unchanged') return local('未核实到本轮变更', 'no change verified this round');
  if (data === 'replaced') return local('执行结束后又被改写', 'changed after execution');
  const shape = await externalStructure(name, data);
  if (shape === 'empty') return local('空文件', 'empty');
  if (shape === 'invalid') return local('基础结构异常', 'invalid structure');
  return { size: data.length, shape };
}

async function declaredFindings(
  name: string,
  result: Awaited<ReturnType<typeof inspectFile>>,
  criteria: readonly string[],
): Promise<Finding[]> {
  if (typeof result === 'string') return [{ gap: true, text: `${label(name)} · ${result}` }];
  const { size, shape } = result;
  const summary = local('本轮有变更且已落盘', 'changed and on disk');
  const structure = shape.checked ? local(' · 基础结构通过', ' · basic structure verified') : '';
  // 只传入解析到当前文件的条件和路径，避免同名文件替缺失目标通过检查。
  const checks = await runDoneChecks(
    criteria,
    expectedFiles(criteria),
    async () => shape.text ?? { unreadable: 'failed' as const },
  );
  return [
    { text: `${label(name)} · ${summary} · ${size} B${structure}` },
    ...checks.map((check) => ({
      gap: !check.passed,
      text: `${label(check.criterion)} · ${check.passed ? local('机检通过', 'passed') : label(check.detail)}`,
    })),
  ];
}

function targetResolver(directory: string, changes: ExternalFileChanges) {
  const key = (name: string) => workspaceAssetPathKey(name, directory);
  const observed = new Map([...changes.changed.keys()].map((name) => [key(name), name]));
  return (path: string) => {
    const name = externalFileName(directory, path);
    if (!name || changes.changed.has(name)) return name;
    const alias = observed.get(key(name));
    // 共享键也会移除行号等展示信息。只有大小写等价的同路径能替代实际读取路径。
    return alias && alias.toLowerCase() === name.toLowerCase() ? alias : name;
  };
}

function fileTargets(
  report: ExternalReport,
  changes: ExternalFileChanges,
  targets: string[],
  resolve: ReturnType<typeof targetResolver>,
) {
  if (targets.length) return [...new Set(targets.map(resolve))];
  const evidence = new Set(
    report.assets.filter((a) => a.role === 'evidence').map((a) => resolve(a.path)),
  );
  return [...changes.changed].flatMap(([name, digest]) =>
    digest && !evidence.has(name) && !isExecutionRecord(basename(name)) ? [name] : [],
  );
}

function candidateSummary(inspected: number, problems: string[]): Finding[] {
  if (!inspected) return [];
  const text = local(
    `本机核验 ${inspected} 个候选文件，${problems.length} 个未通过。请结合回复核对是否满足诉求。`,
    `Checked ${inspected} candidate files locally, ${problems.length} failed. Check the reply against the request.`,
  );
  return [
    { text, gap: problems.length > 0 },
    ...[...new Set(problems)].map((reason) => ({ gap: true, text: reason })),
  ];
}

async function checkFiles(report: ExternalReport, changes: ExternalFileChanges, targets: string[]) {
  const resolve = targetResolver(report.task.workspaceDir, changes);
  const files = fileTargets(report, changes, targets, resolve);
  if (!files.length) {
    // fileTargets 在存在声明目标时至少返回一个元素；进入此处即无结构化交付义务，零变动不标缺口。
    return [
      {
        text: local(
          '本轮未观察到新增或修改的交付文件。若为问答，请按回复核对。',
          'No new or modified delivery observed. For a question, assess the reply itself.',
        ),
      },
    ];
  }
  const findings: Finding[] = [];
  const missingDeclared =
    targets.length > 0 && files.some((file) => !file || !changes.changed.has(file));
  if ((changes.partial && missingDeclared) || files.length > MAX_OBSERVED_FILES)
    findings.push({
      gap: true,
      text: local('文件核验范围不完整。', 'File inspection was incomplete.'),
    });
  const budget = { remaining: MAX_CHECK_BYTES };
  const problems: string[] = [];
  let inspected = 0;
  for (const name of files.slice(0, MAX_OBSERVED_FILES)) {
    if (!name) {
      findings.push({
        gap: true,
        text: local('文件不在允许核验的范围内。', 'File outside the review scope.'),
      });
      continue;
    }
    const result = await inspectFile(changes, name, budget);
    // 执行期间其他程序也能改工作区。未声明的候选只向主会话提供汇总。
    if (!targets.length) {
      inspected++;
      if (typeof result === 'string') problems.push(result);
      continue;
    }
    const criteria = report.criteria.filter((raw) => {
      const file = parseCriterion(raw).check?.file.trim();
      return file && resolve(file) === name;
    });
    findings.push(...(await declaredFindings(name, result, criteria)));
  }
  return findings.concat(candidateSummary(inspected, problems));
}

async function fileFindings(
  options: Pick<AssignmentOptions, 'externalHarness' | 'externalChanges'>,
  report: ExternalReport,
): Promise<Finding[]> {
  const { task, round, criteria, assets } = report;
  const binding = options.externalHarness?.ledger.binding(task.sessionId);
  if (!binding)
    return [{ gap: true, text: local('助手执行能力未核实。', 'Assistant capabilities unknown.') }];
  const targets = [
    ...expectedFiles(criteria),
    ...assets.filter((a) => a.role !== 'evidence' && !isHttpUrl(a.path)).map((a) => a.path),
  ];
  if (!binding.capabilities.includes('workdir')) {
    if (!targets.length) return [];
    return [
      {
        gap: true,
        text: local(
          '纯文本回复无法核实声明的文件。',
          'Text reply cannot verify the declared files.',
        ),
      },
    ];
  }
  const changes = options.externalChanges?.(task.sessionId, round.turnId);
  if (!changes || changes.root !== (await externalWorkspaceRoot(task.workspaceDir)))
    return [
      {
        gap: true,
        text: local('缺少本轮工作区快照，无法核实变更。', 'No matching workspace snapshot.'),
      },
    ];
  return checkFiles(report, changes, targets);
}

/** PA 的检查结果只能供 Bunny 汇报，不能沿用普通任务的返工指令。 */
export async function externalReview(
  options: Pick<AssignmentOptions, 'externalHarness' | 'externalChanges'>,
  report: ExternalReport,
) {
  const findings = [replyFinding(report)];
  try {
    findings.push(...(await fileFindings(options, report)));
  } catch {
    findings.push({ gap: true, text: local('无法完成核验。', 'Verification unavailable.') });
  }
  const instruction = local(
    '核对核心诉求和其余标准。缺失或存疑时只如实告知用户，由用户决定。禁止自动重发、返工、换助手或再次付费。',
    'Check the request and remaining criteria. Report gaps or uncertainty for the user to decide. Never automatically resend, rework, switch assistants or spend more quota.',
  );
  return {
    reviewChecks: [
      '<review-checks tier="external">',
      ...findings.map((f) => f.text),
      instruction,
      '</review-checks>',
    ].join('\n'),
    ...(findings.some((f) => f.gap) ? { needsDecision: true as const } : {}),
  };
}

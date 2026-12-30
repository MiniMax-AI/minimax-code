import { HarnessError } from '../../external-harness/index.js';
import type { AssignmentOptions } from '../contracts.js';
import { localHandoff, sameExecutionTree } from '../orchestration/execution-location.js';
import type { TakenOver } from '../state/origin-routing.js';

export function externalHandoff(original: TakenOver | undefined, external: boolean) {
  return original && (external || original.assignment.external) ? original : undefined;
}

export async function checkHandoffDirectory(
  options: Pick<AssignmentOptions, 'externalHarness' | 'sessions'>,
  original: TakenOver,
  directory: string,
) {
  const previous = await options.sessions.get(original.sessionId);
  if (!previous || previous.archived) throw new Error('The original task is unavailable');
  const phase = options.externalHarness?.ledger.latest(original.sessionId)?.phase;
  if (phase === 'completed' || (phase === 'pre_submit' && original.assignment.pendingStart)) return;
  if (await sameExecutionTree(previous.workspaceDir, directory))
    throw new HarnessError('worktree_required', '原助手可能仍在写入，请使用独立的工作树或目录。');
}

export async function closeTakenOver(
  options: AssignmentOptions,
  mark: (id: string) => void,
  original: TakenOver | undefined,
  successorSessionId: string,
): Promise<void> {
  if (!original) return;
  const closed = await options.tasks.close(original.sessionId, {
    state: 'taken_over',
    by: 'assigner',
    at: options.nowMs(),
    reason: 'taken_over',
    successorSessionId,
  });
  if (!closed) throw new Error(`Assignment target was deleted: ${original.sessionId}`);
  mark(original.sessionId);
}

// 新任务已经受理。旧任务状态写入失败不能再删除新会话或回收新目录。
export async function finishHandoff(
  options: AssignmentOptions,
  mark: (id: string) => void,
  original: TakenOver,
  { successorSessionId, hint }: { successorSessionId: string; hint?: string },
) {
  const details = [hint];
  // 新任务已经受理。即使关闭旧任务失败，原来的待发请求也不应再被认领。
  try {
    if (original.assignment.external)
      options.externalHarness?.ledger.cancelUnsent(original.sessionId, 'taken_over');
  } catch (error) {
    options.logger.warn(
      { error, sessionId: original.sessionId },
      'Could not cancel unsent requests after takeover',
    );
    details.push('新任务已提交，请检查原任务是否仍有待发请求。');
  }
  try {
    const previous = await options.sessions.get(original.sessionId);
    if (previous) details.push(await localHandoff(previous.workspaceDir));
  } catch (error) {
    options.logger.warn({ error, sessionId: original.sessionId }, 'Could not read handoff changes');
  }
  try {
    await closeTakenOver(options, mark, original, successorSessionId);
  } catch (error) {
    options.logger.warn(
      { error, sessionId: original.sessionId, successorSessionId },
      'Closing the previous assignment failed after takeover',
    );
    details.push('新任务已提交，旧任务未能标记为已移交，请检查旧任务状态。');
  }
  return details.filter(Boolean).join('\n') || undefined;
}

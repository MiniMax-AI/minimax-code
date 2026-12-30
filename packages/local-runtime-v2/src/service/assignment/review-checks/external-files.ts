import { createHash } from 'node:crypto';
import { isRemoteAssignment } from '../../session-system/index.js';
import type { AssignmentOptions, ExternalFileChanges } from '../contracts.js';
import {
  externalFileInfo,
  externalFileName,
  externalWorkspaceFiles,
  externalWorkspaceRoot,
  ignoredBeforeExecution,
  MAX_OBSERVED_FILES,
  readExternalFile,
} from '../remote/task-files.js';
import { MAX_CHECK_BYTES, parseCriterion } from './done-checks.js';

const MAX_ROUNDS = 128;

function digest(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

export function expectedFiles(criteria: readonly string[]) {
  const files = new Set<string>();
  for (const raw of criteria) {
    const file = parseCriterion(raw).check?.file.trim();
    if (file) files.add(file);
  }
  return [...files];
}

interface Snapshot {
  hashes: Map<string, string | undefined>;
  base: string | null;
  partial: boolean;
  ignored?: (name: string) => boolean;
}

async function workspaceScope(root: string, before?: Snapshot) {
  try {
    const scope = await externalWorkspaceFiles(root, before?.base);
    const ignored = scope.base && !before ? await ignoredBeforeExecution(root) : undefined;
    return { ...scope, ignored };
  } catch {
    // 工作区枚举失败时，仍然可以逐个核对已知目标。
    return { files: [], partial: true, base: null, ignored: undefined };
  }
}

async function snapshot(root: string, targets: string[], before?: Snapshot): Promise<Snapshot> {
  const scope = await workspaceScope(root, before);
  // 声明的目标优先占用预算。交付列表在回复后才可知，需要同时保留其他变更的依据。
  const names = new Set([...targets, ...scope.files]);
  // 还原成 HEAD 的脏文件不再出现在 Git 差异里，仍要与执行前的内容对照。
  if (before) for (const name of before.hashes.keys()) names.add(name);
  const hashes = new Map<string, string | undefined>();
  const budget = { remaining: MAX_CHECK_BYTES };
  let partial = scope.partial || names.size > MAX_OBSERVED_FILES;
  for (const name of [...names].slice(0, MAX_OBSERVED_FILES)) {
    try {
      const data = await readExternalFile(root, name, budget);
      hashes.set(name, data && digest(data));
    } catch {
      partial = true;
    }
  }
  return { hashes, base: scope.base, partial, ignored: scope.ignored };
}

function changedFiles(before: Snapshot, after: Snapshot) {
  const changed = new Map<string, string | undefined>();
  for (const [name, value] of after.hashes) {
    // 未能读取基线的旧文件，不能仅凭执行后可读就算作本轮新增。
    if (!before.hashes.has(name) && (before.partial || before.ignored?.(name))) continue;
    if (before.hashes.get(name) !== value) changed.set(name, value);
  }
  return changed;
}

/** 绑定在本机 assignment 生命周期内。重启或淘汰后缺少本轮证据只能报未核实。 */
export function observeExternalFiles(options: Pick<AssignmentOptions, 'tasks' | 'reviewChecks'>) {
  const rounds = new Map<string, ExternalFileChanges>();
  const key = (sessionId: string, turnId: string) => JSON.stringify([sessionId, turnId]);
  return {
    get: (sessionId: string, turnId: string) => rounds.get(key(sessionId, turnId)),
    async begin(sessionId: string, turnId: string, directory: string) {
      if (!options.reviewChecks?.()) return undefined;
      const assignment = await options.tasks.get(sessionId);
      if (!assignment?.external || isRemoteAssignment(assignment)) return undefined;
      const declared = expectedFiles(assignment.doneWhen ?? []);
      const names = declared.map((file) => externalFileName(directory, file));
      const targets = names.filter((name): name is string => !!name);
      if (declared.length && !targets.length) return undefined;
      const root = await externalWorkspaceRoot(directory);
      const before = await snapshot(root, targets);
      return async () => {
        if (root !== (await externalWorkspaceRoot(directory))) return;
        const after = await snapshot(root, targets, before);
        const oldest = rounds.keys().next().value;
        if (oldest !== undefined && rounds.size >= MAX_ROUNDS) rounds.delete(oldest);
        rounds.set(key(sessionId, turnId), {
          root,
          changed: changedFiles(before, after),
          partial: before.partial || after.partial || targets.length !== names.length,
        });
      };
    },
  };
}

/** 投递前再次核对，排队期间被删除或被其他轮次覆盖的文件不能冒充本轮交付。 */
export async function verifyExternalFile(
  changes: ExternalFileChanges,
  name: string,
  budget: { remaining: number },
): Promise<Buffer | 'missing' | 'unchanged' | 'replaced'> {
  if (!changes.changed.has(name)) {
    return (await externalFileInfo(changes.root, name)) ? 'unchanged' : 'missing';
  }
  const data = await readExternalFile(changes.root, name, budget);
  if (!data) return 'missing';
  return digest(data) === changes.changed.get(name) ? data : 'replaced';
}

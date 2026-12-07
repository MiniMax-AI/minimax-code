import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

import type { MemoryFileStore, ScopeKey } from '../contracts.js';

const SAFE_NAME_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_FILE_NAME_RE = /^[A-Za-z0-9_-]+\.md$/;
/** 整理草稿目录里的三项：身份记录、冻结的本轮输入与工作目录。 */
const CHECKPOINT_META = 'meta.json';
const CHECKPOINT_PAYLOAD = 'payload.json';
const CHECKPOINT_WORKDIR = 'workdir';

export class MemoryFileStoreImpl implements MemoryFileStore {
  private readonly memoriesRoot: string;

  constructor(private readonly dataDir: string) {
    this.memoriesRoot = join(dataDir, 'memories');
  }

  private async notePath(scopeKey: ScopeKey, filename: string): Promise<string> {
    assertSafeScopeKey(scopeKey);
    assertSafeFileName(filename);
    const target = join(this.scopeDir(scopeKey), 'extensions', 'ad_hoc', 'notes', filename);
    await assertSafePath(this.dataDir, target);
    return target;
  }

  async writeAdHocNoteMirror(
    scopeKey: ScopeKey,
    filename: string,
    markdown: string,
  ): Promise<void> {
    await atomicWrite(await this.notePath(scopeKey, filename), markdown);
  }

  async readAdHocNoteMirror(scopeKey: ScopeKey, filename: string): Promise<string | undefined> {
    return safeReadFile(await this.notePath(scopeKey, filename));
  }

  async deleteAdHocNoteMirror(scopeKey: ScopeKey, filename: string): Promise<void> {
    await unlinkSafe(await this.notePath(scopeKey, filename));
  }

  async listAdHocNoteFiles(scopeKey: ScopeKey): Promise<readonly string[]> {
    const dir = dirname(await this.notePath(scopeKey, 'probe.md'));
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && SAFE_FILE_NAME_RE.test(entry.name))
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if (isENOENT(error)) return [];
      throw error;
    }
  }

  async writeSessionMemory(scopeKey: ScopeKey, sessionId: string, markdown: string): Promise<void> {
    assertSafeScopeKey(scopeKey);
    assertSafeSessionId(sessionId);
    await assertSafePath(
      this.dataDir,
      join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.md`),
    );
    const dir = await this.ensureSessionsDir(scopeKey);
    await atomicWrite(join(dir, `${sessionId}.md`), markdown);
  }

  async readSessionMemory(scopeKey: ScopeKey, sessionId: string): Promise<string | undefined> {
    assertSafeScopeKey(scopeKey);
    assertSafeSessionId(sessionId);
    await assertSafePath(
      this.dataDir,
      join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.md`),
    );
    return safeReadFile(join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.md`));
  }

  async deleteSessionMemory(scopeKey: ScopeKey, sessionId: string): Promise<void> {
    assertSafeScopeKey(scopeKey);
    assertSafeSessionId(sessionId);
    await assertSafePath(
      this.dataDir,
      join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.md`),
    );
    await unlinkSafe(join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.md`));
  }

  async writeSessionRules(scopeKey: ScopeKey, sessionId: string, markdown: string): Promise<void> {
    assertSafeScopeKey(scopeKey);
    assertSafeSessionId(sessionId);
    await assertSafePath(
      this.dataDir,
      join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.rules.md`),
    );
    const dir = await this.ensureSessionsDir(scopeKey);
    await atomicWrite(join(dir, `${sessionId}.rules.md`), markdown);
  }

  async readSessionRules(scopeKey: ScopeKey, sessionId: string): Promise<string | undefined> {
    assertSafeScopeKey(scopeKey);
    assertSafeSessionId(sessionId);
    await assertSafePath(
      this.dataDir,
      join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.rules.md`),
    );
    return safeReadFile(join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.rules.md`));
  }

  async deleteSessionRules(scopeKey: ScopeKey, sessionId: string): Promise<void> {
    assertSafeScopeKey(scopeKey);
    assertSafeSessionId(sessionId);
    await assertSafePath(
      this.dataDir,
      join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.rules.md`),
    );
    await unlinkSafe(join(this.scopeDir(scopeKey), 'sessions', `${sessionId}.rules.md`));
  }

  async writeMemoryIndex(scopeKey: ScopeKey, markdown: string): Promise<void> {
    assertSafeScopeKey(scopeKey);
    await assertSafePath(this.dataDir, join(this.scopeDir(scopeKey), 'MEMORY.md'));
    await this.ensureScopeDir(scopeKey);
    await atomicWrite(join(this.scopeDir(scopeKey), 'MEMORY.md'), markdown);
  }

  async readMemoryIndex(scopeKey: ScopeKey): Promise<string | undefined> {
    assertSafeScopeKey(scopeKey);
    await assertSafePath(this.dataDir, join(this.scopeDir(scopeKey), 'MEMORY.md'));
    return safeReadFile(join(this.scopeDir(scopeKey), 'MEMORY.md'));
  }

  async writeMemorySummary(scopeKey: ScopeKey, markdown: string): Promise<void> {
    assertSafeScopeKey(scopeKey);
    await assertSafePath(this.dataDir, join(this.scopeDir(scopeKey), 'memory_summary.md'));
    await this.ensureScopeDir(scopeKey);
    await atomicWrite(join(this.scopeDir(scopeKey), 'memory_summary.md'), markdown);
  }

  async readMemorySummary(scopeKey: ScopeKey): Promise<string | undefined> {
    assertSafeScopeKey(scopeKey);
    await assertSafePath(this.dataDir, join(this.scopeDir(scopeKey), 'memory_summary.md'));
    return safeReadFile(join(this.scopeDir(scopeKey), 'memory_summary.md'));
  }

  async listSessionMemoryFiles(scopeKey: ScopeKey): Promise<readonly string[]> {
    assertSafeScopeKey(scopeKey);
    const sessionsDir = join(this.scopeDir(scopeKey), 'sessions');
    await assertSafePath(this.dataDir, sessionsDir);
    let entries: string[];
    try {
      entries = await readdir(sessionsDir);
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.endsWith('.md') && !e.endsWith('.rules.md') && !e.startsWith('.'))
      .map((e) => e.slice(0, -3));
  }

  async deleteScopeFiles(scopeKey: ScopeKey): Promise<void> {
    assertSafeScopeKey(scopeKey);
    await assertSafePath(this.dataDir, this.scopeDir(scopeKey));
    await rm(this.scopeDir(scopeKey), { recursive: true, force: true });
  }

  async cleanupTemps(scopeKey: ScopeKey): Promise<void> {
    assertSafeScopeKey(scopeKey);
    const scopePath = this.scopeDir(scopeKey);
    await assertSafePath(this.dataDir, join(scopePath, 'sessions'));
    await cleanupTmpFiles(scopePath);
    await cleanupTmpFiles(join(scopePath, 'sessions'));
  }

  async listScopeDirs(): Promise<readonly string[]> {
    const scopesRoot = join(this.memoriesRoot, 'scopes');
    await assertSafePath(this.dataDir, scopesRoot);
    let entries: string[];
    try {
      entries = await readdir(scopesRoot);
    } catch {
      return [];
    }
    const dirs: string[] = [];
    for (const entry of entries) {
      if (!SAFE_NAME_RE.test(entry)) {
        // 非法命名的目录同样是孤儿，按原名返回供删除；跳过隐藏项。
        if (entry.startsWith('.')) continue;
        dirs.push(entry);
        continue;
      }
      try {
        const stats = await lstat(join(scopesRoot, entry));
        if (stats.isDirectory()) dirs.push(entry);
      } catch {
        // 列举期间消失的目录忽略。
      }
    }
    return dirs.sort();
  }

  async deleteScopeDir(dirName: string): Promise<void> {
    if (!dirName || dirName.includes('/') || dirName.includes('\\') || dirName.includes('..')) {
      throw new Error(`Unsafe scope dir name: ${dirName}`);
    }
    const target = join(this.memoriesRoot, 'scopes', dirName);
    await assertSafePath(this.dataDir, target);
    await rm(target, { recursive: true, force: true });
  }

  async createConsolidationWorkdir(
    scopeKey: ScopeKey,
    files: readonly { readonly fileName: string; readonly markdown: string }[],
  ): Promise<string> {
    assertSafeScopeKey(scopeKey);
    const workDir = join(this.memoriesRoot, 'tmp', `${scopeKey}-${randomUUID()}`);
    await assertSafePath(this.dataDir, workDir);
    await mkdir(workDir, { recursive: true });
    for (const file of files) {
      assertSafeWorkdirFileName(file.fileName);
      const target = join(workDir, file.fileName);
      await assertSafePath(this.dataDir, target);
      await atomicWrite(target, file.markdown);
    }
    return workDir;
  }

  async readConsolidationWorkdir(
    workDir: string,
  ): Promise<readonly { readonly fileName: string; readonly markdown: string }[]> {
    this.assertWorkdirPath(workDir);
    const files: { fileName: string; markdown: string }[] = [];
    for (const name of ['MEMORY.md', 'memory_summary.md']) {
      const target = join(workDir, name);
      await assertSafePath(this.dataDir, target);
      const content = await safeReadFile(target);
      if (content !== undefined) files.push({ fileName: name, markdown: content });
    }
    return files;
  }

  async deleteConsolidationWorkdir(workDir: string): Promise<void> {
    this.assertWorkdirPath(workDir);
    await rm(workDir, { recursive: true, force: true });
  }

  async saveConsolidationCheckpoint(
    scopeKey: ScopeKey,
    workDir: string,
    records: { readonly meta: string; readonly payload: string },
  ): Promise<void> {
    assertSafeScopeKey(scopeKey);
    this.assertWorkdirPath(workDir);
    const target = this.checkpointDir(scopeKey);
    // 先在同级的点号目录里写全，再整体改名：读取方要么看到完整草稿，要么看不到。
    const staging = join(this.checkpointRoot(), `.${scopeKey}-${randomUUID()}`);
    await assertSafePath(this.dataDir, target);
    await assertSafePath(this.dataDir, staging);
    await mkdir(staging, { recursive: true });
    try {
      await atomicWrite(join(staging, CHECKPOINT_PAYLOAD), records.payload);
      await atomicWrite(join(staging, CHECKPOINT_META), records.meta);
      await rename(workDir, join(staging, CHECKPOINT_WORKDIR));
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  async readConsolidationCheckpoint(
    scopeKey: ScopeKey,
    record: 'meta' | 'payload',
  ): Promise<string | undefined> {
    assertSafeScopeKey(scopeKey);
    const file = join(
      this.checkpointDir(scopeKey),
      record === 'meta' ? CHECKPOINT_META : CHECKPOINT_PAYLOAD,
    );
    await assertSafePath(this.dataDir, file);
    return safeReadFile(file);
  }

  async takeConsolidationCheckpoint(scopeKey: ScopeKey): Promise<string> {
    assertSafeScopeKey(scopeKey);
    const target = this.checkpointDir(scopeKey);
    const source = join(target, CHECKPOINT_WORKDIR);
    const workDir = join(this.memoriesRoot, 'tmp', `${scopeKey}-${randomUUID()}`);
    await assertSafePath(this.dataDir, source);
    await assertSafePath(this.dataDir, workDir);
    await mkdir(dirname(workDir), { recursive: true });
    try {
      await rename(source, workDir);
    } finally {
      // 取不出工作目录的草稿也不再保留，下次从头整理。
      await rm(target, { recursive: true, force: true });
    }
    return workDir;
  }

  async deleteConsolidationCheckpoint(scopeKey: ScopeKey): Promise<void> {
    assertSafeScopeKey(scopeKey);
    const target = this.checkpointDir(scopeKey);
    await assertSafePath(this.dataDir, target);
    await rm(target, { recursive: true, force: true });
  }

  async listConsolidationCheckpoints(): Promise<readonly ScopeKey[]> {
    const root = this.checkpointRoot();
    await assertSafePath(this.dataDir, root);
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch (error) {
      if (isENOENT(error)) return [];
      throw error;
    }
    const scopes: ScopeKey[] = [];
    for (const entry of entries.sort()) {
      if (SAFE_NAME_RE.test(entry)) scopes.push(entry as ScopeKey);
      // 保存中途退出留下的暂存目录与不合法的名字都不是草稿；协调循环串行执行，此时没有保存在进行。
      else await rm(join(root, entry), { recursive: true, force: true });
    }
    return scopes;
  }

  private checkpointRoot(): string {
    return join(this.memoriesRoot, 'pending');
  }

  private checkpointDir(scopeKey: string): string {
    return join(this.checkpointRoot(), scopeKey);
  }

  private assertWorkdirPath(workDir: string): void {
    const tmpRoot = join(this.memoriesRoot, 'tmp');
    const rel = relative(tmpRoot, workDir);
    if (!rel || rel.startsWith('..') || rel.includes(sep)) {
      throw new Error(`Unsafe consolidation workdir: ${workDir}`);
    }
  }

  async readLegacyAgentSources(
    agentName: string,
  ): Promise<readonly { readonly sourceFile: string; readonly content: string }[]> {
    assertSafeName(agentName);
    const results: { sourceFile: string; content: string }[] = [];
    await this.collectLegacyFiles(join(this.dataDir, 'agents', agentName, 'memory'), '', results);
    return results;
  }

  /**
   * 设置页保存“关于你”时总会写入个性化标记，不会留下空文件；空文件只可能是旧版迁移清空的结果。
   * 比较与写回在同一段同步代码里完成，期间同进程的资料保存无法插入：保存先写临时文件再改名，
   * 改名落在这段之前时这里读到新内容、不再写回。同一数据目录只有一个持有所有者租约的 runtime。
   */
  async restoreClearedUserProfile(): Promise<boolean> {
    const snapshotPath = this.legacyUserSnapshotPath();
    const userPath = this.userMemoryPath();
    await assertSafePath(this.dataDir, snapshotPath);
    await assertSafePath(this.dataDir, userPath);
    const snapshot = await safeReadFile(snapshotPath);
    if (!snapshot?.trim()) return false;
    let current: string;
    try {
      current = readFileSync(userPath, 'utf8');
    } catch (error) {
      if (isENOENT(error)) return false;
      throw error;
    }
    if (current !== '') return false;
    const tmp = join(
      dirname(userPath),
      `.${basename(userPath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    writeFileSync(tmp, snapshot, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, userPath);
    return true;
  }

  async deleteLegacyUserSnapshot(): Promise<void> {
    const snapshotPath = this.legacyUserSnapshotPath();
    await assertSafePath(this.dataDir, snapshotPath);
    await unlinkSafe(snapshotPath);
  }

  private async collectLegacyFiles(
    root: string,
    subdir: string,
    result: { sourceFile: string; content: string }[],
  ): Promise<void> {
    const dir = join(root, subdir);
    await assertSafePath(this.dataDir, dir);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (isENOENT(error)) return;
      throw error;
    }
    for (const name of entries.sort()) {
      const file = join(dir, name);
      await assertSafePath(this.dataDir, file);
      const stats = await lstat(file);
      if (stats.isDirectory() && subdir === '' && ['daily', 'topics'].includes(name)) {
        await this.collectLegacyFiles(root, name, result);
      } else if (stats.isFile() && name.endsWith('.md')) {
        result.push({
          sourceFile: relative(this.dataDir, file).split(sep).join('/'),
          content: await readFile(file, 'utf8'),
        });
      }
    }
  }

  private scopeDir(scopeKey: string): string {
    return join(this.memoriesRoot, 'scopes', scopeKey);
  }

  private userMemoryPath(): string {
    return join(this.dataDir, 'memory', 'user.md');
  }

  /** 旧版迁移留下的用户资料副本：在 memories/ 下、任何记忆作用域之外，记忆工具读不到，也不注入对话。 */
  private legacyUserSnapshotPath(): string {
    return join(this.memoriesRoot, 'legacy', 'user.md');
  }

  private async ensureScopeDir(scopeKey: string): Promise<string> {
    const dir = this.scopeDir(scopeKey);
    await ensureDirNoSymlink(dir);
    return dir;
  }

  private async ensureSessionsDir(scopeKey: string): Promise<string> {
    const scopePath = this.scopeDir(scopeKey);
    await assertSafePath(this.dataDir, join(scopePath, 'sessions'));
    const sessionsDir = join(scopePath, 'sessions');
    await ensureDirNoSymlink(scopePath);
    await ensureDirNoSymlink(sessionsDir);
    return sessionsDir;
  }
}

function assertSafeScopeKey(value: string): void {
  if (!value || !SAFE_NAME_RE.test(value)) {
    throw new Error(`Unsafe scope key: ${value}`);
  }
}

function assertSafeSessionId(value: string): void {
  if (!value || !SAFE_NAME_RE.test(value)) {
    throw new Error(`Unsafe session id: ${value}`);
  }
}

function assertSafeName(value: string): void {
  if (!value || !SAFE_NAME_RE.test(value)) {
    throw new Error(`Unsafe name component: ${value}`);
  }
}

/**
 * 带单个 `.md` 后缀的文件名（如 note 文件）。纯目录分量走 assertSafeName，不含点号；
 * 这里仍然拒绝路径分隔符、`..` 与前导点，因此路径安全边界不变(§6.3)。
 */
function assertSafeFileName(value: string): void {
  if (!value || !SAFE_FILE_NAME_RE.test(value)) {
    throw new Error(`Unsafe file name: ${value}`);
  }
}

/** 工作目录内允许的文件名：`MEMORY.md`、`memory_summary.md`、`changes.md` 与会话文档名。 */
function assertSafeWorkdirFileName(value: string): void {
  const flat = /^[A-Za-z0-9_-]+(?:\.rules)?\.md$/u.test(value);
  const note = /^extensions\/ad_hoc\/notes\/[A-Za-z0-9_-]+\.md$/u.test(value);
  if (!flat && !note) throw new Error('Unsafe workdir file name');
}

async function ensureDirNoSymlink(dir: string): Promise<void> {
  try {
    const stats = await lstat(dir);
    if (stats.isSymbolicLink()) throw new Error(`Symlink rejected: ${dir}`);
    if (!stats.isDirectory()) throw new Error(`Not a directory: ${dir}`);
  } catch (error: unknown) {
    if (isENOENT(error)) {
      await mkdir(dir, { recursive: true });
      return;
    }
    throw error;
  }
}

async function atomicWrite(target: string, content: string): Promise<void> {
  const payload = Buffer.from(content, 'utf8');
  const parentDir = dirname(target);
  await mkdir(parentDir, { recursive: true });
  const tmp = join(parentDir, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let tmpCreated = false;
  let renamed = false;
  try {
    handle = await open(tmp, 'wx', 0o600);
    tmpCreated = true;
    await handle.writeFile(payload);
    await handle.close();
    handle = undefined;
    await rename(tmp, target);
    renamed = true;
  } catch (error) {
    if (handle)
      try {
        await handle.close();
      } catch {}
    if (tmpCreated && !renamed)
      try {
        await unlink(tmp);
      } catch {}
    throw error;
  }
}

async function safeReadFile(filePath: string): Promise<string | undefined> {
  try {
    const stats = await lstat(filePath);
    if (!stats.isFile()) return undefined;
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (isENOENT(error)) return undefined;
    throw error;
  }
}

async function unlinkSafe(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error: unknown) {
    if (isENOENT(error)) return;
    throw error;
  }
}

async function cleanupTmpFiles(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith('.') && entry.endsWith('.tmp')) {
      try {
        await unlink(join(dir, entry));
      } catch {}
    }
  }
}

function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** dataDir 是受信根；其下每一层都拒绝链接，包含 Windows junction。 */
async function assertSafePath(root: string, target: string): Promise<void> {
  const parts = relative(root, target).split(sep);
  if (parts.some((part) => part === '..')) throw new Error('Unsafe memory path');
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) throw new Error(`Symlink rejected: ${current}`);
      if (!stats.isDirectory() && !stats.isFile()) throw new Error(`Unsafe file: ${current}`);
    } catch (error: unknown) {
      if (isENOENT(error)) return;
      throw error;
    }
  }
}

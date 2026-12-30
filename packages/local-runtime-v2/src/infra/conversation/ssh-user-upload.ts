import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 只为本轮用户附件的上传结果生成标记。远端已有路径和模型指定的文件不继承此权限。
export function userUploadReceipt(remotePath: string, sha256: string): string {
  return createHash('sha256').update(remotePath).update('\0').update(sha256).digest('base64url');
}

async function uploadDigest(file: string): Promise<string | undefined> {
  // 上传回执可跨重启重放，不能让替换后的文件或软链接复用旧授权。
  if ((await realpath(file)) !== file || !(await lstat(file)).isFile()) return undefined;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifiedUserUploads(
  files: readonly string[],
  receipts?: string,
): Promise<Set<string>> {
  const verified = new Set<string>();
  if (!receipts) return verified;
  const root = path.join(os.homedir(), '.minimax', 'ssh-uploads');
  for (const entry of receipts.split(',')) {
    const [index, expected] = entry.trim().split(':');
    const file = files[Number(index)];
    if (!file || !expected || path.dirname(path.dirname(file)) !== root) continue;
    try {
      const digest = await uploadDigest(file);
      if (digest && userUploadReceipt(file, digest) === expected) verified.add(file);
    } catch {
      // 无法核对时仍走默认的敏感路径和可读性检查。
    }
  }
  return verified;
}

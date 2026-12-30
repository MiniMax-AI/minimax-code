import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

const PENDING_PREFIX = 'pending-';

export function isPendingCodeHostLogin(generation: string): boolean {
  return generation.startsWith(PENDING_PREFIX);
}

/** Electron and the local runtime share the CLI profile, not a JS process. Only a
 * random revision is stored here, never an account, token or CLI output. */
export function codeHostLogin(dataDir: string, platform: 'github' | 'gitlab', host: string) {
  const dir = join(dataDir, 'code-host-logins');
  const path = join(
    dir,
    `${platform}-${createHash('sha256').update(host.toLowerCase()).digest('hex')}`,
  );

  function generation(): string {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  async function withLock<T>(run: () => Promise<T>, login = false): Promise<T> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let compromised: Error | undefined;
    const release = await lockfile.lock(path, {
      realpath: false,
      stale: 90_000,
      retries: login ? { retries: 80, factor: 1, minTimeout: 200 } : 0,
      onCompromised: (error) => {
        compromised = error;
      },
    });
    let result: T;
    try {
      result = await run();
    } finally {
      if (!compromised) await release();
    }
    if (compromised) throw compromised;
    return result;
  }

  async function rotate(pending = false): Promise<void> {
    const id = randomUUID();
    const revision = pending ? `${PENDING_PREFIX}${id}` : id;
    const temp = `${path}.${id}`;
    await writeFile(temp, revision, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  }

  function replace<T>(run: () => Promise<T>): Promise<T> {
    return withLock(async () => {
      // Invalidate jobs admitted both before and during sign-in, and keep the
      // revision marked unfinished if the process exits before the final rotate.
      await rotate(true);
      try {
        return await run();
      } finally {
        await rotate();
      }
    }, true);
  }

  return { generation, withLock, replace };
}

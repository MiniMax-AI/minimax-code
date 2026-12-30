import { open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareAuthDirectory } from './owned-directory.js';
import { recordAuthWriteRetry } from '../diagnostics.js';

/**
 * Retry delays (ms) when rename hits transient Windows file-lock errors
 * (EPERM/EACCES/EBUSY from AV/Defender scanners). Total window ~2.65s.
 */
export const ATOMIC_WRITE_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_100] as const;
const MAX_ENOENT_RECREATE_RETRIES = 2;
const ENOENT_RETRY_DELAY_MS = 50;

export async function atomicWritePrivateFile(
  path: string,
  content: string,
  root?: string,
): Promise<void> {
  let retryCount = 0;
  for (let enoentAttempt = 0; ; enoentAttempt += 1) {
    await prepareAuthDirectory(dirname(path), { root, create: true });
    // Keep the temp filename short (13 extra chars) to stay well within Windows MAX_PATH.
    const temporaryPath = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await open(temporaryPath, 'wx', 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && enoentAttempt < MAX_ENOENT_RECREATE_RETRIES) {
        retryCount += 1;
        recordAuthWriteRetry(error, retryCount);
        await delay(ENOENT_RETRY_DELAY_MS * (enoentAttempt + 1));
        continue;
      }
      throw error;
    }

    try {
      try {
        await handle.writeFile(content, { encoding: 'utf8' });
        if (process.platform !== 'win32') await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Windows readers/security scanners may temporarily deny replacement. Retry
      // the same closed, synced file; never unlink/truncate the committed target.
      let recreateForEnoent = false;
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temporaryPath, path);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' && enoentAttempt < MAX_ENOENT_RECREATE_RETRIES) {
            retryCount += 1;
            recordAuthWriteRetry(error, retryCount);
            recreateForEnoent = true;
            break;
          }
          const waitMs = ATOMIC_WRITE_RENAME_RETRY_DELAYS_MS[attempt];
          if (waitMs === undefined || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) {
            throw error;
          }
          retryCount += 1;
          recordAuthWriteRetry(error, retryCount);
          await delay(waitMs);
        }
      }
      if (recreateForEnoent) {
        await unlink(temporaryPath).catch(() => undefined);
        await delay(ENOENT_RETRY_DELAY_MS * (enoentAttempt + 1));
        continue;
      }
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

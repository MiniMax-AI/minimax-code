import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, lstat, rename, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { HarnessError, type HarnessOptions } from '../contracts.js';
import {
  checkVersion,
  commandForFile,
  driverDirectory,
  driverEnvironment,
  verifiedPlugin,
  type Assistant,
} from './catalog.js';

const run = promisify(execFile);
async function download(url: string, integrity: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(100_000) });
  if (!response.ok || !response.body) throw new HarnessError('download_failed');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    size += chunk.byteLength;
    if (size > 250_000_000) throw new HarnessError('download_failed');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const [algorithm, expected] = integrity.split('-');
  if (!algorithm || createHash(algorithm).update(bytes).digest('base64') !== expected)
    throw new HarnessError('driver_mismatch');
  return bytes;
}

function installation(spec: Assistant) {
  const artifact = 'builtin' in spec ? undefined : spec.manifest?.driver.preferred.artifact;
  if (artifact?.kind !== 'pinned_package') throw new HarnessError('unsupported_assistant');
  const archive = artifact.archives[`${process.platform}-${process.arch}`] ?? artifact.archives.all;
  if (!archive) throw new HarnessError('unsupported_platform');
  return { archive, artifact };
}

export async function installDriver(options: HarnessOptions, spec: Assistant) {
  verifiedPlugin(options, spec);
  const { archive, artifact } = installation(spec);
  const dest = driverDirectory(options.dataDir, spec);
  await mkdir(path.dirname(dest), { recursive: true });
  const temp = await mkdtemp(`${dest}-`);
  const commandOptions = {
    cwd: temp,
    env: driverEnvironment(),
    timeout: 120_000,
    windowsHide: true,
  };
  try {
    const bytes = await download(archive.url, archive.integrity);
    await writeFile(path.join(temp, 'archive'), bytes);
    const source = `${archive.root}/${archive.entry}`;
    await run(
      'tar',
      ['-xf', 'archive', ...(artifact.fileHash ? [source] : [archive.root])],
      commandOptions,
    );
    const folder = await verifyEntry(temp, artifact, archive);
    verifiedPlugin(options, spec);
    const backup = `${temp}.previous`;
    let moved = false;
    try {
      await rename(dest, backup);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(folder, dest);
    } catch (error) {
      // 还原失败时保留备份，不能随解压目录一起删除。
      if (moved) await rename(backup, dest);
      throw error;
    }
    if (moved) {
      try {
        await rm(backup, { recursive: true, force: true });
      } catch {
        // Windows 可能仍有进程占用旧文件。新版本已经安装完成。
      }
    }
  } catch (error) {
    throw error instanceof HarnessError ? error : new HarnessError('installation_failed');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function verifyEntry(
  temp: string,
  artifact: ReturnType<typeof installation>['artifact'],
  archive: ReturnType<typeof installation>['archive'],
) {
  const folder = path.join(temp, archive.root);
  const entry = path.join(folder, archive.entry);
  if (!(await lstat(folder)).isDirectory() || !(await lstat(entry)).isFile())
    throw new HarnessError('driver_mismatch');
  if (!(await realpath(entry)).startsWith((await realpath(folder)) + path.sep))
    throw new HarnessError('driver_mismatch');
  if (artifact.fileHash) {
    const hash = createHash('sha256')
      .update(await readFile(entry))
      .digest('base64');
    if (`sha256-${hash}` !== artifact.fileHash) throw new HarnessError('driver_mismatch');
  }
  const installed = artifact.binary + (archive.entry.endsWith('.exe') ? '.exe' : '');
  if (archive.entry !== installed) await rename(entry, path.join(folder, installed));
  if (!artifact.fileHash) {
    const command = await commandForFile(path.join(folder, installed));
    if (!command) throw new HarnessError('driver_mismatch');
    await checkVersion(command, artifact.version);
  }
  return folder;
}

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { HarnessOptions } from '../contracts.js';
import { HarnessError } from '../contracts.js';
import { driverEnvironment, verifiedPlugin, type Assistant } from './catalog.js';

const target = z.object({
  ref: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().max(256),
  configured: z.boolean(),
});
const routineErrors = [
  'webhook_bot_mismatch',
  'webhook_routine_disabled',
  'webhook_routine_missing',
] as const;

export const webhookConfigErrors: readonly string[] = [
  ...routineErrors,
  'invalid_webhook',
  'webhook_missing',
  'webhook_unauthorized',
  'webhook_not_found',
];

export const webhookDispatchErrors = [
  ...webhookConfigErrors,
  'webhook_unreadable',
  'webhook_failed',
  'webhook_transport',
  'bridge_unavailable',
];

const response = z
  .object({
    targets: z.array(target).optional(),
    configured: z.boolean().optional(),
    error: z
      .enum([
        'invalid_webhook',
        'duplicate_webhook',
        ...routineErrors,
        'bridge_unavailable',
        'app_not_running',
        'target_unavailable',
        'credential_store_unavailable',
      ])
      .optional(),
  })
  .strict();

// 使用校验过的副本，避免运行中插件更新导致入口和依赖来自不同版本。
export async function stage(options: HarnessOptions, spec: Assistant) {
  const root = verifiedPlugin(options, spec);
  const artifact = 'builtin' in spec ? undefined : spec.manifest?.driver.preferred.artifact;
  if (artifact?.kind !== 'bundled_adapter') throw new HarnessError('driver_mismatch');
  if (!(await lstat(path.join(root, 'src'))).isDirectory())
    throw new HarnessError('driver_mismatch');
  const hash = createHash('sha256');
  const files = [];
  for (const name of artifact.files) {
    const file = path.join(root, 'src', name);
    if (!(await lstat(file)).isFile()) throw new HarnessError('driver_mismatch');
    const bytes = await readFile(file);
    hash.update(name).update('\0').update(bytes).update('\0');
    files.push({ name, bytes });
  }
  if (`sha256-${hash.digest('base64')}` !== artifact.integrity)
    throw new HarnessError('driver_mismatch');
  const dir = await mkdtemp(path.join(tmpdir(), 'mcode-acp-'));
  const close = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const { name, bytes } of files) await writeFile(path.join(dir, name), bytes);
    return { entry: path.join(dir, artifact.entry), close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function manageAdapter(
  options: HarnessOptions,
  spec: Assistant,
  request: { action: 'probe' } | { action: 'configure'; targetRef: string; secret: string },
) {
  const adapter = await stage(options, spec);
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [adapter.entry, '--manage'],
        {
          cwd: path.dirname(adapter.entry),
          env: driverEnvironment(),
          windowsHide: true,
          timeout: 10000,
          maxBuffer: 512000,
        },
        (err, stdout) => (err ? reject(new HarnessError('bridge_unavailable')) : resolve(stdout)),
      );
      child.stdin?.on('error', () => child.kill()).end(`${JSON.stringify(request)}\n`);
    });
    let reply: z.infer<typeof response>;
    try {
      reply = response.parse(JSON.parse(result));
    } catch {
      throw new HarnessError('bridge_unavailable');
    }
    if (reply.error) throw new HarnessError(reply.error);
    if (
      (request.action === 'probe' && !reply.targets) ||
      (request.action === 'configure' && typeof reply.configured !== 'boolean')
    )
      throw new HarnessError('bridge_unavailable');
    return reply;
  } finally {
    await adapter.close();
  }
}

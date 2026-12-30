import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { readBunnySetting, writeBunnySetting } from '../../../infra/db/bunny-store.js';
import { HarnessError, type HarnessOptions } from '../contracts.js';

// 不属于可随 Bunny 同步或导出的问题反馈设置。每次添加分配新 ID，历史任务不能转给同名程序。
const storageKey = 'externalHarness.localAcp';
const commandSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{Cc}<>]+$/u),
  command: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .regex(/^[^\p{Cc}]+$/u),
  args: z
    .array(
      z
        .string()
        .max(4096)
        .regex(/^[^\0]*$/),
    )
    .max(64),
});
const savedSchema = commandSchema.extend({
  id: z.string().regex(/^local-acp-[a-f0-9-]{36}$/),
  command: commandSchema.shape.command.refine(path.isAbsolute),
  hasEnv: z.boolean(),
  resume: z.boolean(),
});
export type LocalAcp = z.infer<typeof savedSchema>;
export const isLocalAcp = (id: string) => id.startsWith('local-acp-');

export function localCommands(options: HarnessOptions): LocalAcp[] {
  const value = readBunnySetting(options.bunnyDb, storageKey);
  return value ? z.array(savedSchema).parse(value) : [];
}

const environment = z.record(
  z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
  z.string().regex(/^[^\0]*$/),
);

export function parseCommand(input: unknown, secret?: string) {
  try {
    const config = commandSchema.parse(input);
    const env = environment.parse(secret === undefined ? {} : JSON.parse(secret));
    if (
      Buffer.byteLength(JSON.stringify(env)) > 2400 ||
      Object.keys(env).some((key) => /^(?:__proto__|electron_run_as_node)$/i.test(key))
    )
      throw new Error();
    return { config, env };
  } catch {
    throw new HarnessError('invalid_acp');
  }
}

function entry(id: string) {
  const { AsyncEntry } = createRequire(import.meta.url)('@napi-rs/keyring') as {
    AsyncEntry: new (
      service: string,
      account: string,
      options?: { linux?: { store?: string } },
    ) => {
      getSecret(): Promise<Uint8Array | null | undefined>;
      setSecret(secret: Uint8Array | Buffer): Promise<void>;
      deleteCredential(): Promise<void>;
    };
  };
  return new AsyncEntry('MiniMax Code ACP', id, { linux: { store: 'secret-service' } });
}

export async function readEnvironment(local: LocalAcp) {
  if (!local.hasEnv) return {};
  try {
    const bytes = await entry(local.id).getSecret();
    if (bytes) return environment.parse(JSON.parse(Buffer.from(bytes).toString('utf8')));
  } catch {
    // 不把系统凭据错误或解析时的原始值发给渲染进程。
  }
  throw new HarnessError('acp_credentials');
}

export async function saveLocal(
  options: HarnessOptions,
  config: Omit<LocalAcp, 'id' | 'hasEnv'>,
  env: Record<string, string>,
  signal: AbortSignal,
) {
  const id = `local-acp-${randomUUID()}`;
  const hasEnv = Object.keys(env).length > 0;
  if (hasEnv) {
    try {
      await entry(id).setSecret(Buffer.from(JSON.stringify(env)));
    } catch {
      throw new HarnessError('acp_credentials');
    }
  }
  try {
    signal.throwIfAborted();
    if (!options.enabled() || !options.assistantIds().length) throw new HarnessError('disabled');
    const previous = localCommands(options);
    if (previous.some((c) => c.name.toLowerCase() === config.name.toLowerCase()))
      throw new HarnessError('acp_duplicate');
    writeBunnySetting(options.bunnyDb, storageKey, [...previous, { ...config, id, hasEnv }]);
    return id;
  } catch (error) {
    if (hasEnv) await entry(id).deleteCredential();
    throw error;
  }
}

export async function removeLocal(options: HarnessOptions, id: string) {
  const current = localCommands(options).find((c) => c.id === id);
  if (!current) throw new HarnessError('disabled');
  writeBunnySetting(
    options.bunnyDb,
    storageKey,
    localCommands(options).filter((c) => c.id !== id),
  );
  if (current.hasEnv) {
    try {
      await entry(id).deleteCredential();
    } catch {
      return { credentialCleanupFailed: true };
    }
  }
  return {};
}

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { filterHostEnvironment } from '../../../infra/process/host-environment.js';
import type { PluginHarness } from '../../plugin-system/index.js';
import type { HarnessOptions } from '../contracts.js';
import { isLocalAcp, localCommands, type LocalAcp } from './custom-acp.js';
import { HarnessError } from '../contracts.js';

const desktopDriver = {
  builtin: true,
  official: true,
  driver: 'cli-stream',
  version: '1.0.0',
  capabilities: ['chat', 'workdir', 'thread'],
} as const;

const builtinDrivers = [
  {
    ...desktopDriver,
    pluginId: 'zcode',
    harnessId: 'zcode',
    name: 'ZCode',
    capabilities: [...desktopDriver.capabilities, 'attachments'],
  },
  {
    ...desktopDriver,
    pluginId: 'workbuddy',
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    capabilities: [...desktopDriver.capabilities, 'desktop_required'],
  },
  { ...desktopDriver, pluginId: 'claude-code', harnessId: 'claude-code', name: 'Claude Code' },
  {
    ...desktopDriver,
    pluginId: 'opencode',
    harnessId: 'opencode',
    name: 'OpenCode',
    driver: 'acp',
    capabilities: [...desktopDriver.capabilities, 'approval', 'attachments'],
  },
  { ...desktopDriver, pluginId: 'grok-build', harnessId: 'grok-build', name: 'Grok Build' },
] as const;

export type BuiltinAssistant = (typeof builtinDrivers)[number];
type Definition = Extract<PluginHarness, { name: string }>;
export type AcpSpec = Definition['driver']['preferred'];
export type Assistant =
  | BuiltinAssistant
  | {
      pluginId: string;
      harnessId: string;
      name: string;
      description?: string;
      official: boolean;
      capabilities: readonly string[];
      driver: 'acp';
      version: string;
      manifest?: Definition;
      local?: LocalAcp;
    };

export function supportedHere(spec: Assistant) {
  if ('builtin' in spec) return true;
  return !spec.manifest || spec.manifest.platforms.some((p) => p === process.platform);
}

export function localAssistant(local: LocalAcp): Assistant {
  return {
    pluginId: local.id,
    harnessId: local.id,
    name: local.name,
    official: false,
    driver: 'acp',
    version: local.id,
    local,
    capabilities: ['chat', 'workdir', 'approval', ...(local.resume ? ['thread'] : [])],
  };
}

export function assistantFor(
  options: HarnessOptions,
  pluginId: string,
  displayName?: string,
): Assistant {
  if (isLocalAcp(pluginId)) {
    const local = localCommands(options).find((c) => c.id === pluginId);
    if (!local) throw new HarnessError('disabled');
    return localAssistant(local);
  }
  const manifest = options.plugin.externalHarness?.(pluginId)?.manifest;
  if (manifest && 'name' in manifest) {
    const { harnessId, name, description, official, driver } = manifest;
    const capabilities: string[] = [...manifest.capabilities];
    const login = driver.preferred.login;
    if (login) capabilities.push(`login_${login.kind}`);
    return {
      pluginId,
      harnessId,
      name,
      description,
      official,
      capabilities,
      driver: 'acp',
      version: driver.preferred.artifact.version,
      manifest,
    };
  }
  if (manifest) {
    const builtin = builtinDrivers.find(
      (spec) => spec.pluginId === pluginId && spec.harnessId === manifest.harnessId,
    );
    if (builtin) return builtin;
  }
  // 市场摘要不含可执行声明。这里只提供安装入口，不能据此启动任何程序。
  return {
    pluginId,
    harnessId: pluginId,
    name: displayName || pluginId,
    official: false,
    capabilities: [],
    driver: 'acp',
    version: '',
  };
}

export function verifyAssistant(options: HarnessOptions, spec: Assistant) {
  if ('local' in spec && spec.local) {
    const current = localCommands(options).find((c) => c.id === spec.pluginId);
    if (!current || JSON.stringify(current) !== JSON.stringify(spec.local))
      throw new HarnessError('disabled');
    return;
  }
  verifiedPlugin(options, spec);
}

export function verifiedPlugin(options: HarnessOptions, spec: Assistant) {
  const installed = options.plugin.externalHarness?.(spec.pluginId);
  const tier = options.plugin.effectivePluginTier(spec.pluginId);
  if (!tier) throw new HarnessError('not_installed');
  if (!installed || tier !== 'official') throw new HarnessError('unavailable');
  const { manifest, root } = installed;
  const { kind, artifact } = manifest.driver.preferred;
  if (
    manifest.harnessId !== spec.harnessId ||
    kind !== spec.driver ||
    artifact.version !== spec.version ||
    ('builtin' in spec ? artifact.kind !== 'builtin' : spec.manifest !== manifest)
  )
    throw new HarnessError('driver_mismatch');
  if (!manifest.platforms.some((p) => p === process.platform))
    throw new HarnessError('unsupported_platform');
  return root;
}

export function driverDirectory(dataDir: string, assistant: Assistant) {
  return path.join(dataDir, 'external-harness', assistant.pluginId, assistant.version);
}

function nvmBinDirectories(home: string) {
  const dirs: string[] = [];
  if (process.env.NVM_BIN && path.isAbsolute(process.env.NVM_BIN)) dirs.push(process.env.NVM_BIN);
  const root = path.join(home, '.nvm', 'versions', 'node');
  try {
    const versions = readdirSync(root).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true }),
    );
    for (const ver of versions) dirs.push(path.join(root, ver, 'bin'));
  } catch {
    // 未安装 nvm 时忽略。
  }
  return dirs;
}

function dshAppBinDirectories(home: string) {
  if (process.platform === 'darwin') {
    return ['/Applications', path.join(home, 'Applications')].map((dir) =>
      path.join(dir, 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin'),
    );
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(local, 'Programs'),
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
    ]
      .filter((dir): dir is string => !!dir && path.isAbsolute(dir))
      .map((dir) => path.join(dir, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'));
  }
  return ['/opt/DeepSeek Harness', '/opt/deepseek-harness', '/usr/lib/deepseek-harness'].map(
    (dir) => path.join(dir, 'resources', 'runtime', 'cli', 'bin'),
  );
}

function platformBinDirectories(home: string) {
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library', 'pnpm'),
      path.join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
  }
  if (process.platform === 'win32') {
    return [
      ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
      path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'pnpm'),
    ];
  }
  return [
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
  ];
}

export function searchDirectories(name: string) {
  const home = homedir();
  const dirs = [
    ...(process.env.PATH ?? '')
      .split(path.delimiter)
      .map((dir) => (process.platform === 'win32' ? dir.trim().replace(/^"(.*)"$/u, '$1') : dir)),
    ...nvmBinDirectories(home),
    path.join(home, '.local', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    ...(name === 'opencode' ? [path.join(home, '.opencode', 'bin')] : []),
    ...(name === 'dsh' ? dshAppBinDirectories(home) : []),
    ...platformBinDirectories(home),
  ];
  return [...new Set(dirs.filter((dir) => path.isAbsolute(dir)))];
}
export async function binary(name: string, preservePath = false) {
  const windowsExtension = process.platform === 'win32' && /\.(exe|cmd)$/i.test(name);
  const dirs = searchDirectories(windowsExtension ? name.slice(0, -4) : name);
  const suffixes = process.platform === 'win32' && !windowsExtension ? ['.exe', '.cmd'] : [''];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(dir, name + suffix);
      if (await isFile(candidate)) return preservePath ? candidate : realpath(candidate);
    }
  }
  return undefined;
}

async function isFile(file: string) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function appPresent(name: string) {
  if (!/^[\p{L}0-9 _.-]{1,80}$/u.test(name)) return false;
  if (process.platform !== 'darwin') {
    // Electron 首次启动时创建用户数据目录。这里只用于推荐，安装后仍由插件检查进程和账号。
    const root =
      process.platform === 'win32'
        ? process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming')
        : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
    if (!path.isAbsolute(root)) return false;
    try {
      return (await stat(path.join(root, name))).isDirectory();
    } catch {
      return false;
    }
  }
  const roots = ['/Applications', path.join(homedir(), 'Applications')];
  return (
    await Promise.all(
      roots.map((dir) => isFile(path.join(dir, `${name}.app`, 'Contents', 'Info.plist'))),
    )
  ).some(Boolean);
}

async function dshPluginCommand(dataDir?: string): Promise<Command | undefined> {
  if (!dataDir) return undefined;
  const rel = path.join(
    'plugin-data',
    'local-minimax',
    'dsh',
    'runtime',
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'lib',
    'bin.js',
  );
  for (const root of [dataDir, path.join(dataDir, 'v2')]) {
    const entry = path.join(root, rel);
    if (await isFile(entry)) return nodeCommand(entry);
  }
  return undefined;
}

async function hasDetectedBinary(binaries: readonly string[]) {
  for (const name of binaries)
    if (/^[a-z][a-z0-9._-]*$/.test(name) && (await binary(name))) return true;
  return false;
}

async function detectedFallback(assistant: Assistant, app?: string, dataDir?: string) {
  if (assistant.harnessId === 'dsh' && (await dshPluginCommand(dataDir))) return true;
  const appName = app ?? (assistant.harnessId === 'dsh' ? 'DeepSeek Harness' : undefined);
  return appName ? appPresent(appName) : false;
}

/** 发现只查路径。插件未启用前不会启动第三方程序。 */
export async function detected(assistant: Assistant, dataDir?: string) {
  if ('builtin' in assistant) return !!(await localCommand(assistant));
  if (assistant.local) return isFile(assistant.local.command);
  const detection = assistant.manifest?.detection;
  if (!detection) return false;
  if (await hasDetectedBinary(detection.binaries)) return true;
  return detectedFallback(assistant, detection.app, dataDir);
}

export interface Command {
  file: string;
  args: string[];
  codexPath?: string;
  zcodeConfig?: string;
  workbuddy?: boolean;
  env?: Record<string, string>;
}
const nodeCommand = (script: string): Command => ({
  file: process.execPath,
  args: [script],
});

function resourceDirectories(id: 'zcode' | 'workbuddy') {
  if (process.platform === 'darwin') {
    const app = id === 'zcode' ? 'ZCode.app' : 'WorkBuddy.app';
    return ['/Applications', path.join(homedir(), 'Applications')].map((dir) =>
      path.join(dir, app, 'Contents', 'Resources'),
    );
  }
  if (id !== 'workbuddy') return [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
    return [
      path.join(local, 'Programs'),
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
    ]
      .filter((dir): dir is string => !!dir && path.isAbsolute(dir))
      .flatMap((dir) =>
        ['WorkBuddy', 'WorkBuddyAI'].map((app) => path.join(dir, app, 'resources')),
      );
  }
  return ['/opt/WorkBuddy', '/opt/workbuddy', '/usr/lib/workbuddy', '/usr/share/workbuddy'].map(
    (dir) => path.join(dir, 'resources'),
  );
}

async function bundledCommand(id: 'zcode' | 'workbuddy'): Promise<Command | undefined> {
  for (const resources of resourceDirectories(id)) {
    if (id === 'zcode') {
      const script = path.join(resources, 'glm', 'zcode.cjs');
      const config = path.join(resources, 'config', 'provider', 'zcode-builtin.json');
      if ((await isFile(script)) && (await isFile(config)))
        return { ...nodeCommand(script), zcodeConfig: config };
    } else {
      const script = path.join(resources, 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
      if (await isFile(script)) return { ...nodeCommand(script), workbuddy: true };
    }
  }
}

async function cliCommand(name: string): Promise<Command | undefined> {
  const file = await binary(name);
  return file ? commandForFile(file) : undefined;
}

async function isNodeShebang(file: string) {
  let handle;
  try {
    handle = await open(file, 'r');
    const buf = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buf, 0, 64, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    return /^#!\/usr\/bin\/env\s+node(?:\s|$)/u.test(head);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

export async function commandForFile(file: string): Promise<Command | undefined> {
  if (/\.cmd$/i.test(file)) return npmCommand(file);
  if (/\.[cm]?js$/i.test(file)) return nodeCommand(file);
  if (process.platform !== 'win32' && !path.extname(file) && (await isNodeShebang(file)))
    return nodeCommand(file);
  return { file, args: [] };
}

// npm 在 Windows 上提供 .cmd 入口。直接启动它指向的程序，任务和附件路径不经过 cmd.exe。
async function npmCommand(file: string): Promise<Command | undefined> {
  let shim: string;
  try {
    if ((await stat(file)).size > 64 * 1024) return;
    shim = await readFile(file, 'utf8');
  } catch {
    return;
  }
  const relative = /"%(?:~dp0|dp0%)\\([^"\r\n]+)"\s+%\*\s*$/im.exec(shim)?.[1];
  if (!relative || path.win32.isAbsolute(relative)) return;
  const entry = path.resolve(path.dirname(file), relative.replaceAll('\\', '/'));
  if (!(await isFile(entry))) return;
  if (/\.exe$/i.test(entry)) return { file: entry, args: [] };
  // OpenCode 的 Node 入口 bin/opencode 没有扩展名。
  if (!path.extname(entry) || /\.[cm]?js$/i.test(entry)) return nodeCommand(entry);
}

export async function localCommand(assistant: BuiltinAssistant): Promise<Command | undefined> {
  const id = assistant.harnessId;
  if (id === 'zcode' || id === 'workbuddy') {
    const bundled = await bundledCommand(id);
    if (bundled) return bundled;
  }
  // CodeBuddy CLI 和 WorkBuddy 可能绑定不同账号。只使用 WorkBuddy 自带的 CLI。
  if (id === 'workbuddy') return;
  const name = {
    zcode: 'zcode',
    'claude-code': 'claude',
    'grok-build': 'grok',
    opencode: 'opencode',
  }[id];
  const command = await cliCommand(name);
  if (!command) return;
  if (id === 'opencode') return { ...command, args: [...command.args, 'acp'] };
  return command;
}

export async function acpCommand(
  dataDir: string,
  assistant: Assistant,
): Promise<Command | undefined> {
  if ('builtin' in assistant) return localCommand(assistant);
  const config = assistant.manifest?.driver.preferred;
  if (!config) throw new HarnessError('unavailable');
  const artifact = config.artifact;
  if (artifact.kind === 'local_binary') {
    const cli =
      (await cliCommand(artifact.binary)) ??
      (artifact.binary === 'dsh' ? await dshPluginCommand(dataDir) : undefined);
    if (!cli) throw new HarnessError('cli_missing');
    return cli;
  }
  if (artifact.kind === 'bundled_adapter') throw new HarnessError('invalid_action');
  return packageCommand(driverDirectory(dataDir, assistant), artifact);
}

type Pinned = Extract<AcpSpec['artifact'], { kind: 'pinned_package' }>;
async function packageFile(dir: string, artifact: Pinned) {
  const entry = path.join(dir, artifact.binary);
  const local = artifact.archives[`${process.platform}-${process.arch}`] ?? artifact.archives.all;
  const managed = local && local.entry.endsWith('.exe') ? `${entry}.exe` : entry;
  const file = (await isFile(managed))
    ? managed
    : await binary(artifact.binary.replace(/\.mjs$/, ''));
  if (!file) return;
  return commandForFile(file);
}

async function packageCommand(dir: string, artifact: Pinned): Promise<Command | undefined> {
  const cliPath = artifact.cli ? await binary(artifact.cli) : undefined;
  if (artifact.cli && !cliPath) throw new HarnessError('cli_missing');
  const command = await packageFile(dir, artifact);
  if (!command) return;
  if (artifact.fileHash) {
    const script = command.args[0] ?? command.file;
    if (
      `sha256-${createHash('sha256')
        .update(await readFile(script))
        .digest('base64')}` !== artifact.fileHash
    )
      throw new HarnessError('driver_mismatch');
  } else {
    await checkVersion(command, artifact.version);
  }
  return { ...command, codexPath: cliPath };
}
export async function checkVersion(command: Command, version: string) {
  try {
    const { stdout } = await promisify(execFile)(command.file, [...command.args, '--version'], {
      env: driverEnvironment(command),
      windowsHide: true,
      timeout: 4500,
      maxBuffer: 64 * 1024,
    });
    if (stdout.trim().split(/\s+/).at(-1) === version) return;
  } catch {
    // 无法执行的文件也需要从插件锁定的版本重新安装。
  }
  throw new HarnessError('driver_mismatch');
}

const driverEnvNames = new Set([
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'LANG',
  'LC_ALL',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'CODEX_HOME',
  'DSH_HOME',
]);

export function driverEnvironment(command?: Command) {
  const env = filterHostEnvironment(process.env, driverEnvNames);
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const existing = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  env[pathKey] = [...new Set([...existing, ...searchDirectories('opencode')])].join(path.delimiter);
  if (command?.codexPath) env.CODEX_PATH = command.codexPath;
  if (command?.zcodeConfig) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = command.zcodeConfig;
  if (command?.workbuddy) {
    env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
    env.CODEBUDDY_CONFIG_DIR = env.WORKBUDDY_CONFIG_DIR = path.join(homedir(), '.workbuddy');
  }
  if (command?.env) Object.assign(env, command.env);
  if (!command || command.file === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function checkTask(spec: Assistant, prompt: string, requiresWorkdir = false) {
  const limit = 'builtin' in spec ? undefined : spec.manifest?.maxPromptBytes;
  if (
    (requiresWorkdir && !spec.capabilities.some((c) => c === 'workdir')) ||
    (limit && Buffer.byteLength(prompt) > limit)
  )
    throw new HarnessError('unsupported_capability', '该任务超出了助手的工作目录或消息长度限制。');
}

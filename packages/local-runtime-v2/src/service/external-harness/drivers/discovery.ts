import { access, constants, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { BunnyAcpCommand } from '@mavis/protocol/local';
import { HarnessError } from '../contracts.js';
import { binary, commandForFile, searchDirectories, type Command } from './catalog.js';

// 只预填本机已有的 ACP 入口。普通 CLI 需要适配器时只认适配器，扫描不下载或执行程序。
// 启动参数参考 https://agentclientprotocol.com/get-started/registry 和各 CLI 的 ACP 文档。
const presets = new Map<string, [string, string[]]>([
  ['agy', ['Antigravity', ['acp']]],
  ['antigravity', ['Antigravity', ['acp', '--process-per-session']]],
  ['claude-agent-acp', ['Claude Code', []]],
  ['claude-code-acp', ['Claude Code', []]],
  ['cline', ['Cline', ['--acp']]],
  ['code-acp', ['MiniMax Code', ['acp']]],
  ['codebuddy', ['CodeBuddy', ['--acp']]],
  ['codebuddy-code', ['CodeBuddy', ['--acp']]],
  ['codex-acp', ['Codex', []]],
  ['cursor-agent', ['Cursor', ['acp']]],
  ['gemini', ['Gemini CLI', ['--acp']]],
  ['grok', ['Grok Build', ['agent', 'stdio']]],
  ['hermes-acp', ['Hermes', []]],
  ['kilo', ['Kilo Code', ['acp']]],
  ['kilocode', ['Kilo Code', ['acp']]],
  ['kimi', ['Kimi', ['acp']]],
  ['kiro-cli', ['Kiro', ['acp']]],
  ['kiro-cli-chat', ['Kiro', ['acp']]],
  ['mcode', ['MiniMax Code', ['acp']]],
  ['omp', ['Oh My Pi', ['acp']]],
  ['omp-acp', ['Oh My Pi', []]],
  ['openclaw', ['OpenClaw', ['acp']]],
  ['opencode', ['OpenCode', ['acp']]],
  ['qoder', ['Qoder', ['--acp']]],
  ['qodercli', ['Qoder', ['--acp']]],
  ['qwen', ['Qwen Code', ['--acp']]],
  ['traecli', ['TRAE', ['acp', 'serve']]],
]);

async function executable(file: string) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidate(file: string) {
  if (process.platform !== 'win32') return file;
  return file.toLowerCase().match(/^(.+)\.(exe|cmd)$/)?.[1];
}

async function commandFiles(dir: string) {
  if (!path.isAbsolute(dir) || dir.split(path.sep).includes('node_modules')) return [];
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

function acpDirectories() {
  const dirs = [...searchDirectories('opencode'), ...searchDirectories('dsh')];
  return new Set(dirs);
}

// 只枚举 PATH 和用户工具目录的直接子项。扫描不执行 --help、安装包或项目配置中的命令。
export async function scanAcp() {
  const found = new Map<string, BunnyAcpCommand>();
  for (const dir of acpDirectories()) {
    for (const file of await commandFiles(dir)) {
      const name = candidate(file);
      if (!name) continue;
      const preset = presets.get(name);
      if (!preset && !/^[a-z0-9][a-z0-9._-]*[-_]acp$/i.test(name)) continue;
      const [label, args] = preset ?? [name, []];
      const command = path.join(dir, file);
      const key = process.platform === 'win32' ? command.toLowerCase() : command;
      if (found.has(key) || !(await executable(command))) continue;
      found.set(key, { name: label, command, args: [...args] });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function resolveAcp(command: string) {
  let file: string | undefined;
  if (path.isAbsolute(command)) {
    file = command;
  } else if (/^[a-z0-9_][a-z0-9._+-]*$/i.test(command)) {
    file = await binary(command, true);
  }
  if (!file || !(await executable(file))) throw new HarnessError('cli_missing');
  return file;
}

export async function localLaunch(
  config: BunnyAcpCommand,
  env: Record<string, string>,
): Promise<Command> {
  const cli = await commandForFile(config.command);
  if (!cli) throw new HarnessError('cli_missing');
  return { ...cli, args: [...cli.args, ...config.args], env };
}

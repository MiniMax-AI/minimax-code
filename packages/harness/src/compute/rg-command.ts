/**
 * 在 compute 内跑 ripgrep：argv 逐个 shell-quote 拼成命令字符串交给 `process.exec`，
 * 不在 harness 主机上 spawn rg（cloud-sandbox 的文件只存在于 ComputePod）。
 *
 * 非流式 Compute（streamingOutput = false）执行带行正则上限的搜索（如 glob）时，
 * 若沙箱内存在 node，则在沙箱本地仅做「行正则匹配 + 计数/字节截断」提前终止 rg；
 * 保留目录排除通过负向 `--iglob=!/<rel>/**` 交给 rg（宿主侧仍保留 guard.isReserved 兜底），
 * 既不破坏 .gitignore 语义，也消除沙箱脚本与宿主侧的路径解析重复。
 */
import { shellQuote } from '@mavis/agent-tools/shell-quote';

/** rg 在 compute 内的默认超时，对齐 v1 云端 sandbox-rg-runner。 */
export const RG_TIMEOUT_MS = 30_000;

export const RG_STREAM_CFG_ENV = 'MAVIS_RG_STREAM_CFG';
const RG_WIN32_ARGS_ENV = 'MAVIS_RG_WIN32_ARGS';

export interface RgStreamFilterConfig {
  readonly args: readonly string[];
  readonly reSrc: string;
  readonly reFlags: string;
  readonly maxLines: number | null;
  readonly maxBytes: number;
}

/** 与桌面 runRg 及沙箱流式脚本共用的行归一化：去掉末尾 CR，反斜杠转为正斜杠。 */
export function normalizeRgMatchLine(line: string): string {
  return line.replace(/\r$/, '').replaceAll('\\', '/');
}

/** 剥离 g/y 等有状态正则标志，保证逐行 test 结果与调用次序无关。 */
export function statelessRegex(regex: RegExp): RegExp {
  const flags = regex.flags.replace(/[gy]/g, '');
  return flags === regex.flags ? regex : new RegExp(regex.source, flags);
}

const STREAM_RG_NODE_SCRIPT = [
  'const LF = String.fromCharCode(10), CR = String.fromCharCode(13), BS = String.fromCharCode(92);',
  'const fail = (e) => { process.stderr.write(String(e && e.stack ? e.stack : e) + LF); process.exit(2); };',
  'process.on("uncaughtException", fail);',
  'try {',
  'const { spawn } = require("node:child_process");',
  'const { StringDecoder } = require("node:string_decoder");',
  `const cfg = JSON.parse(process.env.${RG_STREAM_CFG_ENV} || "{}");`,
  'const env = { ...process.env };',
  `delete env.${RG_STREAM_CFG_ENV};`,
  'const re = cfg.reSrc ? new RegExp(cfg.reSrc, String(cfg.reFlags || "").replace(/[gy]/g, "")) : null;',
  'const child = spawn("rg", cfg.args || [], { stdio: ["ignore", "pipe", "inherit"], env });',
  'const decoder = new StringDecoder("utf8");',
  'let rem = "", lines = 0, bytes = 0, capped = false, killTimer = null;',
  'const stopChild = () => {',
  '  if (capped) return;',
  '  capped = true;',
  '  child.stdout.destroy();',
  '  child.kill("SIGTERM");',
  '  killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 200);',
  '  killTimer.unref();',
  '};',
  'const norm = (l) => (l.endsWith(CR) ? l.slice(0, -1) : l).split(BS).join("/");',
  'const onLine = (l) => {',
  '  if (capped) return;',
  '  if (re && !re.test(norm(l))) return;',
  '  const out = l + LF;',
  '  const nb = Buffer.byteLength(out, "utf8");',
  '  process.stdout.write(out);',
  '  bytes += nb;',
  '  lines += 1;',
  '  if (bytes > cfg.maxBytes || (cfg.maxLines !== null && lines >= cfg.maxLines)) stopChild();',
  '};',
  'child.on("error", (e) => {',
  '  if (killTimer) clearTimeout(killTimer);',
  '  process.stderr.write(String(e && e.message ? e.message : e) + LF);',
  '  process.exitCode = 127;',
  '});',
  'child.stdout.on("data", (chunk) => {',
  '  if (capped) return;',
  '  const parts = (rem + decoder.write(chunk)).split(LF);',
  '  rem = parts.pop() || "";',
  '  for (const l of parts) { onLine(l); if (capped) break; }',
  '});',
  'child.on("close", (code, signal) => {',
  '  if (killTimer) clearTimeout(killTimer);',
  '  if (!capped) {',
  '    const tail = rem + decoder.end();',
  '    if (tail) onLine(tail);',
  '  }',
  '  if (capped) {',
  '    process.exitCode = 0;',
  '  } else if (code === null) {',
  '    process.stderr.write("ripgrep terminated by signal " + (signal || "unknown") + LF);',
  '    process.exitCode = 137;',
  '  } else {',
  '    process.exitCode = code;',
  '  }',
  '});',
  '} catch (e) { fail(e); }',
].join('\n');

export function rgCommand(args: readonly string[]): string {
  return ['rg', ...args].map(shellQuote).join(' ');
}

/**
 * Win32 CRT / CommandLineToArgvW 参数编码，供 ProcessStartInfo.Arguments（UseShellExecute = false）
 * 直接传给 CreateProcessW，彻底绕过 PowerShell 5.1/7 的词法解析、引号剥离与 `--` 吞噬。
 */
function quoteWin32ArgvToken(arg: string): string {
  if (arg.length > 0 && !/[\s"]/u.test(arg)) {
    return arg;
  }
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += `${'\\'.repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
    } else {
      out += `${'\\'.repeat(backslashes)}${ch}`;
      backslashes = 0;
    }
  }
  out += `${'\\'.repeat(backslashes * 2)}"`;
  return out;
}

const POWERSHELL_RG_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  `$rgArgs = [string]$env:${RG_WIN32_ARGS_ENV}`,
  `Remove-Item Env:${RG_WIN32_ARGS_ENV} -ErrorAction SilentlyContinue`,
  '$rgCmd = Get-Command rg -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1',
  'if (-not $rgCmd) { [Console]::Error.WriteLine("ripgrep (rg) is not installed or not in PATH"); exit 127 }',
  '$psi = New-Object System.Diagnostics.ProcessStartInfo($rgCmd.Source, $rgArgs)',
  '$psi.WorkingDirectory = (Get-Location).ProviderPath',
  '$psi.UseShellExecute = $false',
  '$psi.RedirectStandardOutput = $true',
  '$psi.RedirectStandardError = $true',
  '$psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$p = [System.Diagnostics.Process]::Start($psi)',
  '$errTask = $p.StandardError.ReadToEndAsync()',
  '$outStream = [Console]::OpenStandardOutput()',
  '$p.StandardOutput.BaseStream.CopyTo($outStream)',
  '$outStream.Flush()',
  '$p.WaitForExit()',
  '$errText = $errTask.GetAwaiter().GetResult()',
  'if ($errText) { [Console]::Error.Write($errText) }',
  'exit $p.ExitCode',
].join('; ');

export function powershellRgInvocation(args: readonly string[]): {
  readonly command: string;
  readonly env: Record<string, string>;
} {
  return {
    command: POWERSHELL_RG_COMMAND,
    env: {
      [RG_WIN32_ARGS_ENV]: args.map(quoteWin32ArgvToken).join(' '),
    },
  };
}

export function streamingRgCommand(args: readonly string[]): string {
  const fallback = rgCommand(args);
  const nodeCheck =
    "NODE_OPTIONS= node -e 'process.exit(parseInt(process.versions.node,10)>=16?0:1)' >/dev/null 2>&1";
  return `if command -v node >/dev/null 2>&1 && ${nodeCheck}; then NODE_OPTIONS= exec node -e ${shellQuote(STREAM_RG_NODE_SCRIPT)}; else exec ${fallback}; fi`;
}

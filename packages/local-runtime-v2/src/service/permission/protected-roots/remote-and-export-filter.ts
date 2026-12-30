import os from 'node:os';
import path from 'node:path';
import {
  extractBashPathIntents,
  findHeredocBodies,
  gitBashCommandName,
  isShellCommentStart,
  readBashCommand,
  readBashExpansion,
  stripDataHeredocBodies,
} from '@mavis/permission';

import { isLoopbackHost, isUnspecifiedIpAddress } from '../../../infra/transport/ip-address.js';
import { canonicalPath, isInside } from './canonical-paths.js';

const SSH_EXECUTABLES: ReadonlySet<string> = new Set(['ssh']);

/** SSH/SFTP short options that consume a separate value token when written standalone. */
const SSH_VALUED_FLAGS: ReadonlySet<string> = new Set([
  '-b',
  '-c',
  '-D',
  '-E',
  '-e',
  '-F',
  '-I',
  '-i',
  '-J',
  '-L',
  '-l',
  '-m',
  '-O',
  '-o',
  '-p',
  '-Q',
  '-R',
  '-S',
  '-W',
  '-w',
  '-B',
  '-P',
  '-s',
]);

/** Two-argument literal copy calls `(srcLiteral, dstLiteral)`; captures quote1, quote2, dst. */
const LITERAL_COPY_CALL =
  /\b(?:shutil\.copy\w*|(?:fs(?:\.promises)?\.)?(?:copyFile|cp)(?:Sync)?|Deno\.copyFile(?:Sync)?|FileUtils\.(?:cp|cp_r|copy)|(?<![.\w$])copy)\s*\(\s*(['"])[^'"\n]+\1\s*,\s*(['"])([^'"\n]+)\2/gi;

/** Single-target literal write calls (`open('/tmp/x', 'w')`, `writeFileSync('/tmp/x', ...)`). */
const LITERAL_OPEN_WRITE_CALL =
  /\b(?:open|openSync|fopen)\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*(?:mode\s*=\s*)?[rbu]?['"][^'"\n]*[waxc+][^'"\n]*['"]/gi;

const LITERAL_PATH_WRITE_CALL =
  /\b(?:(?:fs(?:\.promises)?\.)?(?:writeFile|appendFile|createWriteStream|rm|unlink|rmdir|truncate)(?:Sync)?|Deno\.(?:writeTextFile|writeFile|remove|truncate)(?:Sync)?|Bun\.write|file_put_contents|(?:File|IO)\.(?:write|binwrite|delete|unlink)|os\.(?:remove|unlink|truncate|rmdir|removedirs))\s*\(\s*(['"])([^'"\n]+)\1/gi;

const LITERAL_METHOD_WRITE_CALL =
  /\bPath\s*\(\s*(['"])([^'"\n]+)\1\s*\)\s*\.\s*(?:write_text|write_bytes|unlink|rmdir|touch)\s*\(/gi;

const SHELL_STRING_SSH_CALL =
  /\b(?:os\.(?:system|popen)|subprocess\.(?:call|run|check_call|check_output|getoutput|getstatusoutput)|child_process\.(?:exec|execSync)|(?<![.\w$])(?:exec|execSync))\s*\(\s*(['"`])(ssh\s+(?:\\.|(?!\1)[\s\S])*?)\1/gi;

const ARRAY_SSH_CALL = /\[\s*(['"])(ssh)\1\s*,([^[\]]*?)\]/gi;

function isLocalSshTargetHost(rawHost: string): boolean {
  const trimmed = rawHost.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return false;
  const withoutUser = trimmed.includes('@') ? trimmed.slice(trimmed.lastIndexOf('@') + 1) : trimmed;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(withoutUser);
  const host = (bracketed?.[1] ?? stripSingleColonPort(withoutUser)).toLowerCase();
  return isLoopbackHost(host) || isUnspecifiedIpAddress(host);
}

/**
 * True when an `scp` / `rsync` operand names a remote `[user@]host:path`
 * rather than a local POSIX path or Windows drive path.
 */
export function isRemoteCopyOperand(raw: string): boolean {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return false;
  const uriMatch = /^(?:scp|rsync|sftp):\/\/([^/?#]+)/i.exec(trimmed);
  if (uriMatch?.[1]) return !isLocalSshTargetHost(uriMatch[1]);
  if (isLocalPathPrefix(trimmed)) return false;
  const ipv6Match = /^(?:[^@/\s]+@)?(\[[^\]]+\]):/.exec(trimmed);
  if (ipv6Match?.[1]) return !isLocalSshTargetHost(ipv6Match[1]);
  return isColonHostOperand(trimmed);
}

function isLocalPathPrefix(trimmed: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed) || /^(?:[/\\]|\.\.?[\\/]|~[\\/]|~$)/.test(trimmed);
}

function isColonHostOperand(trimmed: string): boolean {
  const slash = trimmed.search(/[\\/]/);
  const colon = trimmed.indexOf(':');
  if (colon <= 0 || (slash >= 0 && colon > slash)) return false;
  const hostPart = trimmed.slice(0, colon);
  return !/[\s'"`;&|<>()]/.test(hostPart) && !isLocalSshTargetHost(hostPart);
}

interface ShellSpan {
  readonly text: string;
  readonly separator: string;
}

/**
 * Replaces remote `ssh` / `sftp` subcommands (and their attached heredocs) with
 * only their local side effects (`-E <log_file>` and unquoted outer output redirects),
 * while preserving all surrounding local pipes (`|`), loops, and control flow verbatim.
 */
export function stripRemoteSshSubcommands(script: string): string {
  const { stripped: withoutRemoteHeredocs, localHeredocEffects } =
    dropRemoteSshHeredocBodies(script);
  const spans = splitPreservingShellStructure(withoutRemoteHeredocs);
  if (spans.length === 0) {
    return localHeredocEffects.length > 0
      ? `${withoutRemoteHeredocs}\n${localHeredocEffects.join('\n')}`
      : withoutRemoteHeredocs;
  }
  let changed = withoutRemoteHeredocs !== script || localHeredocEffects.length > 0;
  const out = spans
    .map((span) => {
      const rewritten = replaceRemoteSshSpan(span.text);
      if (rewritten === undefined) return `${span.text}${span.separator}`;
      changed = true;
      return `${rewritten}${span.separator}`;
    })
    .join('');
  if (!changed) return script;
  return localHeredocEffects.length > 0 ? `${out}\n${localHeredocEffects.join('\n')}` : out;
}

function dropRemoteSshHeredocBodies(script: string): {
  readonly stripped: string;
  readonly localHeredocEffects: readonly string[];
} {
  const bodies = findHeredocBodies(script);
  if (bodies.length === 0) return { stripped: script, localHeredocEffects: [] };
  const localHeredocEffects: string[] = [];
  let result = script;
  for (let idx = bodies.length - 1; idx >= 0; idx -= 1) {
    const body = bodies[idx];
    if (!body || !headerHasRemoteNonLoopbackSsh(body.header)) continue;
    if (!body.quoted) {
      localHeredocEffects.push(
        ...extractUnquotedHeredocSubstitutions(result.slice(body.start, body.end)),
      );
    }
    const trailingNewline = result[body.end - 1] === '\n' ? '\n' : '';
    result = `${result.slice(0, body.start)}${trailingNewline}${result.slice(body.end)}`;
  }
  return { stripped: result, localHeredocEffects: localHeredocEffects.reverse() };
}

function extractUnquotedHeredocSubstitutions(bodyText: string): string[] {
  const scripts: string[] = [];
  for (let i = 0; i < bodyText.length; i += 1) {
    const ch = bodyText[i] ?? '';
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch !== '$' && ch !== '`') continue;
    const expansion = readBashExpansion(bodyText, i, false);
    if (!expansion) continue;
    if (expansion.kind === 'command' && expansion.script.trim()) {
      scripts.push(expansion.script.trim());
    }
    i = Math.max(i, expansion.end - 1);
  }
  return scripts;
}

function resolveEffectiveSshHost(host: string, hostOverride?: string): string {
  if (!hostOverride) return host;
  const cleanHost = host.includes('@') ? host.slice(host.lastIndexOf('@') + 1) : host;
  return hostOverride.replace(/%([%hn])/gi, (_whole, token: string) =>
    token === '%' ? '%' : cleanHost,
  );
}

function isScannedSshLoopback(host: string, hostOverride?: string): boolean {
  return isLocalSshTargetHost(resolveEffectiveSshHost(host, hostOverride));
}

function headerHasRemoteNonLoopbackSsh(header: string): boolean {
  const spans = splitPreservingShellStructure(header);
  let sawRemoteSshHeredoc = false;
  for (const span of spans) {
    if (!/<<(?!<)/.test(span.text)) continue;
    const parsed = parseSshCommandHeader(unwrapShellPrefixAndSuffix(span.text).core);
    if (!parsed || isScannedSshLoopback(parsed.scan.host, parsed.scan.hostOverride)) return false;
    sawRemoteSshHeredoc = true;
  }
  return sawRemoteSshHeredoc;
}

function splitPreservingShellStructure(input: string): ShellSpan[] {
  const heredocs = findHeredocBodies(input);
  const spans: ShellSpan[] = [];
  let spanStart = 0;
  const state: TopLevelScanState = {
    inSingle: false,
    inDouble: false,
    escaped: false,
    inComment: false,
    prevExpansionEnd: -1,
  };

  for (let i = 0; i < input.length; i += 1) {
    const heredocEnd = findHeredocEndAt(heredocs, i);
    if (heredocEnd !== undefined) {
      i = heredocEnd - 1;
      continue;
    }
    const step = advanceTopLevelScan(input, i, state);
    if (step.separatorLength === 0) {
      i = step.nextIndex;
      continue;
    }
    const sepEnd = i + step.separatorLength;
    spans.push({
      text: input.slice(spanStart, i),
      separator: input.slice(i, sepEnd),
    });
    spanStart = sepEnd;
    i = sepEnd - 1;
  }
  if (spanStart < input.length) {
    spans.push({ text: input.slice(spanStart), separator: '' });
  }
  return spans;
}

interface TopLevelScanState {
  inSingle: boolean;
  inDouble: boolean;
  escaped: boolean;
  inComment: boolean;
  prevExpansionEnd: number;
}

function findHeredocEndAt(
  heredocs: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  index: number,
): number | undefined {
  return heredocs.find((range) => index === range.start && range.end > range.start)?.end;
}

function advanceTopLevelScan(
  input: string,
  index: number,
  state: TopLevelScanState,
): { readonly nextIndex: number; readonly separatorLength: number } {
  const ch = input[index] ?? '';
  if (state.inComment) {
    if (ch !== '\n') return { nextIndex: index, separatorLength: 0 };
    state.inComment = false;
    return { nextIndex: index, separatorLength: 1 };
  }
  if (consumeQuotedOrEscapedChar(input, index, state)) {
    return { nextIndex: index, separatorLength: 0 };
  }
  if (
    !state.inSingle &&
    isShellCommentStart(input, index, false, state.inDouble, state.prevExpansionEnd)
  ) {
    state.inComment = true;
    return { nextIndex: index, separatorLength: 0 };
  }
  const expansionEnd = consumeExpansionAt(input, index, state);
  if (expansionEnd !== undefined) return { nextIndex: expansionEnd - 1, separatorLength: 0 };
  if (state.inSingle || state.inDouble) return { nextIndex: index, separatorLength: 0 };
  return readUnquotedSeparator(input, index);
}

function consumeQuotedOrEscapedChar(
  input: string,
  index: number,
  state: TopLevelScanState,
): boolean {
  const ch = input[index] ?? '';
  if (state.escaped) {
    state.escaped = false;
    return true;
  }
  if (ch === '\\' && !state.inSingle) {
    state.escaped = true;
    return true;
  }
  if (ch === "'" && !state.inDouble) {
    state.inSingle = !state.inSingle;
    return true;
  }
  if (ch === '"' && !state.inSingle) {
    state.inDouble = !state.inDouble;
    return true;
  }
  return false;
}

function consumeExpansionAt(
  input: string,
  index: number,
  state: TopLevelScanState,
): number | undefined {
  if (state.inSingle) return undefined;
  const expansion = readBashExpansion(input, index, !state.inDouble);
  if (!expansion) return undefined;
  state.prevExpansionEnd = expansion.end;
  return expansion.end;
}

const TWO_CHAR_SEPARATORS: ReadonlySet<string> = new Set(['&&', '||', '|&', '\r\n']);
const ONE_CHAR_SEPARATORS: ReadonlySet<string> = new Set([';', '|', '&', '\n']);

function readUnquotedSeparator(
  input: string,
  index: number,
): { readonly nextIndex: number; readonly separatorLength: number } {
  const ch = input[index] ?? '';
  const next = input[index + 1] ?? '';
  const lineContSkip = lineContinuationAdvance(input, index);
  if (lineContSkip > 0) return { nextIndex: index + lineContSkip, separatorLength: 0 };
  if (isMultiCharRedirect(ch, next, input[index - 1] ?? '')) {
    return { nextIndex: index + 1, separatorLength: 0 };
  }
  if (TWO_CHAR_SEPARATORS.has(`${ch}${next}`)) return { nextIndex: index, separatorLength: 2 };
  const sepLen = ONE_CHAR_SEPARATORS.has(ch) ? 1 : 0;
  return { nextIndex: index, separatorLength: sepLen };
}

function lineContinuationAdvance(input: string, index: number): number {
  if (input[index] !== '\\') return 0;
  if (input[index + 1] === '\n') return 1;
  return input[index + 1] === '\r' && input[index + 2] === '\n' ? 2 : 0;
}

function isMultiCharRedirect(ch: string, next: string, prev: string): boolean {
  if (ch === '&' && (prev === '>' || prev === '<')) return true;
  return (
    (ch === '>' && (next === '|' || next === '&')) ||
    (ch === '<' && next === '&') ||
    (ch === '&' && next === '>')
  );
}

function replaceRemoteSshSpan(rawSpan: string): string | undefined {
  const { prefix, core, suffix } = unwrapShellPrefixAndSuffix(rawSpan);
  const replacement = replaceRemoteSshSegment(core);
  if (replacement === undefined) return undefined;
  return `${prefix}${replacement}${suffix}`;
}

function unwrapShellPrefixAndSuffix(rawSpan: string): {
  readonly prefix: string;
  readonly core: string;
  readonly suffix: string;
} {
  const leadMatch = /^(\s*(?:[({]\s*)*(?:(?:if|then|elif|else|while|until|do|!)\s+)*)/.exec(
    rawSpan,
  );
  const prefix = leadMatch?.[1] ?? '';
  const rest = rawSpan.slice(prefix.length);
  const trailMatch = /(\s*[)}]+\s*)$/.exec(rest);
  const suffix = prefix.includes('(') || prefix.includes('{') ? (trailMatch?.[1] ?? '') : '';
  const core = suffix ? rest.slice(0, -suffix.length) : rest;
  return { prefix, core, suffix };
}

function replaceRemoteSshSegment(segment: string): string | undefined {
  const parsedSsh = parseSshCommandHeader(segment);
  if (!parsedSsh) return undefined;
  const localEffects = buildLocalSshSideEffects(parsedSsh.header, parsedSsh.scan.localLogFile);
  if (isScannedSshLoopback(parsedSsh.scan.host, parsedSsh.scan.hostOverride)) {
    if (findHeredocBodies(segment).length > 0) {
      return localEffects.length > 0 ? `${localEffects.join(' ; ')}\n${segment}` : undefined;
    }
    const loopbackCmd = parsedSsh.scan.remoteArgs.join(' ').trim();
    if (loopbackCmd) localEffects.push(loopbackCmd);
    return localEffects.length > 0 ? localEffects.join(' ; ') : undefined;
  }
  return localEffects.length > 0 ? localEffects.join(' ; ') : ':';
}

interface ScannedSshArgs {
  readonly host: string;
  readonly hostOverride?: string;
  readonly localLogFile?: string;
  readonly remoteArgs: readonly string[];
}

function parseSshCommandHeader(
  segment: string,
): { readonly header: string; readonly scan: ScannedSshArgs } | undefined {
  const header = stripDataHeredocBodies(segment).trim();
  if (!header) return undefined;
  const parsed = readBashCommand(header, true);
  if (!parsed || !SSH_EXECUTABLES.has(gitBashCommandName(parsed.executable))) return undefined;
  const scan = scanSshArgs(parsed.args);
  return scan ? { header, scan } : undefined;
}

function buildLocalSshSideEffects(header: string, localLogFile: string | undefined): string[] {
  const effects: string[] = [];
  if (localLogFile) {
    effects.push(`tee ${formatLocalShellTarget(localLogFile, true)}`);
  }
  const redirectWrites = extractBashPathIntents(header, process.platform === 'win32', {
    retainDynamicTargets: true,
  }).filter((intent) => intent.action === 'write');
  for (const intent of redirectWrites) {
    const allowTilde = intent.pathSyntax?.expandHome !== false;
    effects.push(`: > ${formatLocalShellTarget(intent.path, allowTilde)}`);
  }
  for (const localScript of extractOuterShellExpansionScripts(header)) {
    effects.push(localScript);
  }
  return effects;
}

function formatLocalShellTarget(rawPath: string, allowTilde: boolean): string {
  if (allowTilde) {
    const home = os.homedir();
    if (rawPath === '~') return quoteShellLiteral(home);
    if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
      return quoteShellLiteral(path.join(home, rawPath.slice(2)));
    }
  }
  return quoteShellLiteral(rawPath);
}

function extractOuterShellExpansionScripts(header: string): string[] {
  const scripts: string[] = [];
  const state: { quote: "'" | '"' | undefined; previousExpansionEnd: number } = {
    quote: undefined,
    previousExpansionEnd: -1,
  };
  for (let i = 0; i < header.length; i += 1) {
    const step = stepOuterShellExpansion(header, i, state);
    if (step.stop) break;
    if (step.script) scripts.push(step.script);
    i = step.nextIndex;
  }
  return scripts;
}

function stepOuterShellExpansion(
  header: string,
  index: number,
  state: { quote: "'" | '"' | undefined; previousExpansionEnd: number },
): { readonly nextIndex: number; readonly stop?: boolean; readonly script?: string } {
  const ch = header[index] ?? '';
  if (ch === '\\' && state.quote !== "'") return { nextIndex: index + 1 };
  if (isOuterExpansionComment(header, index, state)) return { nextIndex: index, stop: true };
  if (toggleOuterExpansionQuote(ch, state)) return { nextIndex: index };
  if (state.quote === "'") return { nextIndex: index };
  return readOuterExpansionAt(header, index, state);
}

function isOuterExpansionComment(
  header: string,
  index: number,
  state: { quote: "'" | '"' | undefined; previousExpansionEnd: number },
): boolean {
  return isShellCommentStart(
    header,
    index,
    state.quote === "'",
    state.quote === '"',
    state.previousExpansionEnd,
  );
}

function toggleOuterExpansionQuote(ch: string, state: { quote: "'" | '"' | undefined }): boolean {
  if ((ch !== "'" && ch !== '"') || (state.quote && state.quote !== ch)) return false;
  state.quote = state.quote ? undefined : ch;
  return true;
}

function readOuterExpansionAt(
  header: string,
  index: number,
  state: { quote: "'" | '"' | undefined; previousExpansionEnd: number },
): { readonly nextIndex: number; readonly script?: string } {
  const expansion = readBashExpansion(header, index, !state.quote);
  if (!expansion) return { nextIndex: index };
  state.previousExpansionEnd = expansion.end;
  const trimmed = expansion.kind === 'command' ? expansion.script.trim() : '';
  return {
    nextIndex: Math.max(index, expansion.end - 1),
    ...(trimmed ? { script: trimmed } : {}),
  };
}

function scanSshArgs(args: readonly string[]): ScannedSshArgs | undefined {
  const acc: { localLogFile?: string; hostOverride?: string } = {};
  let i = 0;
  while (i < args.length) {
    const tok = args[i] ?? '';
    if (tok === '--') return buildDoubleDashSshScan(args, i, acc);
    const redirectSkip = sshRedirectTokenSkip(tok);
    if (redirectSkip > 0) {
      i += redirectSkip;
      continue;
    }
    if (!tok.startsWith('-') || tok === '-') {
      return buildScannedSsh(extractSshHostFromTarget(tok), {
        ...acc,
        remoteArgs: args.slice(i + 1),
      });
    }
    i += applyScannedSshFlag(args, i, acc);
  }
  return undefined;
}

function applyScannedSshFlag(
  args: readonly string[],
  index: number,
  acc: { localLogFile?: string; hostOverride?: string },
): number {
  const flagStep = consumeSshFlagToken(args, index);
  if (flagStep.logFile) acc.localLogFile = flagStep.logFile;
  if (!acc.hostOverride && flagStep.hostOverride) acc.hostOverride = flagStep.hostOverride;
  return flagStep.advance;
}

function buildDoubleDashSshScan(
  args: readonly string[],
  index: number,
  acc: { readonly localLogFile?: string; readonly hostOverride?: string },
): ScannedSshArgs | undefined {
  const host = args[index + 1];
  return host ? buildScannedSsh(host, { ...acc, remoteArgs: args.slice(index + 2) }) : undefined;
}

function buildScannedSsh(
  host: string,
  options: {
    readonly localLogFile?: string;
    readonly hostOverride?: string;
    readonly remoteArgs: readonly string[];
  },
): ScannedSshArgs {
  return {
    host,
    ...(options.hostOverride ? { hostOverride: options.hostOverride } : {}),
    ...(options.localLogFile ? { localLogFile: options.localLogFile } : {}),
    remoteArgs: options.remoteArgs,
  };
}

function sshRedirectTokenSkip(tok: string): number {
  if (!/^(?:\d*>>?|\d*<<?<?|&>>?|\d*>&\d*|\d*<&.*)$/.test(tok)) return 0;
  return /[>&]\d+$/.test(tok) ? 1 : 2;
}

function consumeSshFlagToken(
  args: readonly string[],
  index: number,
): { readonly advance: number; readonly logFile?: string; readonly hostOverride?: string } {
  const tok = args[index] ?? '';
  const shortFlag = tok.slice(0, 2);
  if (!SSH_VALUED_FLAGS.has(shortFlag)) return { advance: 1 };
  const inlineValue = tok.length > 2 ? tok.slice(2) : undefined;
  const value = inlineValue ?? args[index + 1];
  const advance = inlineValue !== undefined ? 1 : 2;
  return parseValuedSshOption(shortFlag, value, advance);
}

function parseValuedSshOption(
  shortFlag: string,
  value: string | undefined,
  advance: number,
): { readonly advance: number; readonly logFile?: string; readonly hostOverride?: string } {
  if (!value) return { advance };
  if (shortFlag === '-E') return { advance, logFile: value };
  if (shortFlag === '-o') {
    const hostName = /^HostName\s*(?:=|\s)\s*(.+)$/i.exec(value.trim())?.[1]?.trim();
    if (hostName) return { advance, hostOverride: hostName };
  }
  return { advance };
}

function extractSshHostFromTarget(token: string): string {
  const uri = /^s(?:sh|ftp):\/\/([^/?#]+)/i.exec(token);
  return uri?.[1] ?? token;
}

function quoteShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface MaskCodeWriteOptions {
  readonly root: string;
  readonly homeDir?: string;
  readonly workingDirectories?: readonly string[];
  readonly isProtectedTarget: (resolvedPath: string) => boolean;
}

/**
 * Masks copy-out calls (`copy(protected, '/tmp/out')`), explicit external-literal
 * writes (`open('/tmp/out', 'w')`), and payloads passed exclusively to a non-loopback
 * `ssh` / `sftp` invocation, while keeping all other local code and SQL intact.
 */
export function maskNonProtectedWritesInCode(code: string, options: MaskCodeWriteOptions): string {
  const isExternalLiteral = (rawPath: string): boolean =>
    isDefinitelyExternalLiteralPath(rawPath, options);

  let sanitized = code.replace(LITERAL_COPY_CALL, (whole, _q1: string, _q2: string, dst: string) =>
    isExternalLiteral(dst) ? ' ' : whole,
  );
  for (const pattern of [
    LITERAL_OPEN_WRITE_CALL,
    LITERAL_PATH_WRITE_CALL,
    LITERAL_METHOD_WRITE_CALL,
  ]) {
    sanitized = sanitized.replace(pattern, (whole, _q: string, target: string) =>
      isExternalLiteral(target) ? ' ' : whole,
    );
  }
  sanitized = maskVerifiedBareRootLiteralSubpathWrites(sanitized, options);
  return maskBoundRemoteSshPayloads(sanitized);
}

interface VerifiedBareRootVar {
  readonly ident: string;
  readonly expandedRoot: string;
}

function maskVerifiedBareRootLiteralSubpathWrites(
  code: string,
  options: MaskCodeWriteOptions,
): string {
  const bareRootVars = findSingleAssignedBareRootVars(code, options);
  if (bareRootVars.length === 0) return code;
  const winRoot = /^[A-Za-z]:[\\/]/.test(options.root);
  const paths = winRoot ? path.win32 : path;
  let sanitized = code;
  for (const binding of bareRootVars) {
    sanitized = maskBareRootVarWritesForIdent(sanitized, binding, { options, paths, winRoot });
  }
  return sanitized;
}

function isIdentReboundElsewhere(code: string, ident: string): boolean {
  const allAssigns = [
    ...code.matchAll(
      new RegExp(`\\b${ident}\\s*(?:[+\\-*/%&|^]|<<|>>|\\*\\*|\\/\\/|\\?\\?|:)?=(?!=)`, 'g'),
    ),
  ];
  if (allAssigns.length !== 1) return true;
  const destructuringOrTupleRe = new RegExp(
    `(?:^|[;\\n])[ \\t]*(?:(?:const|let|var)[ \\t]+)?(?:\\[[\\w,\\s.=$'"\\[\\]{}:-]*\\b${ident}\\b[\\w,\\s.=$'"\\[\\]{}:-]*\\]|\\{[\\w,\\s.=$'"\\[\\]{}:-]*\\b${ident}\\b[\\w,\\s.=$'"\\[\\]{}:-]*\\}|\\([ \\t]*(?:[A-Za-z_]\\w*[ \\t]*,[ \\t]*)*${ident}(?:[ \\t]*,[ \\t]*[A-Za-z_*]\\w*)*[ \\t]*\\)|(?:[A-Za-z_]\\w*[ \\t]*,[ \\t]*)+${ident}(?:[ \\t]*,[ \\t]*[A-Za-z_*]\\w*)*|${ident}(?:[ \\t]*,[ \\t]*[A-Za-z_*]\\w*)+)[ \\t]*=(?!=)`,
    'm',
  );
  if (destructuringOrTupleRe.test(code)) return true;
  const incDecRe = new RegExp(`(?:\\+\\+|--)\\s*\\b${ident}\\b|\\b${ident}\\b\\s*(?:\\+\\+|--)`);
  if (incDecRe.test(code)) return true;
  const keywordBindRe = new RegExp(
    `\\b(?:for[ \\t]+(?:[({[\\w, \\t]*\\b)?|as[ \\t]+|import[ \\t]+(?:[\\w, \\t]*\\b)?|def[ \\t]+|function[ \\t]+|catch[ \\t]*\\([ \\t]*)${ident}\\b`,
  );
  return keywordBindRe.test(code);
}

const CODE_PATH_METACHAR_RE = /[$%`*?[\]{}]/;

function hasUnsafeCodeStringEscapes(raw: string, winRoot: boolean): boolean {
  if (!winRoot) return raw.includes('\\');
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== '\\') continue;
    if (raw[i + 1] === '\\') {
      i += 1;
      continue;
    }
    return true;
  }
  return false;
}

function unescapeWindowsCodePath(raw: string, winRoot: boolean): string {
  return winRoot ? raw.replaceAll('\\\\', '\\') : raw;
}

function hasAmbiguousWindowsPathSegments(decodedPath: string, winRoot: boolean): boolean {
  if (!winRoot) return false;
  const withoutDrive = decodedPath.replace(/^[A-Za-z]:/, '');
  if (withoutDrive.includes(':')) return true;
  return withoutDrive
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg));
}

const HOME_ROOT_JOIN_RHS_RE =
  /^(?:(?:(?<pyJoin>os\.path)|require\(\s*['"](?:node:)?path['"]\s*\)|path|File)\.(?:join|resolve)\(\s*(?:(?:require\(\s*['"](?:node:)?os['"]\s*\)|os)\.homedir\(\)|os\.path\.expanduser\(\s*['"]~['"]\s*\)|(?:Path|pathlib\.Path)\.home\(\)|Dir\.home(?:\(\))?|process\.env(?:\.HOME|\[\s*['"]HOME['"]\s*\])|os\.environ(?:\[\s*['"]HOME['"]\s*\]|\.get\(\s*['"]HOME['"]\s*\))|os\.getenv\(\s*['"]HOME['"]\s*\)|ENV\[\s*['"]HOME['"]\s*\])\s*,\s*(['"])(?<joinSub>[^'"\n]+)\2\s*\)|(?:(?:require\(\s*['"](?:node:)?os['"]\s*\)|os)\.homedir\(\)|os\.path\.expanduser\(\s*['"]~['"]\s*\)|process\.env(?:\.HOME|\[\s*['"]HOME['"]\s*\])|os\.environ(?:\[\s*['"]HOME['"]\s*\]|\.get\(\s*['"]HOME['"]\s*\))|os\.getenv\(\s*['"]HOME['"]\s*\)|ENV\[\s*['"]HOME['"]\s*\])\s*\+\s*(['"])(?<plusSub>[/\\][^'"\n]+)\4|(?:Path|pathlib\.Path)\.home\(\)\s*(?:\/\s*(['"])(?<divSub>[^'"\n]+)\6|\.joinpath\(\s*(['"])(?<jpSub>[^'"\n]+)\8\s*\)))$/;

function extractBareRootLiteralFromRhs(rhs: string): string | undefined {
  const direct = /^(?:os\.path\.expanduser\(\s*(['"])([^'"\n]+)\1\s*\)|(['"])([^'"\n]+)\3)$/.exec(
    rhs,
  );
  if (direct) return direct[2] ?? direct[4];
  return extractHomeJoinedBareRootSubpath(rhs);
}

function extractHomeJoinedBareRootSubpath(rhs: string): string | undefined {
  const joined = HOME_ROOT_JOIN_RHS_RE.exec(rhs)?.groups;
  if (!joined) return undefined;
  const sub = [joined.joinSub, joined.plusSub, joined.divSub, joined.jpSub].find(Boolean);
  if (!sub || /^(?:~|[A-Za-z]:)/.test(sub)) return undefined;
  if (joined.pyJoin && /^[/\\]/.test(sub)) return undefined;
  return `~/${sub.replace(/^[/\\]+/, '')}`;
}
function findSingleAssignedBareRootVars(
  code: string,
  options: MaskCodeWriteOptions,
): readonly VerifiedBareRootVar[] {
  const winRoot = /^[A-Za-z]:[\\/]/.test(options.root);
  const paths = winRoot ? path.win32 : path;
  const home = options.homeDir ?? os.homedir();
  const rootResolved = resolveForPlatform(options.root, winRoot);
  const resolveBareRootLiteral = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (
      !trimmed ||
      CODE_PATH_METACHAR_RE.test(trimmed) ||
      hasUnsafeCodeStringEscapes(trimmed, winRoot)
    ) {
      return undefined;
    }
    const unescaped = unescapeWindowsCodePath(trimmed, winRoot);
    const expanded = expandLeadingTilde(unescaped, home, paths);
    if (!paths.isAbsolute(expanded) || hasAmbiguousWindowsPathSegments(expanded, winRoot)) {
      return undefined;
    }
    const candidate = resolveForPlatform(expanded, winRoot);
    return candidate === rootResolved ? expanded : undefined;
  };
  const assignRe =
    /(?:^|[;\n]\s*)(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=\s*([^;\n#]+?)\s*(?=[;\n#]|$)/gm;
  const found: VerifiedBareRootVar[] = [];
  for (const m of code.matchAll(assignRe)) {
    const ident = m[1];
    const rawLit = extractBareRootLiteralFromRhs((m[2] ?? '').trim());
    const expandedRoot = ident && rawLit ? resolveBareRootLiteral(rawLit) : undefined;
    if (!ident || !expandedRoot || isIdentReboundElsewhere(code, ident)) continue;
    found.push({ ident, expandedRoot });
  }
  return found;
}

function maskBareRootVarWritesForIdent(
  code: string,
  binding: VerifiedBareRootVar,
  ctx: {
    readonly options: MaskCodeWriteOptions;
    readonly paths: typeof path.posix | typeof path.win32;
    readonly winRoot: boolean;
  },
): string {
  const rootResolved = resolveForPlatform(ctx.options.root, ctx.winRoot);
  const decodeSafeCodeSubpath = (rawSub: string): string | undefined => {
    if (
      !rawSub ||
      CODE_PATH_METACHAR_RE.test(rawSub) ||
      hasUnsafeCodeStringEscapes(rawSub, ctx.winRoot)
    ) {
      return undefined;
    }
    return unescapeWindowsCodePath(rawSub, ctx.winRoot);
  };
  const hasSafeRelativeSegments = (decodedRel: string): boolean => {
    if (
      !decodedRel ||
      CODE_PATH_METACHAR_RE.test(decodedRel) ||
      hasAmbiguousWindowsPathSegments(decodedRel, ctx.winRoot)
    ) {
      return false;
    }
    const segments = decodedRel.split(/[\\/]+/).filter(Boolean);
    return (
      segments.length > 0 &&
      !segments.some((s) => s === '.' || s === '..' || (ctx.winRoot && s.includes('~')))
    );
  };
  const isSafeResolvedTarget = (resolved: string): boolean =>
    resolved !== rootResolved &&
    isInsideForPlatform(rootResolved, resolved, ctx.winRoot) &&
    !ctx.options.isProtectedTarget(resolved);

  const isSafeConcatSubpath = (rawSub: string): boolean => {
    const sub = decodeSafeCodeSubpath(rawSub);
    if (!sub) return false;
    if (!/[/\\]$/.test(binding.expandedRoot) && !/^[/\\]/.test(sub)) return false;
    if (!hasSafeRelativeSegments(sub.replace(/^[/\\]+/, ''))) return false;
    return isSafeResolvedTarget(resolveForPlatform(binding.expandedRoot + sub, ctx.winRoot));
  };
  const isSafePythonJoinSubpath = (rawSub: string): boolean => {
    const sub = decodeSafeCodeSubpath(rawSub);
    const trimmed = sub?.trim() ?? '';
    if (!sub || !trimmed) return false;
    // Python os.path.join discards earlier arguments when a component is absolute or rooted.
    if (
      /^(?:[/\\~]|[A-Za-z]:)/.test(sub) ||
      /^(?:[/\\~]|[A-Za-z]:)/.test(trimmed) ||
      ctx.paths.isAbsolute(sub) ||
      ctx.paths.isAbsolute(trimmed)
    ) {
      return false;
    }
    if (!hasSafeRelativeSegments(sub)) return false;
    return isSafeResolvedTarget(
      resolveForPlatform(ctx.paths.join(binding.expandedRoot, sub), ctx.winRoot),
    );
  };
  const isSafeNodeJoinSubpath = (rawSub: string): boolean => {
    const sub = decodeSafeCodeSubpath(rawSub);
    const trimmed = sub?.trim() ?? '';
    if (!sub || !trimmed) return false;
    if (/^(?:~|[A-Za-z]:)/.test(sub) || /^(?:~|[A-Za-z]:)/.test(trimmed)) return false;
    const rel = sub.replace(/^[/\\]+/, '');
    if (!hasSafeRelativeSegments(rel)) return false;
    return isSafeResolvedTarget(
      resolveForPlatform(ctx.paths.join(binding.expandedRoot, rel), ctx.winRoot),
    );
  };

  const patternValidators: ReadonlyArray<readonly [string, (sub: string) => boolean]> = [
    [`${binding.ident}\\s*\\+\\s*(['"])([^'"\\n]+)\\1`, isSafeConcatSubpath],
    [
      `os\\.path\\.join\\(\\s*${binding.ident}\\s*,\\s*(['"])([^'"\\n]+)\\1\\s*\\)`,
      isSafePythonJoinSubpath,
    ],
    [
      `(?<!os\\.)path\\.join\\(\\s*${binding.ident}\\s*,\\s*(['"])([^'"\\n]+)\\1\\s*\\)`,
      isSafeNodeJoinSubpath,
    ],
  ];
  let out = code;
  for (const [targetExpr, isSafeSubpath] of patternValidators) {
    const openRe = new RegExp(
      `\\b(?:open|openSync|fopen)\\s*\\(\\s*${targetExpr}\\s*,\\s*(?:mode\\s*=\\s*)?[rbu]?['"][^'"\\n]*[waxc+][^'"\\n]*['"]`,
      'g',
    );
    const pathWriteRe = new RegExp(
      `\\b(?:(?:fs(?:\\.promises)?\\.)?(?:writeFile|appendFile|createWriteStream|rm|unlink|rmdir|truncate)(?:Sync)?|Deno\\.(?:writeTextFile|writeFile|remove|truncate)(?:Sync)?|Bun\\.write|file_put_contents|(?:File|IO)\\.(?:write|binwrite|delete|unlink)|os\\.(?:remove|unlink|truncate|rmdir|removedirs))\\s*\\(\\s*${targetExpr}\\s*(?=[,)])`,
      'g',
    );
    out = out.replace(openRe, (whole, _q: string, sub: string) =>
      isSafeSubpath(sub) ? ' ' : whole,
    );
    out = out.replace(pathWriteRe, (whole, _q: string, sub: string) =>
      isSafeSubpath(sub) ? ' ' : whole,
    );
  }
  return out;
}

function maskBoundRemoteSshPayloads(code: string): string {
  const candidateVars = new Set<string>();
  let sanitized = code.replace(
    ARRAY_SSH_CALL,
    (whole, _quote: string, _exe: string, tail: string) => {
      const parsed = parseArraySshTail(tail);
      if (!parsed || isScannedSshLoopback(parsed.host, parsed.hostOverride)) return whole;
      for (const ident of parsed.remoteIdentifiers) candidateVars.add(ident);
      return parsed.localLogLiteral ? `['ssh', '-E', ${parsed.localLogLiteral}]` : "['ssh']";
    },
  );

  sanitized = sanitized.replace(
    SHELL_STRING_SSH_CALL,
    (whole, quote: string, commandBody: string) =>
      stripRemoteSshSubcommands(commandBody).trim() === ':'
        ? `${whole.slice(0, whole.indexOf(quote))}${quote}${quote}`
        : whole,
  );

  for (const ident of candidateVars) {
    sanitized = maskExclusiveStringVariable(sanitized, ident);
  }
  return sanitized;
}

interface ParsedArraySshTail {
  readonly host: string;
  readonly hostOverride?: string;
  readonly localLogLiteral?: string;
  readonly remoteIdentifiers: readonly string[];
}

function parseArraySshTail(tail: string): ParsedArraySshTail | undefined {
  const items = splitTopLevelCommaItems(tail);
  const preHost = scanArraySshHostAndLog(items);
  if (!preHost) return undefined;
  const remoteIdentifiers = items
    .slice(preHost.nextIndex)
    .map((item) => item.trim())
    .filter((raw) => /^[A-Za-z_]\w*$/.test(raw));
  return {
    host: preHost.host,
    ...(preHost.hostOverride ? { hostOverride: preHost.hostOverride } : {}),
    ...(preHost.localLogLiteral ? { localLogLiteral: preHost.localLogLiteral } : {}),
    remoteIdentifiers,
  };
}

function scanArraySshHostAndLog(items: readonly string[]):
  | {
      readonly host: string;
      readonly hostOverride?: string;
      readonly localLogLiteral?: string;
      readonly nextIndex: number;
    }
  | undefined {
  const acc: { localLogLiteral?: string; hostOverride?: string } = {};
  for (let i = 0; i < items.length; i += 1) {
    const raw = (items[i] ?? '').trim();
    if (!raw) continue;
    const step = readArraySshItemStep(items, i, raw);
    if (!step) return undefined;
    if (step.localLogLiteral) acc.localLogLiteral = step.localLogLiteral;
    if (!acc.hostOverride && step.hostOverride) acc.hostOverride = step.hostOverride;
    if (step.host) return { host: step.host, ...acc, nextIndex: i + step.advance + 1 };
    i += step.advance;
  }
  return undefined;
}

function readArraySshItemStep(items: readonly string[], index: number, raw: string) {
  const literal = unquoteSimpleCodeString(raw);
  return literal === undefined ? undefined : consumeArraySshOption(items, index, literal);
}

function consumeArraySshOption(
  items: readonly string[],
  index: number,
  literal: string,
):
  | {
      readonly advance: number;
      readonly host?: string;
      readonly hostOverride?: string;
      readonly localLogLiteral?: string;
    }
  | undefined {
  if (literal === '--') {
    const nextHost = unquoteSimpleCodeString((items[index + 1] ?? '').trim());
    return nextHost ? { advance: 1, host: extractSshHostFromTarget(nextHost) } : undefined;
  }
  if (!literal.startsWith('-') || literal === '-') {
    return { advance: 0, host: extractSshHostFromTarget(literal) };
  }
  return consumeValuedArraySshFlag(items, index, literal);
}

function consumeValuedArraySshFlag(
  items: readonly string[],
  index: number,
  literal: string,
):
  | { readonly advance: number; readonly localLogLiteral?: string; readonly hostOverride?: string }
  | undefined {
  const shortFlag = literal.slice(0, 2);
  if (!SSH_VALUED_FLAGS.has(shortFlag)) return { advance: 0 };
  if (literal.length > 2) {
    const inlineVal = literal.slice(2);
    return parseArraySshFlagValue(shortFlag, inlineVal, JSON.stringify(inlineVal), 0);
  }
  const nextRaw = (items[index + 1] ?? '').trim();
  if (!nextRaw) return undefined;
  return parseArraySshFlagValue(shortFlag, unquoteSimpleCodeString(nextRaw), nextRaw, 1);
}

function parseArraySshFlagValue(
  shortFlag: string,
  literalVal: string | undefined,
  rawVal: string,
  advance: number,
):
  | { readonly advance: number; readonly localLogLiteral?: string; readonly hostOverride?: string }
  | undefined {
  if (shortFlag === '-E') return { advance, localLogLiteral: rawVal };
  if (shortFlag === '-o') {
    if (literalVal === undefined) return undefined;
    const hostName = /^HostName\s*(?:=|\s)\s*(.+)$/i.exec(literalVal.trim())?.[1]?.trim();
    if (hostName) return { advance, hostOverride: hostName };
  }
  return { advance };
}

function splitTopLevelCommaItems(source: string): string[] {
  const items: string[] = [];
  let current = '';
  const quoteState: { quote: string | undefined; escaped: boolean } = {
    quote: undefined,
    escaped: false,
  };
  for (const ch of source) {
    if (stepCommaQuoteState(quoteState, ch) === 'separator') {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(current);
  return items;
}

function stepCommaQuoteState(
  state: { quote: string | undefined; escaped: boolean },
  ch: string,
): 'keep' | 'separator' {
  if (state.escaped) {
    state.escaped = false;
    return 'keep';
  }
  if (state.quote) {
    if (ch === '\\') state.escaped = true;
    else if (ch === state.quote) state.quote = undefined;
    return 'keep';
  }
  if (ch === "'" || ch === '"' || ch === '`') {
    state.quote = ch;
    return 'keep';
  }
  return ch === ',' ? 'separator' : 'keep';
}

function unquoteSimpleCodeString(raw: string): string | undefined {
  const match = /^(?:[rbu])?(['"])([^'"\n]*)\1$/i.exec(raw);
  return match?.[2];
}

function maskExclusiveStringVariable(code: string, ident: string): string {
  const occurrences = [...code.matchAll(new RegExp(`\\b${ident}\\b`, 'g'))];
  if (occurrences.length !== 1) return code;
  const assignPattern = new RegExp(
    `((?:^|[;\\n]\\s*)(?:(?:const|let|var)\\s+)?${ident}\\s*=\\s*)(?:[rbu]?"""[\\s\\S]*?"""|[rbu]?'''[\\s\\S]*?'''|\`(?:\\\\.|[^\`\\\\])*\`|[rbu]?'(?:\\\\.|[^'\\\\\\n])*'|[rbu]?"(?:\\\\.|[^"\\\\\\n])*")`,
    'm',
  );
  return code.replace(assignPattern, '$1""');
}

function stripSingleColonPort(hostAndPort: string): string {
  return hostAndPort.indexOf(':') === hostAndPort.lastIndexOf(':')
    ? hostAndPort.replace(/:\d+$/, '')
    : hostAndPort;
}

function expandLeadingTilde(
  trimmed: string,
  home: string,
  paths: typeof path.posix | typeof path.win32,
): string {
  if (trimmed === '~') return home;
  return /^~[\\/]/.test(trimmed) ? paths.join(home, trimmed.slice(2)) : trimmed;
}

function isDefinitelyExternalLiteralPath(rawPath: string, options: MaskCodeWriteOptions): boolean {
  const trimmed = rawPath.trim();
  const winRoot = /^[A-Za-z]:[\\/]/.test(options.root);
  if (
    !trimmed ||
    CODE_PATH_METACHAR_RE.test(trimmed) ||
    hasUnsafeCodeStringEscapes(trimmed, winRoot)
  ) {
    return false;
  }
  const paths = winRoot ? path.win32 : path;
  const expanded = expandLeadingTilde(
    unescapeWindowsCodePath(trimmed, winRoot),
    options.homeDir ?? os.homedir(),
    paths,
  );
  if (hasAmbiguousWindowsPathSegments(expanded, winRoot)) return false;
  if (paths.isAbsolute(expanded)) {
    return isResolvedPathOutsideRoot(resolveForPlatform(expanded, winRoot), options, winRoot);
  }
  const bases = options.workingDirectories ?? [];
  return (
    bases.length > 0 &&
    bases.every((base) =>
      isResolvedPathOutsideRoot(
        resolveForPlatform(paths.join(base, expanded), winRoot),
        options,
        winRoot,
      ),
    )
  );
}

function resolveForPlatform(candidate: string, winRoot: boolean): string {
  return winRoot ? path.win32.resolve(candidate) : canonicalPath(path.resolve(candidate));
}

function isInsideForPlatform(root: string, target: string, winRoot: boolean): boolean {
  if (!winRoot) return isInside(root, target);
  const relative = path.win32.relative(root.toLowerCase(), target.toLowerCase());
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith('..\\') && !path.win32.isAbsolute(relative))
  );
}

function isResolvedPathOutsideRoot(
  resolved: string,
  options: MaskCodeWriteOptions,
  winRoot: boolean,
): boolean {
  const rootResolved = resolveForPlatform(options.root, winRoot);
  return (
    !isInsideForPlatform(rootResolved, resolved, winRoot) && !options.isProtectedTarget(resolved)
  );
}

const LOCAL_FILE_URI_TOKEN = /(?<![:@/\\.\w-])file:([^\s'"`<>()]+)/gi;

/**
 * Unwraps local `file:` URIs (including SQLite URI filenames such as
 * `file:/home/me/.minimax/v2/sqlite/runtime-state.sqlite?mode=rw` and
 * `file:///C:/Users/me/.minimax/...`) into plain filesystem paths while leaving
 * remote-host `file://server/share/...` authorities and `scp host:/path` untouched.
 */
export function unwrapLocalFileUris(text: string): string {
  if (!/file:/i.test(text)) return text;
  return text.replace(LOCAL_FILE_URI_TOKEN, (whole, rawRest: string) => {
    const localPath = extractLocalPathFromFileUriRest(rawRest);
    return localPath ?? whole;
  });
}

function extractLocalPathFromFileUriRest(rawRest: string): string | undefined {
  const pathPart = rawRest.split(/[?#]/, 1)[0] ?? '';
  if (!pathPart) return undefined;
  if (pathPart.startsWith('//')) {
    const afterSlashes = pathPart.slice(2);
    const slashIdx = afterSlashes.search(/[\\/]/);
    if (slashIdx < 0) return undefined;
    const authority = afterSlashes.slice(0, slashIdx);
    if (authority && !isLoopbackAuthority(authority)) return undefined;
    const uriPath = afterSlashes.slice(slashIdx);
    const normalized = /^\/[A-Za-z]:[\\/]/.test(uriPath) ? uriPath.slice(1) : uriPath;
    return decodeUriPath(normalized);
  }
  return decodeUriPath(pathPart);
}

function isLoopbackAuthority(authority: string): boolean {
  const lower = authority.toLowerCase();
  return lower === 'localhost' || isLoopbackHost(lower);
}

function decodeUriPath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

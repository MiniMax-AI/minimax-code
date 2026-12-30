/**
 * Bash write-target classification + IO-redirect gate.
 *
 * Extracted from `bash-permission.ts` to keep that module under the
 * 2000-line pre-commit block. Pure functions on shell text — no
 * permission state beyond the {@link BashCheckContext} the caller
 * supplies.
 *
 * Three exports:
 *   1. {@link isWriteAuthorizedTarget} — single source of truth for
 *      "is this path one fs-permission already auto-allows writes to?".
 *      Used by the IO-redirect classifier (cat > file) and the
 *      write-target gate (cp / mv / sed -i / tee).
 *   2. {@link commandHasIoRedirect} — detects `>` / `>>` / `<` / `&>`
 *      / `<&N` / `>&N` redirects and returns true iff ANY destination
 *      lives outside the write-authorized set.
 *   3. {@link evaluateWriteTarget} — for mutating commands whose
 *      destination(s) are statically resolvable, returns 'allow' when
 *      every destination is write-authorized and 'outside' when a literal
 *      destination crosses the write boundary. Anything ambiguous returns
 *      undefined so the SUBCOMMAND_DANGEROUS / SOFT pre-scan still has a
 *      chance to ask.
 */

import path from 'node:path';
import type { BashCheckContext } from './bash-context.js';
import {
  consumeAnsiCEscape,
  shellTokenize,
  UNRESOLVABLE_ANSI_C_ESCAPE_SENTINEL,
} from './shell-tokenize.js';
import { maskHeredocBodies } from './bash-split.js';
import { consumeBashExecutionPrefix } from './bash-wrapper-unwrap.js';
import { pathInAnyWorkingRoot } from './fs-permission.js';

// ---------------------------------------------------------------------------
// Write-authorized path classification
// ---------------------------------------------------------------------------

/**
 * Returns true when the token holds shell metacharacters that cannot be
 * statically resolved into a literal path at permission-check time:
 *   $VAR / ${VAR}, $(...), `...`, glob `*?[`, process substitution
 *   `<(...)` / `>(...)`, home expansion `~/...`.
 *
 * Any gate that takes a redirect / cp / mv / sed -i target MUST run this
 * before resolving the path — otherwise expansion (`$HOME/.bashrc`,
 * `~/.ssh/id_rsa`) gets misclassified as "relative path inside workspace"
 * and silently allowed (security regression caught on MR !1923).
 */
function hasDynamicPathToken(tok: string): boolean {
  return (
    /\$\{?[\w@*]/.test(tok) ||
    tok.includes('$(') ||
    tok.includes('`') ||
    /[*?[]/.test(tok) ||
    tok.startsWith('<(') ||
    tok.startsWith('>(') ||
    tok.startsWith('~')
  );
}

/**
 * POSIX shell discard sinks — a redirect / write to any of these produces
 * no observable filesystem effect (`stderr` → nowhere, `stdout` → nowhere,
 * `tty` → terminal control byte stream), and matching install / build /
 * git / debug idioms rely on them heavily (`cmd 2>/dev/null`, `... < /dev/null`).
 *
 * This set is the SINGLE SOURCE OF TRUTH: {@link isWriteAuthorizedTarget}
 * and any parallel redirect-scanning code path (currently
 * `path-capability.extractRedirectIntents`) MUST both consult it before
 * flagging a redirect target for permission review. When the two paths
 * diverge, common shell forms pop a permission dialog and — worse — the
 * generated suggestion rule becomes `bash(/dev/**)`, which then silently
 * covers `/dev/tcp/<host>/<port>` (reverse-shell) and `/dev/sda*` (block
 * device write) and undermines the corresponding HARD-block registry
 * entries.
 *
 * Not included here (deliberately):
 *  - `/dev/stdin` — a READ source (execute-path / here-string content),
 *    already handled in extractBashPathIntents' source detection.
 *  - `/dev/random` / `/dev/urandom` — random source, not a discard sink;
 *    reading is normal, writing (`> /dev/urandom`) is nonsensical and
 *    should still ASK.
 *  - `/dev/tcp/<host>/<port>` etc. — reverse-shell magic, HARD-blocked
 *    upstream.
 */
export const DISCARD_SINK_TARGETS: ReadonlySet<string> = new Set([
  '/dev/null',
  '/dev/stderr',
  '/dev/stdout',
  '/dev/tty',
]);

/**
 * Test whether `target` is one of {@link DISCARD_SINK_TARGETS}. Callers
 * should invoke this against the pre-resolved absolute path (e.g. after
 * `expandHomeIfKnown` — `~/dev/null` in someone's home is NOT the sink).
 */
export function isDiscardSinkTarget(target: string): boolean {
  return DISCARD_SINK_TARGETS.has(target);
}

/**
 * Classify an absolute or workspace-relative path as a "write-authorized
 * target" — fs-permission considers writes here implicitly allowed, so any
 * bash gate that mutates a file (IO redirect, `sed -i`, `cp` dst, `mv` dst,
 * `tee`, etc.) MUST honour the same set or else the bash channel will ask
 * for paths the Write tool would silently allow.
 *
 * Includes:
 *  - FD merge / close (`>&1`, `>&-`) — no file is written.
 *  - Discard sinks (`/dev/null`, `/dev/stderr`, `/dev/stdout`, `/dev/tty`) —
 *    see {@link DISCARD_SINK_TARGETS} / {@link isDiscardSinkTarget}. Any
 *    parallel redirect-scanning code path (currently
 *    `path-capability.extractRedirectIntents`) MUST also consult this set;
 *    otherwise the two paths diverge and `cmd 2>/dev/null` pops a
 *    permission dialog with `bash(/dev/**)` as its suggested allow rule
 *    (dangerously wide — /dev/tcp reverse-shell / /dev/sda block device
 *    would be silently un-hard-blocked afterwards).
 *  - The agent's `workingDirectory` and any `allowedWorkingPaths` (the
 *    user-selected workspace where fs-permission already auto-allows writes
 *    via `pathInAnyWorkingRoot`).
 *
 * Returns `false` for paths outside this set (e.g. `/etc/passwd`,
 * `~/.bashrc`, `/Users/other/foo`) so the caller can route those to ASK.
 */
export function isWriteAuthorizedTarget(target: string, ctx?: BashCheckContext): boolean {
  if (!target) return false;
  // Statically expand leading `~/` against ctx.homeDir BEFORE the dynamic-
  // shape bail — `~/path` is a pure function of HOME and safe to resolve.
  const expanded = expandHomeIfKnown(target, ctx?.homeDir);
  // Dynamic-shape bail: `$VAR`, `${VAR}`, `$(…)`, backticks, globs, process
  // substitution all evade static path resolution. Without this the
  // workspace-resolve branch would treat them as relative paths inside
  // `ctx.workingDirectory` and silently allow even though shell expansion
  // resolves outside the workspace.
  if (hasDynamicPathToken(expanded)) return false;
  // FD-merge / close-fd: `>&N`, `&-` — no new file written.
  if (/^&\d+$/.test(expanded)) return true;
  if (expanded === '&-') return true;
  // Discard sinks — kept in sync with DISCARD_SINK_TARGETS above.
  if (isDiscardSinkTarget(expanded)) {
    return true;
  }
  // Agent's user-selected workspace and any allowedWorkingPaths siblings —
  // writes there are explicitly authorized. Resolve relative targets
  // against ctx.workingDirectory.
  if (ctx?.workingDirectory) {
    const resolved = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(ctx.workingDirectory, expanded);
    if (pathInAnyWorkingRoot(resolved, ctx.workingDirectory, ctx.allowedWorkingPaths)) {
      return true;
    }
  }
  // User-granted write-tool allow rules — symmetric with the write checker
  // so shell forms don't ASK on destinations the user has already approved.
  // Absolute-only: relative targets are resolved into workspace above; bare
  // basenames have no safe absolute interpretation for glob match.
  if (ctx?.writeAllowRules && ctx.writeAllowRules.length > 0 && path.isAbsolute(expanded)) {
    for (const rule of ctx.writeAllowRules) {
      if (rule.ruleBehavior !== 'allow') continue;
      const ruleContent = rule.ruleValue.ruleContent;
      if (!ruleContent) continue;
      if (matchWriteAllowRulePath(expanded, ruleContent, ctx.homeDir)) {
        return true;
      }
    }
  }
  return false;
}

/** Expand a leading `~` / `~/` against `homeDir`. `~user` is left untouched. */
function expandHomeIfKnown(target: string, homeDir: string | undefined): string {
  if (!homeDir) return target;
  if (target === '~') return homeDir;
  if (target.startsWith('~/')) return path.join(homeDir, target.slice(2));
  return target;
}

/**
 * Glob match an absolute path against a write-tool allow rule's content.
 * Mirrors `fs-permission.matchPathRule` shapes (`/path/**`, `/path/*`,
 * exact). Expands leading `~/` in the rule pattern against `homeDir`.
 */
function matchWriteAllowRulePath(
  target: string,
  ruleContent: string,
  homeDir: string | undefined,
): boolean {
  const pattern = expandHomeIfKnown(ruleContent, homeDir);
  const resolved = path.resolve(target);
  if (pattern.endsWith('/**')) {
    const dir = path.resolve(pattern.slice(0, -3));
    return resolved === dir || resolved.startsWith(dir + path.sep);
  }
  if (pattern.endsWith('/*') && !pattern.endsWith('**')) {
    const dir = path.resolve(pattern.slice(0, -2));
    return path.dirname(resolved) === dir;
  }
  return resolved === path.resolve(pattern);
}

// Back-compat alias for the IO-redirect classifier callers in this file.
const isSafeRedirectTarget = isWriteAuthorizedTarget;

/**
 * Detect any `>` / `>>` / `<` / `&>` IO redirect and return true if the
 * destination lives OUTSIDE the write-authorized set. Output redirects
 * to a system path (`> /etc/foo`) or home-dir dotfile (`> ~/.bashrc`)
 * bails fast-allow so the user is prompted.
 *
 * Quote-aware: ignores `>` / `<` inside single/double quotes.
 */
export function commandHasIoRedirect(rawCommand: string, ctx?: BashCheckContext): boolean {
  const command = maskHeredocBodies(rawCommand);
  let inSingleQuote = false;
  let inAnsiSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (inAnsiSingleQuote) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inAnsiSingleQuote = false;
      continue;
    }
    if (ch === '\\' && !inSingleQuote) {
      escaped = true;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote && ch === '$' && command[i + 1] === "'") {
      inAnsiSingleQuote = true;
      i++;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (inSingleQuote || inDoubleQuote) continue;

    // Detect a redirect operator and consume + classify it.
    const next = command[i + 1] ?? '';
    if (ch === '>') {
      let opEnd = i + 1;
      if (next === '>') opEnd = i + 2; // `>>`
      let t = opEnd;
      while (t < command.length && /\s/.test(command[t] ?? '')) t++;
      const target = readRedirectTarget(command, t);
      if (!isSafeRedirectTarget(target, ctx)) return true;
      i = opEnd - 1;
      continue;
    }
    if (ch === '<') {
      if (next === '<') {
        i += command[i + 2] === '<' ? 2 : 1;
        continue;
      }
      let t = i + 1;
      while (t < command.length && /\s/.test(command[t] ?? '')) t++;
      const target = readRedirectTarget(command, t);
      // Input redirect reads a file. Statically-resolvable local-path targets
      // are vetted by the shared path-capability resolver (it emits a `read`
      // intent for `< /path/to/file`). But a DYNAMIC target — `< $FILE`,
      // `< ${VAR}`, `< $(cmd)`, backticks — produces NO path intent (the
      // resolver only sees literal tokens), so trusting the resolver here would
      // let `FILE=~/.ssh/id_rsa; cat < $FILE` slip past the sensitive-read gate
      // via `cat`'s pure-read fast-allow. Fail closed: treat an unresolvable
      // input redirect as IO that bails fast-allow → ASK.
      if (target.includes('$') || target.includes('`')) return true;
      // The "trust the resolver" relaxation above only holds when a downstream
      // path-capability pass actually runs. That pass keys off `ctx`: default /
      // bypass mode (bash-checker) always supplies one and scans the read
      // intent. The CONTEXT-FREE callers — the auto-mode Stage 1 classifier
      // (`evaluateBashStatic(cmd, [], undefined, 'auto')`) and the `--help`
      // fast-allow check — pass NO ctx and never run the resolver, so a static
      // external read like `wc -l < /home/user/secret.txt` would slip past the
      // fast-allow unconfirmed. With no ctx, fall back to the write-authorized
      // safe set as a conservative read-safety proxy: only `/dev/null`-class
      // discard sinks (and FD merges) are provably safe to read without the
      // resolver. Everything else fails closed and bails fast-allow so the
      // command routes to the LLM gate / per-intent ASK instead.
      const hasPathPermissionContext =
        ctx?.workingDirectory !== undefined ||
        ctx?.homeDir !== undefined ||
        ctx?.allowedWorkingPaths !== undefined;
      if (!hasPathPermissionContext && !isSafeRedirectTarget(target, ctx)) return true;
      i = t - 1;
      continue;
    }
    if (ch === '&' && next === '>') {
      const op2 = command[i + 2] === '>' ? i + 3 : i + 2;
      let t = op2;
      while (t < command.length && /\s/.test(command[t] ?? '')) t++;
      const target = readRedirectTarget(command, t);
      if (!isSafeRedirectTarget(target, ctx)) return true;
      i = op2 - 1;
      continue;
    }
  }
  return false;
}

/**
 * Detect only output redirects that write to a target outside the
 * write-authorized set. Input redirects (`< file`) read a file and should not
 * be reported as workspace-external writes.
 */
function commandHasUnauthorizedOutputRedirect(rawCommand: string, ctx?: BashCheckContext): boolean {
  const command = maskHeredocBodies(rawCommand);
  let inSingleQuote = false;
  let inAnsiSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (inAnsiSingleQuote) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inAnsiSingleQuote = false;
      continue;
    }
    if (ch === '\\' && !inSingleQuote) {
      escaped = true;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote && ch === '$' && command[i + 1] === "'") {
      inAnsiSingleQuote = true;
      i++;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (inSingleQuote || inDoubleQuote) continue;

    const next = command[i + 1] ?? '';
    if (ch === '>') {
      let opEnd = i + 1;
      if (next === '>') opEnd = i + 2;
      let t = opEnd;
      while (t < command.length && /\s/.test(command[t] ?? '')) t++;
      const target = readRedirectTarget(command, t);
      if (!isSafeRedirectTarget(target, ctx)) return true;
      i = opEnd - 1;
      continue;
    }
    if (ch === '&' && next === '>') {
      const op2 = command[i + 2] === '>' ? i + 3 : i + 2;
      let t = op2;
      while (t < command.length && /\s/.test(command[t] ?? '')) t++;
      const target = readRedirectTarget(command, t);
      if (!isSafeRedirectTarget(target, ctx)) return true;
      i = op2 - 1;
      continue;
    }
  }
  return false;
}

/**
 * Read a redirect target token starting at `start`. Stops at whitespace, `|`,
 * `;`, `<`, `>` (next redirect or pipe), or end of string.
 *
 * `&` only ends the token when it is NOT the FD-merge target form `&<digit>`
 * (e.g. `>&1`, `>&2`). When the target starts with `&` followed by a digit
 * we consume `&\d+` (and optional trailing `-`) as one token.
 */
function readRedirectTarget(command: string, start: number): string {
  let i = start;
  let out = '';
  let inSingleQuote = false;
  let inAnsiSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  // Special case: token starts with `&<digit>` or `&-` — FD-merge / close.
  if (command[i] === '&') {
    if (command[i + 1] === '-') return '&-';
    let j = i + 1;
    while (j < command.length && /\d/.test(command[j] ?? '')) j++;
    if (j > i + 1) return command.slice(i, j);
    // bare `&` — treat as separator (background), not a target.
    return '';
  }

  while (i < command.length) {
    const ch = command[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      i++;
      continue;
    }
    if (inAnsiSingleQuote) {
      if (ch === '\\') {
        const decoded = consumeAnsiCEscape(command, i);
        if (!decoded) return UNRESOLVABLE_ANSI_C_ESCAPE_SENTINEL;
        out += decoded.value;
        i = decoded.nextIndex;
        continue;
      }
      if (ch === "'") inAnsiSingleQuote = false;
      else out += ch;
      i++;
      continue;
    }
    if (ch === '\\' && !inSingleQuote) {
      escaped = true;
      i++;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote && ch === '$' && command[i + 1] === "'") {
      inAnsiSingleQuote = true;
      i += 2;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      i++;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      i++;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote) {
      if (/\s/.test(ch)) break;
      if (ch === '|' || ch === ';' || ch === '&' || ch === '<' || ch === '>') break;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Inspect `sed` invocation tokens (`args` after `sed`) for script-level file
 * write (`w` / `W`) or GNU command execution (`e`) directives, returning both
 * whether any directive was found and any static write target paths.
 */
export interface ParsedSedCommandArgs {
  readonly inPlace: boolean;
  readonly scriptFromFlag: boolean;
  readonly inlineScripts: readonly string[];
  readonly scriptFiles: readonly string[];
  readonly inputPositionals: ReadonlyArray<{ readonly value: string; readonly argIndex: number }>;
}

/**
 * Shared `sed` option/script/file scanner consumed by `inspectSedScriptSideEffects`,
 * `evaluateWriteTarget`, and `path-capability.ts`.
 */
export function parseSedCommandArgs(
  args: readonly string[],
  isRedirectOperator?: (token: string) => boolean,
): ParsedSedCommandArgs {
  const inlineScripts: string[] = [];
  const scriptFiles: string[] = [];
  const rawPositionals: Array<{ readonly value: string; readonly argIndex: number }> = [];
  let inPlace = false;
  let scriptFromFlag = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i] ?? '';
    if (!afterDoubleDash && isRedirectOperator?.(tok)) {
      i += 1;
      continue;
    }
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      if (tok === '--in-place' || tok.startsWith('--in-place=')) {
        inPlace = true;
        continue;
      }
      if (tok === '-e' || tok === '--expression') {
        if (i + 1 < args.length) inlineScripts.push(args[++i]!);
        scriptFromFlag = true;
        continue;
      }
      if (tok.startsWith('--expression=')) {
        inlineScripts.push(tok.slice('--expression='.length));
        scriptFromFlag = true;
        continue;
      }
      if (tok === '-f' || tok === '--file') {
        if (i + 1 < args.length) scriptFiles.push(args[++i]!);
        scriptFromFlag = true;
        continue;
      }
      if (tok.startsWith('--file=')) {
        scriptFiles.push(tok.slice('--file='.length));
        scriptFromFlag = true;
        continue;
      }
      if (tok[1] !== '-') {
        for (let c = 1; c < tok.length; c++) {
          const opt = tok[c];
          if (opt === 'i') {
            inPlace = true;
            break;
          }
          if (opt === 'e') {
            scriptFromFlag = true;
            const val = c === tok.length - 1 ? args[++i] : tok.slice(c + 1);
            if (val !== undefined) inlineScripts.push(val);
            break;
          }
          if (opt === 'f') {
            scriptFromFlag = true;
            const val = c === tok.length - 1 ? args[++i] : tok.slice(c + 1);
            if (val !== undefined) scriptFiles.push(val);
            break;
          }
        }
      }
      continue;
    }
    rawPositionals.push({ value: tok, argIndex: i });
  }

  if (!scriptFromFlag && rawPositionals.length > 0) {
    inlineScripts.push(rawPositionals[0]!.value);
    return {
      inPlace,
      scriptFromFlag,
      inlineScripts,
      scriptFiles,
      inputPositionals: rawPositionals.slice(1),
    };
  }
  return {
    inPlace,
    scriptFromFlag,
    inlineScripts,
    scriptFiles,
    inputPositionals: rawPositionals,
  };
}

export function inspectSedScriptSideEffects(args: readonly string[]): {
  readonly hasWrite: boolean;
  readonly hasExec: boolean;
  readonly writePaths: readonly string[];
} {
  const { inlineScripts } = parseSedCommandArgs(args);
  let hasWrite = false;
  let hasExec = false;
  const writePaths: string[] = [];

  for (const script of inlineScripts) {
    for (const stmt of splitSedStatements(script)) {
      const parsed = analyzeSingleSedCommand(stmt);
      if (parsed.hasWrite) hasWrite = true;
      if (parsed.hasExec) hasExec = true;
      if (parsed.writePath) writePaths.push(parsed.writePath);
    }
  }

  return { hasWrite, hasExec, writePaths };
}

export function sedCommandHasWriteOrExec(command: string): boolean {
  const joined = command.replace(/\\\r?\n/g, ' ');
  const tokens = shellTokenize(joined.trim());
  const i = consumeBashExecutionPrefix(tokens);
  const head = tokens[i];
  if (!head) return false;
  const exe = (head[0] === '/' ? (head.split('/').pop() ?? head) : head).toLowerCase();
  if (exe !== 'sed') return false;
  const res = inspectSedScriptSideEffects(tokens.slice(i + 1));
  return res.hasWrite || res.hasExec;
}

function splitSedStatements(script: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inAddrRegex: string | undefined;
  let inSubstDelim: string | undefined;
  let substSeps = 0;
  let escaped = false;

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (inSubstDelim !== undefined) {
      cur += ch;
      if (ch === inSubstDelim) {
        substSeps += 1;
        if (substSeps >= 2) {
          inSubstDelim = undefined;
        }
      }
      continue;
    }
    if (inAddrRegex !== undefined) {
      cur += ch;
      if (ch === inAddrRegex) inAddrRegex = undefined;
      continue;
    }
    if (ch === '\n') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';') {
      // Do not split if the statement is currently inside a `w <path>` / `e <cmd>` filename argument
      const trimmed = cur.trimStart();
      if (!isUnfinishedSedFileOrExecCommand(trimmed)) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        continue;
      }
    }
    // Track address regex `/.../` or `\c...c` and `s/a/b/` so `;` inside them is not split
    const trimmed = cur.trim();
    if (trimmed.length === 0 && ch === '/') {
      inAddrRegex = '/';
      cur += ch;
      continue;
    }
    if ((trimmed === '' || /[0-9$,!}\s]$/.test(cur)) && ch === 's' && i + 1 < script.length) {
      const delim = script[i + 1]!;
      if (!/\s/.test(delim)) {
        inSubstDelim = delim;
        substSeps = 0;
        cur += `s${delim}`;
        i += 1;
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function isUnfinishedSedFileOrExecCommand(stmt: string): boolean {
  const body = stripSedAddresses(stmt);
  return /^[wWe](?:\s|$)/.test(body);
}

function stripSedAddresses(stmt: string): string {
  let s = stmt.trimStart();
  for (let pass = 0; pass < 3; pass++) {
    s = s.trimStart();
    if (s.startsWith('{')) {
      s = s.slice(1);
      continue;
    }
    // Numeric, `$`, `first~step`, `+N`
    const numMatch = /^(?:\$|\d+(?:~\d+)?|\+\d+)/.exec(s);
    if (numMatch) {
      s = s.slice(numMatch[0].length).trimStart();
    } else if (s.startsWith('/')) {
      let i = 1;
      while (i < s.length) {
        if (s[i] === '\\') {
          i += 2;
          continue;
        }
        if (s[i] === '/') {
          i += 1;
          break;
        }
        i += 1;
      }
      if (i < s.length && (s[i] === 'I' || s[i] === 'M')) i += 1;
      s = s.slice(i).trimStart();
    } else if (s.startsWith('\\') && s.length >= 2) {
      const delim = s[1]!;
      let i = 2;
      while (i < s.length) {
        if (s[i] === '\\') {
          i += 2;
          continue;
        }
        if (s[i] === delim) {
          i += 1;
          break;
        }
        i += 1;
      }
      s = s.slice(i).trimStart();
    } else {
      break;
    }
    if (s.startsWith(',')) {
      s = s.slice(1);
      continue;
    }
    while (s.startsWith('!')) s = s.slice(1).trimStart();
  }
  while (s.startsWith('!') || s.startsWith('{')) s = s.slice(1).trimStart();
  return s.trimStart();
}

function analyzeSingleSedCommand(stmt: string): {
  hasWrite: boolean;
  hasExec: boolean;
  writePath?: string;
} {
  const body = stripSedAddresses(stmt);
  if (!body) return { hasWrite: false, hasExec: false };
  const cmd = body[0]!;
  if (cmd === 'w' || cmd === 'W') {
    const file = body.slice(1).trim();
    return { hasWrite: true, hasExec: false, ...(file ? { writePath: file } : {}) };
  }
  if (cmd === 'e') {
    return { hasWrite: false, hasExec: true };
  }
  if (cmd === 's' && body.length >= 4) {
    const delim = body[1]!;
    let seps = 0;
    let i = 2;
    while (i < body.length) {
      if (body[i] === '\\') {
        i += 2;
        continue;
      }
      if (body[i] === delim) {
        seps += 1;
        if (seps === 2) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
    if (seps === 2) {
      const flagsPart = body.slice(i).trim();
      let hasExec = false;
      for (let f = 0; f < flagsPart.length; f++) {
        const fc = flagsPart[f]!;
        if (fc === 'w' || fc === 'W') {
          const file = flagsPart.slice(f + 1).trim();
          return { hasWrite: true, hasExec, ...(file ? { writePath: file } : {}) };
        }
        if (fc === 'e') {
          hasExec = true;
        }
        if (/\s/.test(fc)) break;
      }
      if (hasExec) return { hasWrite: false, hasExec: true };
    }
  }
  return { hasWrite: false, hasExec: false };
}

/**
 * Extract option/positional write destinations for tools in SAFE_BASH_FIRST_WORDS
 * (`tar`, `unzip`, `sort`, `pandoc`, `uniq`, `pdftotext`).
 * Returns `{ dangerousExec: true }` when the command carries code-execution flags,
 * `{ targets: [...] }` when explicit/implicit write targets exist, or `undefined`
 * when the invocation is read-only / writes only to current working directory.
 */
const UNIQ_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-f',
  '-s',
  '-w',
  '--skip-fields',
  '--skip-chars',
  '--check-chars',
]);

/** Shared `uniq` positional-operand scanner used by write-target and safe-command gates. */
export function extractUniqPositionalOperands(rest: readonly string[]): string[] {
  const positionals: string[] = [];
  let afterDoubleDash = false;
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k]!;
    if (!afterDoubleDash && t === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && t.startsWith('-') && t !== '-') {
      if (UNIQ_VALUE_OPTIONS.has(t)) k += 1;
      continue;
    }
    positionals.push(t);
  }
  return positionals;
}

const DANGEROUS_GIT_CONFIG_OVERRIDE_RE =
  /^(?:core\.(?:sshcommand|fsmonitor|pager|editor|askpass|gitproxy|hookspath)|credential\.(?:[^=\s]+\.)?helper|diff\.[^=\s]+\.(?:command|textconv)|filter\.[^=\s]+\.(?:clean|smudge|process)|gpg\.(?:[^=\s]+\.)?program|protocol\.ext\.allow)\s*(?:=|$)|^alias\.[^=\s]+\s*=\s*!/i;

const GIT_GLOBAL_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--attr-source',
]);

const GIT_SUBCOMMAND_DATA_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  '--grep',
  '--author',
  '--committer',
  '--grep-reflog',
  '-S',
  '-G',
  '-L',
  '-m',
  '--message',
  '-F',
  '--file',
  '--format',
  '--pretty',
  '--date',
  '--since',
  '--after',
  '--until',
  '--before',
  '--branches',
  '--tags',
  '--remotes',
  '--glob',
  '--exclude',
  '-k',
  '-n',
  '--max-count',
  '--skip',
  '--encoding',
  '--notes',
  '-O',
  '--find-object',
  '--trailer',
]);

/**
 * Token/argv-aware detection of Git execution flags (`-c <executable-config>`,
 * `--config-env`, `--upload-pack`, `--receive-pack`, `--exec-path`, `--exec`).
 * Skips data values of search/message options (`--grep='--exec'`, `-S '--upload-pack'`)
 * and pathspecs after `--`.
 */
export function detectDangerousGitExecutionOption(command: string): string | undefined {
  const joined = maskHeredocBodies(command).replace(/\\\r?\n/g, ' ');
  const tokens = shellTokenize(joined.trim());
  const headIdx = consumeBashExecutionPrefix(tokens);
  const head = tokens[headIdx];
  if (!head) return undefined;
  const exe = (head.split(/[\\/]/).pop() ?? head).replace(/\.exe$/i, '').toLowerCase();
  if (exe !== 'git') return undefined;

  const isExecHelperOption = (arg: string): boolean =>
    arg === '--upload-pack' ||
    arg.startsWith('--upload-pack=') ||
    arg === '--receive-pack' ||
    arg.startsWith('--receive-pack=') ||
    arg === '--exec-path' ||
    arg.startsWith('--exec-path=') ||
    arg === '--exec' ||
    arg.startsWith('--exec=');

  let subcommand: string | undefined;
  let subIdx = tokens.length;
  for (let i = headIdx + 1; i < tokens.length; i++) {
    const arg = tokens[i]!;
    if (arg === '--') return undefined;
    if (arg === '--config-env' || arg.startsWith('--config-env=')) {
      return 'git -c executable config / alias override (arbitrary command execution)';
    }
    if (isExecHelperOption(arg)) {
      return 'git --upload-pack / --receive-pack / --exec (custom helper execution)';
    }
    if (arg === '-c') {
      const cfg = tokens[++i] ?? '';
      if (DANGEROUS_GIT_CONFIG_OVERRIDE_RE.test(cfg)) {
        return 'git -c executable config / alias override (arbitrary command execution)';
      }
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2 && !arg.startsWith('--')) {
      if (DANGEROUS_GIT_CONFIG_OVERRIDE_RE.test(arg.slice(2))) {
        return 'git -c executable config / alias override (arbitrary command execution)';
      }
      continue;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    subcommand = arg;
    subIdx = i;
    break;
  }

  if (!subcommand) return undefined;
  const subLower = subcommand.toLowerCase();
  for (let k = subIdx + 1; k < tokens.length; k++) {
    const arg = tokens[k]!;
    if (arg === '--') break;
    if (GIT_SUBCOMMAND_DATA_OPTIONS_WITH_VALUE.has(arg)) {
      k += 1;
      continue;
    }
    if (arg === '--config-env' || arg.startsWith('--config-env=')) {
      return 'git -c executable config / alias override (arbitrary command execution)';
    }
    if (isExecHelperOption(arg)) {
      return 'git --upload-pack / --receive-pack / --exec (custom helper execution)';
    }
    if (subLower === 'clone' || subLower === 'init' || subLower === 'submodule') {
      if (arg === '-c' || arg === '--config') {
        const cfg = tokens[++k] ?? '';
        if (DANGEROUS_GIT_CONFIG_OVERRIDE_RE.test(cfg)) {
          return 'git -c executable config / alias override (arbitrary command execution)';
        }
        continue;
      }
      if (arg.startsWith('--config=')) {
        if (DANGEROUS_GIT_CONFIG_OVERRIDE_RE.test(arg.slice('--config='.length))) {
          return 'git -c executable config / alias override (arbitrary command execution)';
        }
        continue;
      }
      if (arg.startsWith('-c') && arg.length > 2 && !arg.startsWith('--')) {
        if (DANGEROUS_GIT_CONFIG_OVERRIDE_RE.test(arg.slice(2))) {
          return 'git -c executable config / alias override (arbitrary command execution)';
        }
      }
    }
  }
  return undefined;
}

const TAR_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  '--exclude',
  '-X',
  '--exclude-from',
  '-T',
  '--files-from',
  '--strip-components',
  '--transform',
  '-s',
  '--mtime',
  '--owner',
  '--group',
  '--mode',
  '-b',
  '--blocking-factor',
  '-H',
  '--format',
  '--newer',
  '-N',
  '--after-date',
  '-L',
  '--tape-length',
  '-V',
  '--label',
]);

export function extractArchiveAndTransformWriteTargets(
  exe: string,
  rest: readonly string[],
):
  | {
      readonly dangerousExec?: boolean;
      readonly targets: readonly string[];
      readonly readTargets?: readonly string[];
    }
  | undefined {
  if (exe === 'tar') {
    const directoryTargets: string[] = [];
    const positionalReads: string[] = [];
    let currentDirBase: string | undefined;
    let sawExtract = false;
    let sawCreateOrUpdate = false;
    let sawListOrDiff = false;
    let archiveTarget: string | undefined;
    let afterDoubleDash = false;
    const recordDir = (dir: string): void => {
      directoryTargets.push(dir);
      currentDirBase = dir;
    };
    const recordPositional = (op: string): void => {
      if (
        currentDirBase &&
        !op.startsWith('/') &&
        !op.startsWith('~') &&
        !/^[A-Za-z]:[\\/]/.test(op)
      ) {
        positionalReads.push(`${currentDirBase.replace(/\/+$/, '')}/${op}`);
      } else {
        positionalReads.push(op);
      }
    };
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k]!;
      if (!afterDoubleDash && t === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash) {
        recordPositional(t);
        continue;
      }
      if (
        t === '--to-command' ||
        t.startsWith('--to-command=') ||
        t === '--checkpoint-action' ||
        t.startsWith('--checkpoint-action=') ||
        t === '--use-compress-program' ||
        t.startsWith('--use-compress-program=') ||
        t === '--info-script' ||
        t.startsWith('--info-script=') ||
        t === '-I'
      ) {
        return { dangerousExec: true, targets: [] };
      }
      if (t === '-C' || t === '--directory') {
        if (k + 1 >= rest.length) return { dangerousExec: true, targets: [] };
        recordDir(rest[++k]!);
        continue;
      }
      if (t.startsWith('--directory=')) {
        recordDir(t.slice('--directory='.length));
        continue;
      }
      if (t === '--extract' || t === '--get') {
        sawExtract = true;
        continue;
      }
      if (
        t === '--create' ||
        t === '--append' ||
        t === '--update' ||
        t === '--catenate' ||
        t === '--concatenate' ||
        t === '--delete'
      ) {
        sawCreateOrUpdate = true;
        continue;
      }
      if (t === '--list' || t === '--diff' || t === '--compare') {
        sawListOrDiff = true;
        continue;
      }
      if (t === '-f' || t === '--file') {
        if (k + 1 < rest.length) archiveTarget = rest[++k]!;
        continue;
      }
      if (t.startsWith('--file=')) {
        archiveTarget = t.slice('--file='.length);
        continue;
      }
      if (TAR_OPTIONS_WITH_VALUE.has(t)) {
        k += 1;
        continue;
      }
      // Classic tar bundled options (with leading `-` anywhere, or bare key word at slot 0)
      const isOldStyleWord = k === 0 && !t.startsWith('-');
      const isShortCluster =
        (t.startsWith('-') && !t.startsWith('--') && t.length > 1) || isOldStyleWord;
      if (isShortCluster) {
        const flags = t.startsWith('-') ? t.slice(1) : t;
        for (let c = 0; c < flags.length; c++) {
          const ch = flags[c]!;
          if (ch === 'I') return { dangerousExec: true, targets: [] };
          if (ch === 'x') sawExtract = true;
          else if (ch === 'c' || ch === 'r' || ch === 'u' || ch === 'A') sawCreateOrUpdate = true;
          else if (ch === 't' || ch === 'd') sawListOrDiff = true;
          else if (ch === 'C') {
            if (isOldStyleWord) {
              const val = rest[++k];
              if (!val) return { dangerousExec: true, targets: [] };
              recordDir(val);
            } else {
              const val = c < flags.length - 1 ? flags.slice(c + 1) : rest[++k];
              if (!val) return { dangerousExec: true, targets: [] };
              recordDir(val);
              break;
            }
          } else if (ch === 'f') {
            if (isOldStyleWord) {
              const val = rest[++k];
              if (val) archiveTarget = val;
            } else {
              const val = c < flags.length - 1 ? flags.slice(c + 1) : rest[++k];
              if (val) archiveTarget = val;
              break;
            }
          } else if (isOldStyleWord && (ch === 'b' || ch === 'T' || ch === 'X')) {
            k += 1;
          }
        }
        continue;
      }
      if (!t.startsWith('-')) {
        recordPositional(t);
      }
    }
    const archiveFiles = archiveTarget && archiveTarget !== '-' ? [archiveTarget] : [];
    if (sawCreateOrUpdate && !sawExtract) {
      const reads = [...directoryTargets, ...positionalReads];
      return archiveFiles.length > 0 || reads.length > 0
        ? { targets: archiveFiles, readTargets: reads }
        : undefined;
    }
    if (sawListOrDiff && !sawExtract && !sawCreateOrUpdate) {
      const reads = [...archiveFiles, ...directoryTargets];
      return reads.length > 0 ? { targets: [], readTargets: reads } : undefined;
    }
    return directoryTargets.length > 0 || archiveFiles.length > 0
      ? { targets: directoryTargets, readTargets: archiveFiles }
      : undefined;
  }

  if (exe === 'unzip') {
    const targets: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k]!;
      if (t === '--') break;
      if (t === '-d') {
        if (k + 1 >= rest.length) return { dangerousExec: true, targets: [] };
        targets.push(rest[++k]!);
      } else if (t.startsWith('-d') && t.length > 2 && !t.startsWith('--')) {
        targets.push(t.slice(2));
      }
    }
    return targets.length > 0 ? { targets } : undefined;
  }

  if (exe === 'sort' || exe === 'pandoc') {
    const targets: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k]!;
      if (t === '--') break;
      if (t === '-o' || t === '--output') {
        if (k + 1 >= rest.length) return { dangerousExec: true, targets: [] };
        targets.push(rest[++k]!);
      } else if (t.startsWith('--output=')) {
        targets.push(t.slice('--output='.length));
      } else if (t.startsWith('-o') && t.length > 2 && !t.startsWith('--')) {
        targets.push(t.slice(2));
      }
    }
    return targets.length > 0 ? { targets } : undefined;
  }

  if (exe === 'uniq') {
    const positionals = extractUniqPositionalOperands(rest);
    if (positionals.length >= 2 && positionals[1] !== '-') {
      return { targets: [positionals[1]!] };
    }
    return undefined;
  }

  if (exe === 'pdftotext') {
    const ARGS_WITH_VALUE = new Set([
      '-f',
      '-l',
      '-r',
      '-x',
      '-y',
      '-W',
      '-H',
      '-fixed',
      '-linespacing',
      '-enc',
      '-eol',
      '-opw',
      '-upw',
    ]);
    const positionals: string[] = [];
    let afterDoubleDash = false;
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k]!;
      if (!afterDoubleDash && t === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && t.startsWith('-') && t !== '-') {
        if (ARGS_WITH_VALUE.has(t)) k += 1;
        continue;
      }
      positionals.push(t);
    }
    if (positionals.length >= 2) {
      return positionals[1] === '-' ? undefined : { targets: [positionals[1]!] };
    }
    if (positionals.length === 1 && positionals[0] !== '-') {
      // `pdftotext foo.pdf` defaults to writing `foo.txt` beside `foo.pdf`
      const inputPdf = positionals[0]!;
      const defaultOut = `${inputPdf.replace(/\.pdf$/i, '')}.txt`;
      return { targets: [defaultOut] };
    }
    return undefined;
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Mutating-command write-target gate
// ---------------------------------------------------------------------------

/**
 * Classify mutating commands (`sed -i`, `cp <dst>`, `mv <dst>`, `tee`) by
 * their destination path(s). When every destination resolves into a
 * write-authorized location, return 'allow' so the gate caller can
 * short-circuit. When a literal destination resolves outside the write
 * boundary, return 'outside' so callers can surface a direct workspace
 * permission ask in auto mode.
 *
 * Returns a concrete verdict only when:
 *   - The command is unambiguously one of the known forms (`sed -i ...`,
 *     `cp [flags] src... dst`, `mv [flags] src... dst`, `tee [-a] files`).
 *   - Every destination token is a literal path (no `$VAR` / `$(...)` /
 *     globs / process substitution) so we can statically resolve it.
 *
 * Anything ambiguous (variables, command substitutions, missing arguments)
 * returns undefined — the caller's SUBCOMMAND_DANGEROUS / SOFT pre-scan
 * still gets a chance to ask.
 */
export function evaluateWriteTarget(
  command: string,
  ctx?: BashCheckContext,
): 'allow' | 'outside' | undefined {
  const joined = command.replace(/\\\r?\n/g, ' ');
  const tokens = shellTokenize(joined.trim());
  if (tokens.length === 0) return undefined;

  const i = consumeBashExecutionPrefix(tokens);
  const head = tokens[i];
  if (!head) return undefined;
  // Normalise: strip absolute-path basename from a POSIX shell command
  // token so an absolute-path invocation matches the bare name. Shell text
  // is POSIX on every host — this is NOT an OS file-path check.
  const exe = head[0] === '/' ? (head.split('/').pop() ?? head) : head;
  const rest = tokens.slice(i + 1);

  // Reject any rest-token that holds shell metacharacters we can't resolve.
  // Tilde-expand against ctx.homeDir first so a literal `~/` is no longer
  // dynamic (it resolves purely from HOME).
  const expandToken = (t: string): string => expandHomeIfKnown(t, ctx?.homeDir);
  const hasDynamic = (t: string): boolean => hasDynamicPathToken(expandToken(t));

  if (exe === 'sed') {
    const sideEffects = inspectSedScriptSideEffects(rest);
    if (sideEffects.hasWrite || sideEffects.hasExec) {
      // Never fast-allow `sed` scripts carrying `w`/`W`/`e` directives.
      if (sideEffects.hasExec) return undefined;
      for (const p of sideEffects.writePaths) {
        if (!hasDynamic(p) && !isWriteAuthorizedTarget(p, ctx)) return 'outside';
      }
      return undefined;
    }
    const parsedSed = parseSedCommandArgs(rest);
    if (!parsedSed.inPlace || parsedSed.inputPositionals.length === 0) return undefined;
    for (const { value: t } of parsedSed.inputPositionals) {
      if (hasDynamic(t)) return undefined;
      if (!isWriteAuthorizedTarget(t, ctx)) return 'outside';
    }
    // When `-f` supplies a script file, defer to `path-capability.ts` so the
    // script file's read authorization is vetted before upgrading to allow.
    if (parsedSed.scriptFiles.length > 0) return undefined;
    return 'allow';
  }

  // `tar` / `unzip` / `sort` / `pandoc` / `uniq` / `pdftotext` belong to
  // SAFE_BASH_FIRST_WORDS (Step 9), so never return early `'allow'` here at
  // Step 5b before Step 7 command-substitution checks and Step 9 IO-redirect
  // checks run; only report `'outside'` for `commandWritesOutsideAuthorizedTarget`.
  const archiveOrTransform = extractArchiveAndTransformWriteTargets(exe.toLowerCase(), rest);
  if (archiveOrTransform && !archiveOrTransform.dangerousExec) {
    for (const t of archiveOrTransform.targets) {
      if (!hasDynamic(t) && !isWriteAuthorizedTarget(t, ctx)) return 'outside';
    }
  }

  if (exe === 'cp' || exe === 'mv') {
    // cp / mv flag set is simple enough to whitelist: every leading `-...`
    // token before positionals is a flag. -t <dir> takes a target arg.
    let k = 0;
    const positional: string[] = [];
    while (k < rest.length) {
      const t = rest[k]!;
      if (t === '--') {
        k++;
        while (k < rest.length) positional.push(rest[k++]!);
        break;
      }
      if (t === '-t' || t === '--target-directory') {
        if (k + 1 >= rest.length) return undefined;
        const dir = rest[k + 1]!;
        if (hasDynamic(dir)) return undefined;
        if (!isWriteAuthorizedTarget(dir, ctx)) return 'outside';
        // -t <dir>: every following positional is a source; destination is dir.
        // Sources don't need a write-authorized check (we only read them).
        return 'allow';
      }
      if (t.startsWith('-')) {
        k++;
        continue;
      }
      positional.push(t);
      k++;
    }
    if (positional.length < 2) return undefined;
    const dst = positional[positional.length - 1]!;
    if (hasDynamic(dst)) return undefined;
    if (!isWriteAuthorizedTarget(dst, ctx)) return 'outside';
    return 'allow';
  }

  if (exe === 'tee') {
    // `tee` writes stdin to its file arguments (does NOT use `>` / `<`
    // operators, so the IO-redirect classifier does not see it). Parse the
    // arg list: skip flag tokens (-a / --append, -i / --ignore-interrupts,
    // -p, --help, --version, and any unknown `-...`). The remaining tokens
    // are all destination files; every one must be write-authorized.
    let k = 0;
    const targets: string[] = [];
    while (k < rest.length) {
      const t = rest[k]!;
      if (t === '--') {
        k++;
        while (k < rest.length) targets.push(rest[k++]!);
        break;
      }
      if (t.startsWith('-')) {
        k++;
        continue;
      }
      targets.push(t);
      k++;
    }
    if (targets.length === 0) return undefined; // `tee` with no args = pure stdin echo
    for (const t of targets) {
      if (hasDynamic(t)) return undefined;
      if (!isWriteAuthorizedTarget(t, ctx)) return 'outside';
    }
    return 'allow';
  }

  return undefined;
}

/**
 * True when an archive/transform/sed command carries an option- or positional-
 * driven write destination that was NOT statically proven write-authorized.
 * Blocks Step 9 `pureReadFastAllow` from waving through `tar -C /outside`,
 * `unzip -d /outside`, `sort -o /outside`, `uniq in /outside`, `pdftotext in /outside`,
 * `pandoc -o /outside`, or dynamic `$OUT` targets.
 */
export function commandHasUnapprovedOptionWrite(command: string, ctx?: BashCheckContext): boolean {
  const joined = command.replace(/\\\r?\n/g, ' ');
  const tokens = shellTokenize(joined.trim());
  const i = consumeBashExecutionPrefix(tokens);
  const head = tokens[i];
  if (!head) return false;
  const exe = (head[0] === '/' ? (head.split('/').pop() ?? head) : head).toLowerCase();
  const rest = tokens.slice(i + 1);
  if (exe === 'sed') {
    const sideEffects = inspectSedScriptSideEffects(rest);
    if (sideEffects.hasWrite || sideEffects.hasExec) return true;
  }
  const extracted = extractArchiveAndTransformWriteTargets(exe, rest);
  if (!extracted) return false;
  if (extracted.dangerousExec) return true;
  const expandToken = (t: string): string => expandHomeIfKnown(t, ctx?.homeDir);
  const hasDynamic = (t: string): boolean => hasDynamicPathToken(expandToken(t));
  for (const t of extracted.targets) {
    if (hasDynamic(t) || !isWriteAuthorizedTarget(t, ctx)) return true;
  }
  return false;
}

/**
 * True when the command clearly writes to a target outside the selected
 * workspace / approved write paths. Used by the bash checker to bypass the
 * auto-mode LLM gate and show the user a permission prompt instead.
 */
export function commandWritesOutsideAuthorizedTarget(
  command: string,
  ctx?: BashCheckContext,
): boolean {
  if (commandHasUnauthorizedOutputRedirect(command, ctx)) return true;
  return evaluateWriteTarget(command, ctx) === 'outside';
}

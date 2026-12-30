import { scanJsSegments } from './preflight/js-segments.js';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

/**
 * Identifier aliases of the run_code tool names JavaScript cannot dot-access. MCP tool names keep
 * their server's "-" (`mcp__mcode-browser__group_status`), and
 * `tools.mcp__mcode-browser__group_status(...)` parses as a subtraction: in the Chrome extension
 * bench the first program of every run failed on it. The alias writes each such character as "_"
 * (`tools.mcp__mcode_browser__group_status`). A name gets no alias when the alias is a tool name
 * of its own (`reserved` too) or two names share it; those keep only `tools["<name>"]`.
 */
export function ptcToolNameAliases(
  names: Iterable<string>,
  reserved: Iterable<string> = [],
): ReadonlyMap<string, string> {
  const taken = new Set([...names, ...reserved]);
  const owners = new Map<string, string[]>();
  for (const name of new Set(names)) {
    if (IDENTIFIER.test(name)) continue;
    const alias = name.replace(/[^\w$]/gu, '_');
    if (!IDENTIFIER.test(alias) || taken.has(alias)) continue;
    owners.set(alias, [...(owners.get(alias) ?? []), name]);
  }
  const aliases = new Map<string, string>();
  for (const [alias, [name, ...others]] of owners) {
    if (name !== undefined && others.length === 0) aliases.set(name, alias);
  }
  return aliases;
}

/**
 * The program with each executable `tools.<name>` of an aliased name written as its alias, so the
 * dot form the model writes from a plugin Skill or a tool_search result runs instead of failing as
 * a subtraction, while string literals, template static text and comments keep their exact bytes.
 * An alias is as long as its name, so error positions still match the program.
 */
export function withPtcToolNameAliases(code: string, aliases: ReadonlyMap<string, string>): string {
  const active = [...aliases].filter(([name]) => code.includes(name));
  if (active.length === 0) return code;
  const candidates = collectAliasCandidates(code, active);
  if (candidates.length === 0) return code;
  const oracleRewritten = rewriteViaV8ParserOracle(code, candidates);
  if (oracleRewritten !== undefined) return oracleRewritten;
  return scanJsSegments(code)
    .segments.map((segment) =>
      segment.kind === 'code' ? applyAliasCandidates(segment.text, active) : segment.text,
    )
    .join('');
}

interface AliasCandidate {
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly alias: string;
}

function collectAliasCandidates(
  code: string,
  active: ReadonlyArray<readonly [string, string]>,
): AliasCandidate[] {
  const found: AliasCandidate[] = [];
  for (const [name, alias] of active) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const pattern = new RegExp(`(?<![\\w$])(tools\\s*\\??\\.\\s*)(${escaped})(?![\\w$-])`, 'gu');
    for (const match of code.matchAll(pattern)) {
      const prefix = match[1] ?? '';
      const nameStart = match.index + prefix.length;
      found.push({ nameStart, nameEnd: nameStart + name.length, alias });
    }
  }
  found.sort((left, right) => left.nameStart - right.nameStart);
  return found;
}

function applyAliasCandidates(
  segment: string,
  active: ReadonlyArray<readonly [string, string]>,
): string {
  return active.reduce((text, [name, alias]) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const dotAccess = new RegExp(`(?<![\\w$])(tools\\s*\\??\\.\\s*)${escaped}(?![\\w$-])`, 'gu');
    return text.replace(dotAccess, (_match, access: string) => `${access}${alias}`);
  }, segment);
}

const ASYNC_FUNCTION_CTOR = Object.getPrototypeOf(async function () {}).constructor as (
  body: string,
) => unknown;

function canParseAsyncBody(source: string): boolean {
  try {
    return Boolean(ASYNC_FUNCTION_CTOR(source));
  } catch {
    return false;
  }
}

/**
 * Uses V8's ECMA-262 parser to classify each candidate occurrence: replacing
 * `<name>` after `tools.` / `tools?.` with the invalid numeric token `0a` is an
 * unconditional SyntaxError in executable code (`tools.0a`), while remaining
 * valid plain ASCII inside any string, comment, template static text or RegExp
 * literal. Returns `undefined` only for inputs `Script` cannot wrap (e.g. ES
 * modules with top-level `import` / `export` or pre-existing syntax errors).
 */
function rewriteViaV8ParserOracle(
  code: string,
  candidates: readonly AliasCandidate[],
): string | undefined {
  const allAliased = spliceCandidates(code, candidates, () => true);
  if (!canParseAsyncBody(allAliased)) return undefined;
  // Fast path for static documents: if replacing every candidate at once still
  // parses, zero candidates sit in executable code (1 parse regardless of N).
  if (canParseAsyncBody(spliceCandidates(code, candidates, () => '0a'))) return code;
  const executable = new Array<boolean>(candidates.length).fill(false);
  const collectRange = (lo: number, hi: number): void => {
    if (hi <= lo) return;
    if (lo > 0 || hi < candidates.length) {
      const probed = spliceCandidates(code, candidates, (idx) =>
        idx >= lo && idx < hi ? '0a' : true,
      );
      if (canParseAsyncBody(probed)) return;
    }
    if (hi - lo === 1) {
      executable[lo] = true;
      return;
    }
    const mid = (lo + hi) >> 1;
    collectRange(lo, mid);
    collectRange(mid, hi);
  };
  collectRange(0, candidates.length);
  return spliceCandidates(code, candidates, (idx) => executable[idx] === true);
}

function spliceCandidates(
  code: string,
  candidates: readonly AliasCandidate[],
  pick: (index: number) => boolean | string,
): string {
  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i]!;
    const choice = pick(i);
    if (choice === false) continue;
    parts.push(code.slice(cursor, item.nameStart));
    parts.push(typeof choice === 'string' ? choice : item.alias);
    cursor = item.nameEnd;
  }
  parts.push(code.slice(cursor));
  return parts.join('');
}
